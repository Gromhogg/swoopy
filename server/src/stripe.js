// Stripe: checking that a webhook message really comes from Stripe, reading a Checkout Session with the restricted
// key (Checkout Sessions: Read, nothing else), and deciding which sessions get a key.
import { sameText } from "./key.js";

// The Stripe API version this server is written for (the webhook endpoint uses the same one).
export const STRIPE_VERSION = "2026-11-18.endive";

const encoder = new TextEncoder();

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The Stripe-Signature header is "t=TIME,v1=SIGNATURE[,v1=…]". The signature is HMAC-SHA-256 of "TIME.BODY" with the
// webhook's signing secret (whsec_…). Any v1 may match (there are two while a secret is being changed). Messages more
// than `tolerance` seconds old are refused, so an old message can't be sent again.
export async function verifyStripeSignature(rawBody, header, secret, now = Math.floor(Date.now() / 1000), tolerance = 300) {
  if (!secret || !header) return false;
  let time = null;
  const signatures = [];
  for (const part of header.split(",")) {
    const [name, value] = part.split("=", 2).map((s) => s?.trim());
    if (name === "t") time = value;
    else if (name === "v1" && value) signatures.push(value);
  }
  if (!time || !/^\d+$/.test(time) || signatures.length === 0) return false;
  if (Math.abs(now - Number(time)) > tolerance) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret.trim()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${time}.${rawBody}`)));
  return signatures.some((signature) => sameText(signature, expected));
}

// GET from Stripe's API with the restricted key. The object, or null when Stripe says it doesn't exist.
export async function stripeGet(env, path) {
  if (!env.STRIPE_RESTRICTED_KEY) throw new Error("STRIPE_RESTRICTED_KEY is not set");
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_RESTRICTED_KEY.trim()}`, "Stripe-Version": STRIPE_VERSION },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Stripe answered ${response.status}`);
  return response.json();
}

// An id from a field that is either the id or the whole object.
export function idOf(field) {
  return typeof field === "string" ? field : field?.id ?? null;
}

// A Checkout Session from the Swoopy Pro Payment Link (STRIPE_PAYMENT_LINK: its plink_… id, or several with commas),
// in this server's mode (STRIPE_MODE "live" takes only real payments; anything else only sandbox ones). Without a
// link id nothing counts, so no other sale on the same Stripe account ever makes a key.
export function ourSession(env, session) {
  const links = String(env.STRIPE_PAYMENT_LINK ?? "").split(",").map((link) => link.trim()).filter(Boolean);
  return session?.object === "checkout.session" && links.includes(idOf(session.payment_link))
    && session.livemode === (env.STRIPE_MODE === "live");
}

// …and paid for: finished, and the money is in (a bank payment that is still going through is "unpaid").
export function paidSession(env, session) {
  return ourSession(env, session) && session.status === "complete"
    && (session.payment_status === "paid" || session.payment_status === "no_payment_required");
}
