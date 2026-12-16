// Swoopy Pro: the key server (a Cloudflare Worker with one D1 database, "DB"). Each key unlocks one Mac.
//   POST /activate        the app sends { key, machine }. The first Mac to send a key gets it: { ok: true, token }. The
//                         same Mac can send it again (a reinstall) and gets a new token; any other Mac gets
//                         { ok: false, error: "used" }. A sold key that was refunded or disputed gets "off".
//   POST /check           { key } → { ok: true, used, sold, off }. Changes nothing (the owner's key tool asks it).
//   POST /stripe-webhook  Stripe's messages: a paid checkout makes the key (and emails it); a full refund or a dispute
//                         turns it off; a dispute that was won turns it back on.
//   GET  /thanks?session_id=cs_…  the page Stripe sends the buyer to after paying: shows the key.
// Errors: "typo", "wrong-key" (not made with KEY_SECRET), "used", "off", "rate-limited", "bad-request", "server".
// Secrets (wrangler secret put): KEY_SECRET, SIGNING_KEY, and for selling STRIPE_WEBHOOK_SECRET,
// STRIPE_RESTRICTED_KEY, STRIPE_PAYMENT_LINK, RESEND_API_KEY. See README.md.
import { keyId, readKey } from "./key.js";
import { signToken } from "./token.js";
import { emailReady, sendKeyEmail } from "./email.js";
import { keyPage, notFoundPage, offPage, pendingPage } from "./pages.js";
import { findSold, markEmailed, offReason, sell, soldKey, turnBackOn, turnOff } from "./sold.js";
import { idOf, ourSession, paidSession, stripeGet, verifyStripeSignature } from "./stripe.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const STATUS = { typo: 400, "bad-request": 400, "wrong-key": 404, used: 409, off: 403, "rate-limited": 429 };
const problem = (error) => json({ ok: false, error }, STATUS[error] ?? 500);

// Cloudflare's rate limit (10 a minute per internet address, counted apart for the app and the thank-you page).
// Without the binding (tests) everything is let through.
async function allowed(env, request, kind) {
  if (!env.RATE_LIMIT) return true;
  const { success } = await env.RATE_LIMIT.limit({ key: `${kind}:${request.headers.get("CF-Connecting-IP") || "unknown"}` });
  return success;
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function activate(request, env) {
  const body = await readBody(request);
  const machine = String(body?.machine ?? "");
  if (!/^[0-9a-f]{32}$/.test(machine)) return problem("bad-request");
  const key = await readKey(env.KEY_SECRET, body?.key);
  if (!key.ok) return problem(key.error);
  if (await offReason(env, key.serial)) return problem("off");
  // Both in one go, so two Macs sending the same key at once can't both get it.
  const [, found] = await env.DB.batch([
    env.DB.prepare("INSERT INTO used (serial, machine, at) VALUES (?1, ?2, ?3) ON CONFLICT (serial) DO NOTHING")
      .bind(key.serial, machine, new Date().toISOString()),
    env.DB.prepare("SELECT machine FROM used WHERE serial = ?1").bind(key.serial),
  ]);
  if (found.results?.[0]?.machine !== machine) return problem("used");
  const token = await signToken(env.SIGNING_KEY, {
    v: 1,
    p: "swoopy-pro",
    k: await keyId(key.raw),
    m: machine,
    t: Math.floor(Date.now() / 1000),
  });
  return json({ ok: true, token });
}

async function check(request, env) {
  const key = await readKey(env.KEY_SECRET, (await readBody(request))?.key);
  if (!key.ok) return problem(key.error);
  const [used, sold] = await env.DB.batch([
    env.DB.prepare("SELECT machine FROM used WHERE serial = ?1").bind(key.serial),
    env.DB.prepare("SELECT off FROM sold WHERE serial = ?1").bind(key.serial),
  ]);
  const row = sold.results?.[0];
  return json({ ok: true, used: Boolean(used.results?.[0]), sold: Boolean(row), off: row?.off ?? null });
}

async function webhook(request, env) {
  const body = await request.text();
  if (!(await verifyStripeSignature(body, request.headers.get("Stripe-Signature"), env.STRIPE_WEBHOOK_SECRET))) {
    return json({ ok: false, error: "signature" }, 400);
  }
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return json({ ok: false, error: "bad-request" }, 400);
  }
  const object = event.data?.object ?? {};
  let note = "ignored";
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (!paidSession(env, object)) {
        note = ourSession(env, object) ? "not paid yet" : "not a Swoopy Pro checkout";
        break;
      }
      const row = await sell(env, object);
      note = `key ${row.serial}${row.off ? ` (off: ${row.off})` : ""}`;
      const to = object.customer_details?.email;
      // Email once. If Resend fails this answers 500, so Stripe sends the message again later (for up to 3 days).
      if (!row.off && !row.emailed && to && emailReady(env)) {
        await sendKeyEmail(env, to, await soldKey(env, row), object.id);
        await markEmailed(env, object.id);
        note += ", emailed";
      }
      break;
    }
    case "charge.refunded":
      // `refunded` is true only once all of the payment was given back (part refunds keep the key).
      note = object.refunded === true ? await turnOff(env, idOf(object.payment_intent), "refund") : "part refund";
      break;
    case "charge.dispute.created":
      note = await turnOff(env, idOf(object.payment_intent), "dispute");
      break;
    case "charge.dispute.closed":
      note = object.status === "won" ? await turnBackOn(env, idOf(object.payment_intent)) : `dispute ${object.status}`;
      break;
  }
  // One line per message: never the key, never the email address.
  console.log(`stripe ${event.id} ${event.type} ${object.id ?? ""}: ${note}`);
  return json({ ok: true, note });
}

// How many times the "going through" page has reloaded itself (pages.js).
function triesOf(url) {
  return Math.min(99, Math.max(0, Number.parseInt(url.searchParams.get("n") ?? "0", 10) || 0));
}

async function thanks(request, env, url) {
  const sessionId = url.searchParams.get("session_id") ?? "";
  const tries = triesOf(url);
  if (!/^cs_(test|live)_[A-Za-z0-9]{8,250}$/.test(sessionId)) return notFoundPage(env);
  if (!(await allowed(env, request, "thanks"))) return pendingPage(env, sessionId, tries, emailReady(env));
  let row = await findSold(env, sessionId);
  if (!row) {
    // Stripe's message may not be here yet: ask Stripe about the session (needs STRIPE_RESTRICTED_KEY).
    const session = await stripeGet(env, `checkout/sessions/${sessionId}`);
    if (!session || !ourSession(env, session) || session.status !== "complete") return notFoundPage(env);
    if (!paidSession(env, session)) return pendingPage(env, sessionId, tries, emailReady(env));
    row = await sell(env, session);
  }
  if (row.off) return offPage(env, row.off);
  return keyPage(env, await soldKey(env, row), emailReady(env));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /": return new Response("Swoopy Pro\n", { headers: { "Content-Type": "text/plain" } });
        case "POST /stripe-webhook": return await webhook(request, env);
        case "GET /thanks": return await thanks(request, env, url);
        case "POST /activate":
        case "POST /check":
          if (!(await allowed(env, request, "app"))) return problem("rate-limited");
          return route === "POST /activate" ? await activate(request, env) : await check(request, env);
        default: return json({ ok: false, error: "not-found" }, 404);
      }
    } catch (error) {
      console.error(`${route} failed: ${error?.message ?? error}`);
      // The thank-you page looks again by itself a few seconds later.
      if (route === "GET /thanks") return pendingPage(env, url.searchParams.get("session_id") ?? "", triesOf(url), emailReady(env));
      return problem("server");
    }
  },
};
