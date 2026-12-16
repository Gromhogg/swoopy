// Keys sold through Stripe (the D1 table "sold", migrations/0002_sold.sql). A sold key is the same kind of key as one
// made by hand with tools/pro-keys.sh new (same secret, same 20 characters, unlocks one Mac); only its serial number
// starts with a digit, while hand-made ones start with a letter, so the two never get the same serial number.
import { ALPHABET, SERIAL_LENGTH, makeKey } from "./key.js";
import { idOf, stripeGet, ourSession } from "./stripe.js";

const FIRST = "23456789";

function randomSerial() {
  const numbers = crypto.getRandomValues(new Uint32Array(SERIAL_LENGTH));
  return [...numbers].map((n, i) => (i === 0 ? FIRST[n % FIRST.length] : ALPHABET[n % ALPHABET.length])).join("");
}

export async function findSold(env, sessionId) {
  return env.DB.prepare("SELECT * FROM sold WHERE session = ?1").bind(sessionId).first();
}

export function soldKey(env, row) {
  return makeKey(env.KEY_SECRET, row.serial);
}

// The key for a paid Checkout Session: made the first time, the same one every time after, even when Stripe's message
// and the thank-you page ask at the same moment. Returns its row ({ serial, session, payment, at, emailed, off }).
export async function sell(env, session) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const serial = randomSerial();
    // A serial number that is free (not sold, not used); "DO NOTHING" when this session already has a key.
    const [, found] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO sold (serial, session, payment, at)
        SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM used WHERE serial = ?1) ON CONFLICT DO NOTHING`)
        .bind(serial, session.id, idOf(session.payment_intent), new Date().toISOString()),
      env.DB.prepare("SELECT * FROM sold WHERE session = ?1").bind(session.id),
    ]);
    if (found.results?.[0]) return found.results[0];
  }
  throw new Error("no free serial number after 20 tries");
}

// A full refund or a dispute: the key bought with this payment no longer unlocks a Mac (a Mac that already has it
// keeps it: the app works offline). Returns a short note for the log.
export async function turnOff(env, payment, reason) {
  if (!payment) return "no payment";
  let row = await env.DB.prepare("SELECT serial FROM sold WHERE payment = ?1").bind(payment).first();
  if (!row) {
    // No key yet (Stripe's "paid" message can come after this one): find the payment's Checkout Session, make its
    // key now and turn it off, so a later "paid" message or the thank-you page never hands out a working key.
    const list = await stripeGet(env, `checkout/sessions?payment_intent=${encodeURIComponent(payment)}&limit=1`);
    const session = list?.data?.find((s) => ourSession(env, s));
    if (!session) return "not a Swoopy Pro payment";
    row = await sell(env, session);
  }
  await env.DB.prepare("UPDATE sold SET off = ?2 WHERE payment = ?1 AND off IS NULL").bind(payment, reason).run();
  return `key ${row.serial} off (${reason})`;
}

// A dispute the seller won: the key works again (only if a dispute turned it off).
export async function turnBackOn(env, payment) {
  if (!payment) return "no payment";
  const result = await env.DB.prepare("UPDATE sold SET off = NULL WHERE payment = ?1 AND off = 'dispute'").bind(payment).run();
  return result.meta?.changes ? "key back on (dispute won)" : "nothing to turn back on";
}

export async function markEmailed(env, sessionId) {
  await env.DB.prepare("UPDATE sold SET emailed = ?2 WHERE session = ?1").bind(sessionId, new Date().toISOString()).run();
}

// Why a key's serial number no longer unlocks a Mac ("refund" or "dispute"), or null.
export async function offReason(env, serial) {
  return (await env.DB.prepare("SELECT off FROM sold WHERE serial = ?1").bind(serial).first())?.off ?? null;
}
