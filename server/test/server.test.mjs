// Tests for the key server, run with: node --test   (in server/). No network and no accounts: the database is SQLite
// in memory with the real migrations (d1.mjs), and Stripe and Resend are stand-ins (stripe-fake.mjs).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { ALPHABET, keyId, makeKey, raw, readKey } from "../src/key.js";
import { fromBase64url, signToken } from "../src/token.js";
import { STRIPE_VERSION, verifyStripeSignature } from "../src/stripe.js";
import { sell } from "../src/sold.js";
import { RELOADS } from "../src/pages.js";
import { memoryD1 } from "./d1.mjs";
import { fakeInternet, signed, checkoutEvent, chargeEvent, disputeEvent, WEBHOOK_SECRET, LINK } from "./stripe-fake.mjs";

// The fixed examples the app and the key tool check too (tools/pro-keys-test.txt).
const fixed = readFileSync(new URL("../../tools/pro-keys-test.txt", import.meta.url), "utf8").split("\n")
  .filter((line) => !line.startsWith("#")).map((line) => line.trim().split(/\s+/));
const SECRET = fixed.find((parts) => parts[0] === "once-secret")[1];
const SIGNING_KEY = fixed.find((parts) => parts[0] === "private")[1];
const PUBLIC_KEY = fixed.find((parts) => parts[0] === "public")[1];
const ONCE = fixed.filter((parts) => parts[0] === "once");
const TOKEN = fixed.find((parts) => parts[0] === "token");

const MACHINE = "0123456789abcdef0123456789abcdef";
const OTHER_MACHINE = "fedcba9876543210fedcba9876543210";

let env, net;
beforeEach(() => {
  env = {
    DB: memoryD1(), KEY_SECRET: SECRET, SIGNING_KEY,
    STRIPE_MODE: "test", STRIPE_PAYMENT_LINK: LINK, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_RESTRICTED_KEY: "rk_test_fake", RESEND_API_KEY: "re_fake", EMAIL_FROM: "Swoopy <swoopy@example.com>",
    SUPPORT_EMAIL: "help@example.com",
  };
  net = fakeInternet();
});
afterEach(() => net.restore());

async function post(path, body, extra = env) {
  const response = await worker.fetch(new Request(`https://swoopy.test${path}`, {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  }), extra);
  return { status: response.status, body: await response.json() };
}

async function stripe(event, extra = env, header) {
  const body = JSON.stringify(event);
  const response = await worker.fetch(new Request("https://swoopy.test/stripe-webhook", {
    method: "POST", body, headers: { "Stripe-Signature": header ?? (await signed(body)) },
  }), extra);
  return { status: response.status, body: await response.json() };
}

async function thanks(query, extra = env) {
  const response = await worker.fetch(new Request(`https://swoopy.test/thanks?${query}`), extra);
  return { status: response.status, html: await response.text() };
}

const soldRows = () => env.DB.db.prepare("SELECT * FROM sold").all().map((row) => ({ ...row }));
const usedCount = () => env.DB.db.prepare("SELECT COUNT(*) AS n FROM used").get().n;
const shownKey = (html) => html.match(/<div class="key" id="key">([A-Z0-9-]+)<\/div>/)?.[1];

async function tokenIsGood(token, key, machine) {
  const [payload, signature] = token.split(".");
  const publicKey = await crypto.subtle.importKey("raw", Buffer.from(PUBLIC_KEY, "hex"), { name: "Ed25519" }, false, ["verify"]);
  const fields = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
  return (await crypto.subtle.verify({ name: "Ed25519" }, publicKey, fromBase64url(signature), new TextEncoder().encode(payload)))
    && fields.p === "swoopy-pro" && fields.k === (await keyId(raw(key))) && fields.m === machine;
}

// ---- Keys and unlocking (the app and the key tool) ----

test("the fixed example keys are made the same way", async () => {
  assert.ok(ONCE.length >= 3);
  for (const [, serial, key] of ONCE) {
    assert.equal(await makeKey(SECRET, serial), key);
    assert.deepEqual(await readKey(SECRET, key), { ok: true, raw: raw(key), serial });
    assert.deepEqual(await readKey(SECRET + "x", key), { ok: false, error: "wrong-key" });
  }
});

test("the fixed example token is made the same way", async () => {
  const [, key, machine, token] = TOKEN;
  const made = await signToken(SIGNING_KEY, { v: 1, p: "swoopy-pro", k: await keyId(raw(key)), m: machine, t: 1793750400 });
  assert.equal(made, token);
  assert.ok(await tokenIsGood(token, key, machine));
});

test("typing is forgiving, and every one-character typo is caught", async () => {
  const key = ONCE[0][2];
  assert.equal((await readKey(SECRET, ` ${key.toLowerCase().replace(/-/g, " ")}\n`)).ok, true);
  const plain = raw(key);
  for (let i = 0; i < plain.length; i++) {
    for (const c of ALPHABET) {
      if (c === plain[i]) continue;
      const changed = plain.slice(0, i) + c + plain.slice(i + 1);
      assert.equal((await readKey(SECRET, changed)).ok, false, changed);
    }
  }
  assert.deepEqual(await readKey(SECRET, plain.slice(1)), { ok: false, error: "typo" });
});

test("a key unlocks the first Mac, again on that Mac, and never another", async () => {
  const key = ONCE[1][2];
  const first = await post("/activate", { key, machine: MACHINE });
  assert.equal(first.status, 200);
  assert.ok(await tokenIsGood(first.body.token, key, MACHINE));
  assert.ok(!(await tokenIsGood(first.body.token, key, OTHER_MACHINE)));
  assert.ok(!(await tokenIsGood(first.body.token, ONCE[2][2], MACHINE)));

  const again = await post("/activate", { key: key.toLowerCase(), machine: MACHINE });
  assert.equal(again.status, 200);
  assert.ok(await tokenIsGood(again.body.token, key, MACHINE));

  const other = await post("/activate", { key, machine: OTHER_MACHINE });
  assert.deepEqual(other, { status: 409, body: { ok: false, error: "used" } });
  assert.equal(usedCount(), 1);
  assert.equal(env.DB.db.prepare("SELECT machine FROM used WHERE serial = ?").get(ONCE[1][1]).machine, MACHINE);

  // Another key still works on the other Mac.
  assert.equal((await post("/activate", { key: ONCE[2][2], machine: OTHER_MACHINE })).status, 200);
});

test("/check says whether a key was used, and changes nothing", async () => {
  const key = ONCE[0][2];
  assert.deepEqual(await post("/check", { key }), { status: 200, body: { ok: true, used: false, sold: false, off: null } });
  assert.equal(usedCount(), 0);
  await post("/activate", { key, machine: MACHINE });
  assert.deepEqual(await post("/check", { key }), { status: 200, body: { ok: true, used: true, sold: false, off: null } });
  assert.deepEqual(await post("/check", { key: "TEST2-3X6Y8-PV3CN-222EU-P8M7Z" }), { status: 400, body: { ok: false, error: "typo" } });
});

test("wrong keys, typos and bad requests are refused without saving anything", async () => {
  const fake = await makeKey("someone else's secret", "ABCD");
  assert.deepEqual(await post("/activate", { key: fake, machine: MACHINE }), { status: 404, body: { ok: false, error: "wrong-key" } });
  assert.deepEqual(await post("/activate", { key: ONCE[0][2].slice(0, -1) + "2", machine: MACHINE }),
    { status: 400, body: { ok: false, error: "typo" } });
  assert.equal((await post("/activate", { key: ONCE[0][2], machine: "not-a-mac" })).body.error, "bad-request");
  assert.equal((await post("/activate", { key: ONCE[0][2] })).body.error, "bad-request");
  assert.equal((await post("/activate", "not json")).body.error, "bad-request");
  assert.equal(usedCount(), 0);
});

test("the rate limit, unknown addresses, and a server problem", async () => {
  const limited = { ...env, RATE_LIMIT: { limit: async () => ({ success: false }) } };
  assert.deepEqual(await post("/activate", { key: ONCE[0][2], machine: MACHINE }, limited),
    { status: 429, body: { ok: false, error: "rate-limited" } });
  assert.equal(usedCount(), 0);
  const missing = await worker.fetch(new Request("https://swoopy.test/nothing"), env);
  assert.equal(missing.status, 404);
  const broken = await post("/activate", { key: ONCE[0][2], machine: MACHINE }, { ...env, SIGNING_KEY: "" });
  assert.deepEqual(broken, { status: 500, body: { ok: false, error: "server" } });
});

// ---- Selling through Stripe ----

test("Stripe's signature check: right secret, any v1, and a 5-minute limit", async () => {
  const body = '{"id":"evt_1"}';
  const now = Math.floor(Date.now() / 1000);
  assert.ok(await verifyStripeSignature(body, await signed(body, now), WEBHOOK_SECRET, now));
  assert.ok(await verifyStripeSignature(body, (await signed(body, now)).replace(",v1=", ",v1=00,v1="), WEBHOOK_SECRET, now));
  assert.ok(!(await verifyStripeSignature(body, await signed(body, now, "whsec_other"), WEBHOOK_SECRET, now)));
  assert.ok(!(await verifyStripeSignature(body + " ", await signed(body, now), WEBHOOK_SECRET, now)));
  assert.ok(!(await verifyStripeSignature(body, await signed(body, now - 301), WEBHOOK_SECRET, now)));
  assert.ok(!(await verifyStripeSignature(body, `t=${now}`, WEBHOOK_SECRET, now)));
  assert.ok(!(await verifyStripeSignature(body, null, WEBHOOK_SECRET, now)));
  assert.ok(!(await verifyStripeSignature(body, await signed(body, now), "", now)));
});

test("a message without Stripe's signature changes nothing", async () => {
  const event = checkoutEvent();
  assert.deepEqual((await stripe(event, env, "t=1,v1=abc")).status, 400);
  assert.deepEqual((await stripe(event, env, await signed(JSON.stringify(event), undefined, "whsec_other"))).status, 400);
  assert.deepEqual((await stripe(event, { ...env, STRIPE_WEBHOOK_SECRET: "" })).status, 400);
  assert.equal(soldRows().length, 0);
  assert.equal(net.calls.length, 0);
});

test("a paid checkout makes one key, emails it once, and it unlocks one Mac", async () => {
  const event = checkoutEvent();
  const first = await stripe(event);
  assert.equal(first.status, 200);
  const rows = soldRows();
  assert.equal(rows.length, 1);
  assert.match(rows[0].serial, /^[2-9]/);  // sold keys start with a digit, hand-made ones with a letter
  assert.equal(rows[0].payment, event.data.object.payment_intent);
  assert.ok(rows[0].emailed);
  const key = await makeKey(SECRET, rows[0].serial);
  assert.equal((await readKey(SECRET, key)).ok, true);

  // The email: to the buyer, with the key, once per checkout.
  const mails = net.calls.filter((call) => call.host === "api.resend.com");
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].body.to, ["buyer@example.com"]);
  assert.equal(mails[0].body.reply_to, "help@example.com");
  assert.ok(mails[0].body.text.includes(key) && mails[0].body.html.includes(key));
  assert.equal(mails[0].headers["idempotency-key"], `swoopy-pro-${event.data.object.id}`);
  assert.equal(mails[0].headers.authorization, "Bearer re_fake");

  // Stripe sends the same message again, and the "money arrived" one: same key, no second email.
  assert.equal((await stripe(event)).status, 200);
  const succeeded = checkoutEvent({ ...event.data.object, type: "checkout.session.async_payment_succeeded" });
  assert.equal((await stripe(succeeded)).status, 200);
  assert.deepEqual(soldRows(), rows);
  assert.equal(net.calls.filter((call) => call.host === "api.resend.com").length, 1);

  // The thank-you page shows the same key, without asking Stripe.
  const page = await thanks(`session_id=${event.data.object.id}`);
  assert.equal(page.status, 200);
  assert.equal(shownKey(page.html), key);
  assert.ok(page.html.includes("on its way to your email"));
  assert.equal(net.calls.filter((call) => call.host === "api.stripe.com").length, 0);

  // It's a normal key: one Mac.
  assert.equal((await post("/activate", { key, machine: MACHINE })).status, 200);
  assert.equal((await post("/activate", { key, machine: OTHER_MACHINE })).body.error, "used");
  assert.deepEqual((await post("/check", { key })).body, { ok: true, used: true, sold: true, off: null });
});

test("many copies of the message at the same moment still make one key", async () => {
  const event = checkoutEvent();
  net.stripeSessions.set(event.data.object.id, event.data.object);
  const answers = await Promise.all([
    ...Array.from({ length: 6 }, () => stripe(event)),
    thanks(`session_id=${event.data.object.id}`), thanks(`session_id=${event.data.object.id}`),
  ]);
  assert.equal(soldRows().length, 1);
  const key = await makeKey(SECRET, soldRows()[0].serial);
  assert.equal(shownKey(answers[6].html), key);
  assert.equal(shownKey(answers[7].html), key);
});

test("only paid checkouts from the Swoopy Pro link, in this server's mode, make keys", async () => {
  assert.equal((await stripe(checkoutEvent({ payment_link: "plink_someone_else" }))).body.note, "not a Swoopy Pro checkout");
  assert.equal((await stripe(checkoutEvent({ payment_link: null }))).body.note, "not a Swoopy Pro checkout");
  assert.equal((await stripe(checkoutEvent({ livemode: true }))).body.note, "not a Swoopy Pro checkout");
  assert.equal((await stripe(checkoutEvent({ status: "open", payment_status: "unpaid" }))).body.note, "not paid yet");
  assert.equal((await stripe(checkoutEvent(), { ...env, STRIPE_PAYMENT_LINK: "" })).body.note, "not a Swoopy Pro checkout");
  assert.equal((await stripe(checkoutEvent(), { ...env, STRIPE_MODE: "live" })).body.note, "not a Swoopy Pro checkout");
  assert.equal((await stripe({ id: "evt_x", type: "customer.created", data: { object: { id: "cus_1" } } })).body.note, "ignored");
  assert.equal(soldRows().length, 0);
  // A second link id (a new link made later) counts too.
  assert.equal((await stripe(checkoutEvent({ payment_link: "plink_new" }), { ...env, STRIPE_PAYMENT_LINK: `${LINK}, plink_new` })).status, 200);
  assert.equal(soldRows().length, 1);
  // A free checkout (a 100%-off code) counts.
  assert.equal((await stripe(checkoutEvent({ payment_status: "no_payment_required", payment_intent: null }))).status, 200);
  assert.equal(soldRows().length, 2);
});

test("a slow bank payment: no key until the money arrives, then the key and the email", async () => {
  const pending = checkoutEvent({ payment_status: "unpaid" });
  net.stripeSessions.set(pending.data.object.id, pending.data.object);
  assert.equal((await stripe(pending)).body.note, "not paid yet");
  assert.equal(soldRows().length, 0);

  // The thank-you page waits, then reloads itself, and stops after 5 minutes.
  const waiting = await thanks(`session_id=${pending.data.object.id}`);
  assert.equal(waiting.status, 200);
  assert.ok(waiting.html.includes(`url=/thanks?session_id=${pending.data.object.id}&amp;n=1`));
  const last = await thanks(`session_id=${pending.data.object.id}&n=${RELOADS}`);
  assert.ok(!last.html.includes('http-equiv="refresh"'));
  assert.ok(last.html.includes("we'll email your key"));
  assert.equal(soldRows().length, 0);

  const paid = checkoutEvent({ type: "checkout.session.async_payment_succeeded", id: pending.data.object.id });
  net.stripeSessions.set(paid.data.object.id, paid.data.object);
  assert.equal((await stripe(paid)).status, 200);
  assert.equal(soldRows().length, 1);
  assert.equal(net.calls.filter((call) => call.host === "api.resend.com").length, 1);
  assert.ok(shownKey((await thanks(`session_id=${paid.data.object.id}`)).html));
});

test("the thank-you page asks Stripe when its message isn't here yet, with the restricted key", async () => {
  const event = checkoutEvent();
  net.stripeSessions.set(event.data.object.id, event.data.object);
  const page = await thanks(`session_id=${event.data.object.id}`);
  assert.equal(page.status, 200);
  const key = shownKey(page.html);
  assert.equal(key, await makeKey(SECRET, soldRows()[0].serial));
  const ask = net.calls.find((call) => call.host === "api.stripe.com");
  assert.equal(ask.path, `/v1/checkout/sessions/${event.data.object.id}`);
  assert.equal(ask.headers.authorization, "Bearer rk_test_fake");
  assert.equal(ask.headers["stripe-version"], STRIPE_VERSION);
  assert.equal(net.calls.filter((call) => call.host === "api.resend.com").length, 0);  // the email waits for Stripe's message

  // Then Stripe's message arrives: same key, emailed now.
  await stripe(event);
  assert.equal(soldRows().length, 1);
  const mail = net.calls.find((call) => call.host === "api.resend.com");
  assert.ok(mail.body.text.includes(key));
});

test("the thank-you page with a made-up, unpaid or someone else's session shows no key", async () => {
  assert.equal((await thanks("session_id=nonsense")).status, 404);
  assert.equal((await thanks("session_id=cs_test_<script>")).status, 404);
  assert.equal((await thanks("session_id=cs_test_a1b2c3d4e5f6g7h8")).status, 404);  // Stripe doesn't know it
  const open = checkoutEvent({ status: "open", payment_status: "unpaid" });
  net.stripeSessions.set(open.data.object.id, open.data.object);
  assert.equal((await thanks(`session_id=${open.data.object.id}`)).status, 404);
  const other = checkoutEvent({ payment_link: "plink_someone_else" });
  net.stripeSessions.set(other.data.object.id, other.data.object);
  assert.equal((await thanks(`session_id=${other.data.object.id}`)).status, 404);
  assert.equal(soldRows().length, 0);
});

test("without the restricted key or with Stripe down, the thank-you page waits instead of failing", async () => {
  const event = checkoutEvent();
  const noKey = await thanks(`session_id=${event.data.object.id}`, { ...env, STRIPE_RESTRICTED_KEY: "" });
  assert.equal(noKey.status, 200);
  assert.ok(noKey.html.includes("Almost there"));
  net.stripeDown = true;
  assert.ok((await thanks(`session_id=${event.data.object.id}`)).html.includes("Almost there"));
  assert.equal(soldRows().length, 0);
});

test("without email set up, the key is still made and the page says to save it", async () => {
  const quiet = { ...env, RESEND_API_KEY: "" };
  const event = checkoutEvent();
  assert.equal((await stripe(event, quiet)).status, 200);
  assert.equal(net.calls.length, 0);
  assert.equal(soldRows()[0].emailed, null);
  assert.ok((await thanks(`session_id=${event.data.object.id}`, quiet)).html.includes("Save it somewhere safe"));
});

test("if the email fails, Stripe is told to send the message again, and the retry emails the same key", async () => {
  const event = checkoutEvent();
  net.resendDown = true;
  assert.equal((await stripe(event)).status, 500);
  assert.equal(soldRows().length, 1);
  assert.equal(soldRows()[0].emailed, null);
  const serial = soldRows()[0].serial;
  net.resendDown = false;
  assert.equal((await stripe(event)).status, 200);
  assert.equal(soldRows()[0].serial, serial);
  assert.ok(soldRows()[0].emailed);
  const mails = net.calls.filter((call) => call.host === "api.resend.com" && call.status === 200);
  assert.equal(mails.length, 1);
  assert.ok(mails[0].body.text.includes(await makeKey(SECRET, serial)));
});

test("a full refund turns the key off; a part refund doesn't", async () => {
  const event = checkoutEvent();
  await stripe(event);
  const key = await makeKey(SECRET, soldRows()[0].serial);
  const payment = event.data.object.payment_intent;

  assert.equal((await stripe(chargeEvent(payment, { refunded: false, amount_refunded: 100 }))).body.note, "part refund");
  assert.equal(soldRows()[0].off, null);

  await stripe(chargeEvent(payment));
  assert.equal(soldRows()[0].off, "refund");
  assert.deepEqual(await post("/activate", { key, machine: MACHINE }), { status: 403, body: { ok: false, error: "off" } });
  assert.equal(usedCount(), 0);
  assert.deepEqual((await post("/check", { key })).body, { ok: true, used: false, sold: true, off: "refund" });
  const page = await thanks(`session_id=${event.data.object.id}`);
  assert.equal(page.status, 410);
  assert.ok(page.html.includes("refunded") && !shownKey(page.html));
  // Stripe sending the refund again changes nothing.
  assert.equal((await stripe(chargeEvent(payment))).status, 200);
  assert.equal(soldRows().length, 1);
});

test("a refund that comes before the 'paid' message: the key is made already off, and never emailed", async () => {
  const event = checkoutEvent();
  net.stripeSessions.set(event.data.object.id, event.data.object);
  const refund = await stripe(chargeEvent(event.data.object.payment_intent));
  assert.equal(refund.status, 200);
  const ask = net.calls.find((call) => call.host === "api.stripe.com");
  assert.equal(ask.path, `/v1/checkout/sessions?payment_intent=${event.data.object.payment_intent}&limit=1`);
  assert.equal(soldRows().length, 1);
  assert.equal(soldRows()[0].off, "refund");
  await stripe(event);
  assert.equal(soldRows().length, 1);
  assert.equal(net.calls.filter((call) => call.host === "api.resend.com").length, 0);
  assert.equal((await thanks(`session_id=${event.data.object.id}`)).status, 410);
});

test("refunds and disputes of other payments on the account change nothing", async () => {
  await stripe(checkoutEvent());
  const other = checkoutEvent({ payment_link: "plink_someone_else" });
  net.stripeSessions.set(other.data.object.id, other.data.object);
  assert.equal((await stripe(chargeEvent(other.data.object.payment_intent))).body.note, "not a Swoopy Pro payment");
  assert.equal((await stripe(chargeEvent("pi_invoice_payment"))).body.note, "not a Swoopy Pro payment");
  assert.equal((await stripe(disputeEvent("pi_invoice_payment"))).body.note, "not a Swoopy Pro payment");
  assert.equal(soldRows().length, 1);
  assert.equal(soldRows()[0].off, null);
});

test("a dispute turns the key off; a won dispute turns it back on, a lost one doesn't", async () => {
  const event = checkoutEvent();
  await stripe(event);
  const key = await makeKey(SECRET, soldRows()[0].serial);
  const payment = event.data.object.payment_intent;
  await stripe(disputeEvent(payment));
  assert.equal(soldRows()[0].off, "dispute");
  assert.equal((await post("/activate", { key, machine: MACHINE })).body.error, "off");
  assert.ok((await thanks(`session_id=${event.data.object.id}`)).html.includes("disputed"));

  await stripe(disputeEvent(payment, { type: "charge.dispute.closed", status: "lost" }));
  assert.equal(soldRows()[0].off, "dispute");
  await stripe(disputeEvent(payment, { type: "charge.dispute.closed", status: "won" }));
  assert.equal(soldRows()[0].off, null);
  assert.equal((await post("/activate", { key, machine: MACHINE })).status, 200);

  // A won dispute doesn't undo a refund.
  const refunded = checkoutEvent();
  await stripe(refunded);
  await stripe(chargeEvent(refunded.data.object.payment_intent));
  await stripe(disputeEvent(refunded.data.object.payment_intent, { type: "charge.dispute.closed", status: "won" }));
  assert.equal(soldRows().find((row) => row.session === refunded.data.object.id).off, "refund");
});

test("sold keys skip serial numbers already used, and always start with a digit", async () => {
  // The first try draws "2222", which a Mac already used: the next free one is taken instead.
  env.DB.db.prepare("INSERT INTO used (serial, machine, at) VALUES ('2222', ?, 'then')").run(MACHINE);
  const real = crypto.getRandomValues.bind(crypto);
  let first = true;
  crypto.getRandomValues = (array) => (first ? ((first = false), array.fill(0)) : real(array));
  try {
    const row = await sell(env, checkoutEvent().data.object);
    assert.notEqual(row.serial, "2222");
  } finally {
    crypto.getRandomValues = real;
  }
  for (let i = 0; i < 300; i++) assert.match((await sell(env, checkoutEvent().data.object)).serial, /^[2-9][2-9A-HJKMNP-Z]{3}$/);
  assert.equal(new Set(soldRows().map((row) => row.serial)).size, soldRows().length);
});
