# Swoopy Pro: the key server

A small Cloudflare Worker (free plan) that makes each Swoopy Pro key unlock **one Mac**, and sells keys through
Stripe. Keys come two ways:

- **Bought:** a buyer pays $5 on the Stripe Payment Link, lands on this server's thank-you page and sees the key; it's
  also emailed. Stripe's message to `/stripe-webhook` makes the key. A full refund or a dispute turns it off.
- **By hand:** the owner runs `tools/pro-keys.sh new "name"` and emails the key.

Both are the same kind of key (20 characters, made from the same secret). When a key is entered, Swoopy sends it here
once with its Mac id (a hash that can't be traced back to the Mac). The first Mac gets it; the same Mac can enter it
again later (a reinstall); every other Mac is refused. Sold keys' serial numbers (the first 4 characters) start with
a digit, hand-made ones with a letter, so they never clash.

| Address | What it does |
|---|---|
| `POST /activate` | The app sends `{key, machine}`. Answers `{ok: true, token}` (signed for this key and this Mac; the app keeps it and checks it at every launch with no internet), `{ok: false, error: "used"}` for any other Mac, or `"off"` for a refunded or disputed key. |
| `POST /check` | `{key}` → `{ok: true, used, sold, off}`. Changes nothing. The key tool asks it. |
| `POST /stripe-webhook` | Stripe's messages, signature checked: `checkout.session.completed` and `checkout.session.async_payment_succeeded` make the key (once per checkout, even if Stripe sends twice) and email it; `charge.refunded` (all of it) and `charge.dispute.created` turn it off; `charge.dispute.closed` (won) turns it back on. Only checkouts from the Swoopy Pro link (`STRIPE_PAYMENT_LINK`) count. |
| `GET /thanks?session_id=cs_…` | The page Stripe sends the buyer to. Shows the key; if Stripe's message isn't here yet, asks Stripe (restricted key). A bank payment still going through: "Almost there", reloading for 5 minutes, then "we'll email your key". |
| `GET /` | "Swoopy Pro" (to see it's up). |

Errors: `typo`, `wrong-key` (not made with this server's secret), `used`, `off`, `rate-limited` (10 tries a minute
per internet address), `bad-request`, `server`.

The database (D1 `swoopy-pro`) keeps which keys were used and by which Mac id (table `used`), and which keys were sold,
for which Stripe checkout and payment, when they were emailed and whether they're off (table `sold`). Never the
buyer's email or the key itself.

A Mac that unlocked Pro before a refund keeps it: the app works offline and doesn't check again. Only new unlocks
are refused.

## Two copies

| | Real | Test |
|---|---|---|
| Worker | `swoopy-pro` | `swoopy-pro-test` |
| Address | https://swoopy-pro.swoopy-pro-server.workers.dev | https://swoopy-pro-test.swoopy-pro-server.workers.dev |
| Database | D1 `swoopy-pro` | D1 `swoopy-pro-test` |
| Stripe | live (real money) | sandbox |
| `KEY_SECRET`, `SIGNING_KEY` | the real ones | test ones (`Pitch Shift Keys/stripe-test/`): its keys never unlock a real Swoopy |
| Put a change online | `npm run deploy` | `npm run deploy:test` |

Both deploy commands run the tests and add new database tables first.

## Secrets

Never in a file in this folder. They live in `~/Library/Application Support/Pitch Shift Keys/` (made once by
`tools/pro-keys.sh server-setup`) and on Cloudflare (`npx wrangler secret put NAME`, add `--env test` for the test
copy).

| Secret | What it is | From |
|---|---|---|
| `KEY_SECRET` | makes and checks keys; never change it once keys are sent out | `server-secret.txt` |
| `SIGNING_KEY` | signs the tokens (the app holds the public half: `ProConfig.serverKey`) | `server-signing-private.txt` |
| `STRIPE_PAYMENT_LINK` | the Swoopy Pro Payment Link's id (`plink_…`; not really secret) | `npm run stripe-setup` |
| `STRIPE_WEBHOOK_SECRET` | proves a message comes from Stripe (`whsec_…`) | `npm run stripe-setup` |
| `STRIPE_RESTRICTED_KEY` | reads Checkout Sessions, nothing else (`rk_…`) | made on Stripe's website, pasted into `npm run stripe-setup` |
| `RESEND_API_KEY` | sends the key email through Resend (`re_…`) | resend.com → API Keys (Sending access) |

Settings that aren't secret are in `wrangler.toml`: `STRIPE_MODE`, `EMAIL_FROM`, `SUPPORT_EMAIL`.

## Selling through Stripe

In this folder, after `npm install`, in Terminal:

```
npm run stripe-setup -- test     # Stripe sandbox + the test copy
npm run stripe-setup -- live     # real money + the real copy (deploy it first: npm run deploy)
```

It signs in to Stripe if needed (`stripe login`), then makes or finds the product "Swoopy Pro" (tax code
`txcd_10202000`, downloadable software), the $5 price, the Payment Link (Managed Payments on; after paying it sends the
buyer to `/thanks`), and the webhook (API version pinned in `src/stripe.js`), and puts `STRIPE_PAYMENT_LINK` and
`STRIPE_WEBHOOK_SECRET` on Cloudflare without showing them. It asks you to make one restricted key on Stripe's website
(Checkout Sessions: Read, everything else None) and paste it. In live mode it also puts the Buy link on the website
page. Running it again changes nothing that's already right.

**Email (Resend, free: 3,000 a month, 100 a day):** sign up at resend.com (needs 18+), add the domain
`charliesweetland.com` (Resend can add its DNS records on Cloudflare by itself), make an API key with Sending access,
then `npx wrangler secret put RESEND_API_KEY` (and `--env test`). The email comes from `EMAIL_FROM`; replies go to
`SUPPORT_EMAIL`. Without it, the thank-you page tells the buyer to save the key.

## Checking it

- `npm test`: the tests, with a real SQLite database in memory and stand-ins for Stripe and Resend. No internet, no
  accounts. They also check the fixed examples in `../tools/pro-keys-test.txt`, which the app (`--pro-test`) and the
  key tool (`test`) check too.
- The test copy with made-up Stripe messages: sign the body with the test copy's `STRIPE_WEBHOOK_SECRET` the way
  `test/stripe-fake.mjs` (`signed`) does and POST it to `/stripe-webhook`.
- A real sandbox purchase: open the test Payment Link, pay with card 4242 4242 4242 4242, see the key; refund it in
  Stripe and the key says "off".
- The key tool against the test copy: `PITCH_SHIFT_KEYS_DIR="$HOME/Library/Application Support/Pitch Shift Keys/stripe-test"
  SWOOPY_PRO_SERVER=https://swoopy-pro-test.swoopy-pro-server.workers.dev tools/pro-keys.sh check KEY`.
- On this Mac: `npx wrangler d1 migrations apply swoopy-pro-test --local --env test --persist-to DIR`, then
  `npx wrangler dev --local --env test --env-file FILE --persist-to DIR` (FILE: `KEY_SECRET=…` etc., kept outside the
  repo). Point the app at it with `--pro-server http://127.0.0.1:8787 --pro-file F --pro-key KEY`.

## Looking things up

- Keys sold: Cloudflare dashboard → **Storage & Databases → D1 → swoopy-pro → sold**, or
  `npx wrangler d1 execute swoopy-pro --remote --command "SELECT * FROM sold ORDER BY at DESC"`. A buyer's key from its
  serial: in Stripe find their payment → its Checkout Session id → the row's serial; `SELECT serial FROM sold WHERE
  session = 'cs_…'`. The thank-you link (`/thanks?session_id=cs_…`) shows it again too.
- Which keys were used: table `used`, or `SELECT * FROM used`. `issued.txt` says who each hand-made key was for.
- Someone got a new Mac: make them a new key (`tools/pro-keys.sh new`). Or free the old one so it works on the next
  Mac that enters it: `npx wrangler d1 execute swoopy-pro --remote --command "DELETE FROM used WHERE serial = 'ABCD'"`.
- Turn a sold key back on by hand: `UPDATE sold SET off = NULL WHERE serial = 'ABCD'`.
- Logs: Cloudflare dashboard → Workers → swoopy-pro → Logs. One line per Stripe message (event id, type, what
  happened), never a key or an email address.
- Free plan limits that matter: 100,000 requests a day; D1 100,000 writes a day.
