-- Keys sold through Stripe: one row per paid checkout. Sold keys' serial numbers start with a digit (2-9); keys made
-- by hand on the owner's Mac (tools/pro-keys.sh new) start with a letter, so the two never share a serial number.
CREATE TABLE IF NOT EXISTS sold (
  serial TEXT PRIMARY KEY,
  session TEXT NOT NULL UNIQUE,  -- the Stripe Checkout Session (cs_...)
  payment TEXT,                  -- its PaymentIntent (pi_...), to find the key again on a refund or a dispute
  at TEXT NOT NULL,
  emailed TEXT,                  -- when the key was emailed to the buyer
  off TEXT                       -- why the key no longer unlocks a Mac: "refund" or "dispute"
);
CREATE INDEX IF NOT EXISTS sold_payment ON sold (payment);
