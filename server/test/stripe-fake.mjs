// Stand-ins for Stripe and Resend in the tests: signed webhook messages like Stripe's, and a fetch that answers for
// api.stripe.com (Checkout Sessions) and api.resend.com (emails) and remembers every call. Nothing goes online.
export const WEBHOOK_SECRET = "whsec_test_only_not_a_real_secret";
export const LINK = "plink_swoopy_pro_test";

const encoder = new TextEncoder();
let counter = 0;
const nextId = (prefix) => `${prefix}${Date.now().toString(36)}${(counter++).toString(36).padStart(6, "0")}`;

// The Stripe-Signature header for a body, the way Stripe makes it.
export async function signed(body, time = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${time}.${body}`)));
  return `t=${time},v1=${[...signature].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// A "checkout.session.completed" message for a paid sandbox checkout from the Swoopy Pro link; `change` replaces
// fields of the session (and `type` the message's type).
export function checkoutEvent({ type = "checkout.session.completed", ...change } = {}) {
  const session = {
    id: nextId("cs_test_a1"),
    object: "checkout.session",
    livemode: false,
    mode: "payment",
    payment_link: LINK,
    payment_intent: nextId("pi_"),
    status: "complete",
    payment_status: "paid",
    amount_total: 500,
    currency: "usd",
    customer_details: { email: "buyer@example.com", name: "A Buyer" },
    ...change,
  };
  return { id: nextId("evt_"), object: "event", type, livemode: session.livemode, data: { object: session } };
}

export function chargeEvent(payment, change = {}) {
  const charge = { id: nextId("ch_"), object: "charge", payment_intent: payment, amount: 500, amount_refunded: 500, refunded: true, ...change };
  return { id: nextId("evt_"), object: "event", type: "charge.refunded", data: { object: charge } };
}

export function disputeEvent(payment, { type = "charge.dispute.created", ...change } = {}) {
  const dispute = { id: nextId("dp_"), object: "dispute", payment_intent: payment, charge: nextId("ch_"), status: "needs_response", ...change };
  return { id: nextId("evt_"), object: "event", type, data: { object: dispute } };
}

export function fakeInternet() {
  const realFetch = globalThis.fetch;
  const state = { calls: [], stripeSessions: new Map(), stripeDown: false, resendDown: false, restore: () => { globalThis.fetch = realFetch; } };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === "POST" ? await request.text() : "";
    const call = {
      host: url.host, path: url.pathname + url.search, method: request.method,
      headers: Object.fromEntries(request.headers), body: text ? JSON.parse(text) : null,
    };
    state.calls.push(call);
    let response;
    if (url.host === "api.stripe.com") {
      if (state.stripeDown) response = reply(500, { error: { message: "down" } });
      else if (url.pathname === "/v1/checkout/sessions") {
        const payment = url.searchParams.get("payment_intent");
        response = reply(200, { object: "list", data: [...state.stripeSessions.values()].filter((s) => s.payment_intent === payment) });
      } else {
        const session = state.stripeSessions.get(url.pathname.replace("/v1/checkout/sessions/", ""));
        response = session ? reply(200, session) : reply(404, { error: { type: "invalid_request_error" } });
      }
    } else if (url.host === "api.resend.com") {
      response = state.resendDown ? reply(503, { name: "application_error", message: "for buyer@example.com" }) : reply(200, { id: nextId("email_") });
    } else {
      throw new Error(`the tests don't go online (${url.host})`);
    }
    call.status = response.status;
    return response;
  };
  return state;
}
