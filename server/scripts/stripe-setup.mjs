#!/usr/bin/env node
// Sets up selling Swoopy Pro through Stripe, in one go. Run it in Terminal, in server/:
//
//   npm run stripe-setup -- test     Stripe's sandbox + the test key server (swoopy-pro-test). No real money.
//   npm run stripe-setup -- live     real money + the real key server (swoopy-pro). Only once the Stripe account is live.
//
// It makes (or finds, so it's safe to run again) the product "Swoopy Pro", its $5 price and the Payment Link (with
// Stripe Managed Payments, so Stripe handles sales tax; --no-managed-payments leaves that off), the webhook that tells
// the key server about payments, refunds and disputes, and puts what the key server needs on Cloudflare
// (STRIPE_PAYMENT_LINK, STRIPE_WEBHOOK_SECRET, STRIPE_RESTRICTED_KEY) without showing any secret. It asks you to paste
// one thing: a restricted key you make on Stripe's website (it tells you how). In live mode it also puts the Buy link
// on the website page (../../Charlie Website/swoopy/index.html), for you to publish.
//
// Needs the Stripe CLI signed in (it runs "stripe login" if not) and wrangler signed in to Cloudflare.
// --new-webhook-secret makes the webhook again (a new secret); --new-restricted-key asks for the key again.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { STRIPE_VERSION } from "../src/stripe.js";

const args = process.argv.slice(2);
const mode = args.find((arg) => !arg.startsWith("--"));
if (mode !== "test" && mode !== "live") {
  console.error("Use: npm run stripe-setup -- test   (or live)");
  process.exit(1);
}
const live = mode === "live";
const managed = !args.includes("--no-managed-payments");
const serverDir = fileURLToPath(new URL("..", import.meta.url));
const server = process.env.SWOOPY_PRO_SERVER
  ?? (live ? "https://swoopy-pro.swoopy-pro-server.workers.dev" : "https://swoopy-pro-test.swoopy-pro-server.workers.dev");
const thanksURL = `${server}/thanks?session_id={CHECKOUT_SESSION_ID}`;
const webhookURL = `${server}/stripe-webhook`;
const website = process.env.SWOOPY_WEBSITE ?? `${homedir()}/Projects/Charlie Website/swoopy/index.html`;
const EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "charge.refunded",
  "charge.dispute.created", "charge.dispute.closed"];
const PRICE_KEY = "swoopy-pro-usd-5";
const STRIPE = process.env.STRIPE_BIN ?? "stripe";
const WRANGLER = process.env.WRANGLER_BIN ?? `${serverDir}node_modules/.bin/wrangler`;
const STRIPE_API = process.env.STRIPE_API ?? "https://api.stripe.com";

const say = (text) => console.log(text);
function stop(text) {
  console.error(`\nStopped: ${text}`);
  process.exit(1);
}

// One Stripe API call through the Stripe CLI (signed in with "stripe login"). Returns the answer's JSON.
function stripe(method, path, data = {}) {
  const flags = [method, path, "--stripe-version", STRIPE_VERSION];
  if (live) flags.push("--live");
  if (live && method !== "get") flags.push("--confirm");
  for (const [name, value] of Object.entries(data)) {
    for (const one of [value].flat()) flags.push("-d", `${name}=${one}`);
  }
  const run = spawnSync(STRIPE, flags, { encoding: "utf8" });
  if (run.error) stop(`the Stripe CLI didn't run (${run.error.message}). Install it with: brew install stripe/stripe-cli/stripe`);
  let answer;
  try {
    answer = JSON.parse(run.stdout);
  } catch {
    stop(`Stripe's answer to ${method.toUpperCase()} ${path} wasn't readable: ${(run.stderr || run.stdout).trim().slice(0, 300)}`);
  }
  if (answer.error) stop(`Stripe said no to ${method.toUpperCase()} ${path}: ${answer.error.message}`);
  return answer;
}

// Puts a value on the key server (Cloudflare) without showing it.
function putSecret(name, value) {
  const flags = ["secret", "put", name, "--env", live ? "" : "test"];
  const run = spawnSync(WRANGLER, flags, { cwd: serverDir, input: value, encoding: "utf8" });
  if (run.status !== 0) stop(`couldn't put ${name} on the key server: ${(run.stderr || run.stdout).trim().slice(-300)}`);
  say(`  ✓ ${name} is on the key server`);
}

function secretNames() {
  const run = spawnSync(WRANGLER, ["secret", "list", "--env", live ? "" : "test"], { cwd: serverDir, encoding: "utf8" });
  return run.status === 0 ? [...run.stdout.matchAll(/"name":\s*"([A-Z_]+)"/g)].map((m) => m[1]) : [];
}

// Reads one line without showing it (or plainly, when this isn't a Terminal window).
function askHidden(question) {
  process.stdout.write(question);
  if (!process.stdin.isTTY) return Promise.resolve(readFileSync(0, "utf8").split("\n")[0].trim());
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", function listen(chunk) {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", listen);
          process.stdout.write("\n");
          return resolve(text.trim());
        }
        if (c === "\u0003") process.exit(1);
        if (c === "\u007f") text = text.slice(0, -1);
        else text += c;
      }
    });
  });
}

say(`Swoopy Pro on Stripe: ${live ? "LIVE (real money)" : "sandbox (test, no real money)"}\n`);

// 0. The key server must be the one that can sell (an older one answers 404 here).
const probe = await fetch(webhookURL, { method: "POST", body: "{}" }).catch(() => null);
if (probe?.status !== 400) stop(`${server} isn't the selling key server yet. In server/, run: npm run ${live ? "deploy" : "deploy:test"}`);

// 1. Signed in to Stripe?
const signedIn = () => {
  const run = spawnSync(STRIPE, ["get", "/v1/products", "-d", "limit=1", ...(live ? ["--live"] : [])], { encoding: "utf8" });
  try {
    return run.status === 0 && JSON.parse(run.stdout).object === "list";
  } catch {
    return false;
  }
};
if (!signedIn()) {
  say("The Stripe CLI isn't signed in. Signing in now (a Stripe page opens in your browser: click Allow).");
  spawnSync(STRIPE, ["login"], { stdio: "inherit" });
  if (!signedIn()) stop(`still not signed in${live ? " for live mode (on the Stripe login page, allow live mode)" : ""}. Run: stripe login`);
}
const account = spawnSync(STRIPE, ["get", "/v1/account", ...(live ? ["--live"] : [])], { encoding: "utf8" });
const accountInfo = (() => { try { return JSON.parse(account.stdout); } catch { return {}; } })();
say(`Stripe account: ${accountInfo.settings?.dashboard?.display_name || accountInfo.business_profile?.name || accountInfo.id || "(signed in)"}`);

// 2. The product and its $5 price (found again by the price's lookup key).
let price = stripe("get", "/v1/prices", { "lookup_keys[]": PRICE_KEY, active: "true", "expand[]": "data.product" }).data[0];
if (price) {
  say(`  ✓ Product "Swoopy Pro" and its $5 price are there (${price.id})`);
} else {
  const product = stripe("post", "/v1/products", {
    name: "Swoopy Pro",
    description: "Unlocks Swoopy Pro on one Mac: the AI voice changer, Super Advanced and the Soundboard.",
    tax_code: "txcd_10202000",  // Downloadable Software - personal use (allowed with Managed Payments)
    "metadata[swoopy]": "pro",
  });
  price = stripe("post", "/v1/prices", { product: product.id, unit_amount: "500", currency: "usd", lookup_key: PRICE_KEY });
  say(`  ✓ Made product "Swoopy Pro" (${product.id}) and its $5 price (${price.id})`);
}

// 3. The Payment Link: after paying, Stripe sends the buyer to the key server's thank-you page.
const links = stripe("get", "/v1/payment_links", { active: "true", limit: "100" }).data
  .filter((link) => link.metadata?.swoopy === "pro");
let link = links.find((one) => one.after_completion?.redirect?.url === thanksURL
  && (one.managed_payments === undefined || Boolean(one.managed_payments?.enabled) === managed));
if (link) {
  say(`  ✓ Payment Link is there: ${link.url}`);
} else {
  const fields = {
    "line_items[0][price]": price.id,
    "line_items[0][quantity]": "1",
    "after_completion[type]": "redirect",
    "after_completion[redirect][url]": thanksURL,
    "metadata[swoopy]": "pro",
  };
  if (managed) fields["managed_payments[enabled]"] = "true";
  link = stripe("post", "/v1/payment_links", fields);
  say(`  ✓ Made the Payment Link${managed ? " (Managed Payments on)" : ""}: ${link.url}`);
  for (const old of links) {
    stripe("post", `/v1/payment_links/${old.id}`, { active: "false" });
    say(`  ✓ Turned off the older link ${old.url}`);
  }
}
// The older links too, so a slow bank payment started on one still gets its key.
putSecret("STRIPE_PAYMENT_LINK", [...new Set([link.id, ...links.map((one) => one.id)])].join(","));

// 4. The webhook. Stripe shows its secret only when it's made, so it goes straight to the key server.
const hooks = stripe("get", "/v1/webhook_endpoints", { limit: "100" }).data.filter((hook) => hook.url === webhookURL);
if (hooks.length && !args.includes("--new-webhook-secret") && secretNames().includes("STRIPE_WEBHOOK_SECRET")) {
  stripe("post", `/v1/webhook_endpoints/${hooks[0].id}`, { "enabled_events[]": EVENTS, disabled: "false" });
  say(`  ✓ Webhook is there (${hooks[0].id})`);
} else {
  for (const old of hooks) stripe("delete", `/v1/webhook_endpoints/${old.id}`);
  const hook = stripe("post", "/v1/webhook_endpoints", {
    url: webhookURL, "enabled_events[]": EVENTS, api_version: STRIPE_VERSION, description: "Swoopy Pro keys",
  });
  say(`  ✓ Made the webhook (${hook.id})`);
  putSecret("STRIPE_WEBHOOK_SECRET", hook.secret);
}

// 5. The restricted key: the key server reads Checkout Sessions with it, and can do nothing else.
if (!secretNames().includes("STRIPE_RESTRICTED_KEY") || args.includes("--new-restricted-key")) {
  say(`
One thing to do by hand: make a restricted key on Stripe's website.
  1. Open https://dashboard.stripe.com/apikeys ${live ? "in live mode" : "in the sandbox (its name shows at the top left)"}.
  2. Click Create secret key (or Create restricted key), and pick custom permissions (a restricted key).
  3. Name: Swoopy Pro server. Checkout Sessions: Read. Everything else: None.
  4. Create it and copy the key (it starts with rk_${live ? "live" : "test"}_).`);
  const key = await askHidden("  5. Paste it here and press Return (it won't show; just Return skips it for now): ");
  if (!key) {
    say("  ! Skipped: without it, the thank-you page waits for Stripe's message (usually seconds) instead of asking Stripe.");
  } else if (!key.startsWith(`rk_${live ? "live" : "test"}_`)) {
    stop(`that isn't a ${live ? "live" : "sandbox"} restricted key (it should start with rk_${live ? "live" : "test"}_), so it wasn't saved. Run this again: the rest is done.`);
  } else {
    const ask = (path) => fetch(`${STRIPE_API}/v1/${path}`, { headers: { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_VERSION } });
    if (!(await ask("checkout/sessions?limit=1")).ok) stop("that key can't read Checkout Sessions. Make it again with Checkout Sessions: Read.");
    if ((await ask("customers?limit=1")).ok) say("  ! That key can do more than it needs (it can read customers). It works, but a key with only Checkout Sessions: Read is safer.");
    putSecret("STRIPE_RESTRICTED_KEY", key);
  }
} else {
  say("  ✓ The restricted key is already on the key server");
}

// 6. The Buy button on the website (live only; publishing the website is a separate step).
if (live && existsSync(website)) {
  const html = readFileSync(website, "utf8");
  const changed = html.replace(/(<a\b[^>]*\bdata-buy\b[^>]*\bhref=")[^"]*(")|(<a\b[^>]*\bhref=")[^"]*("[^>]*\bdata-buy\b)/g,
    (_, a1, a2, b1, b2) => (a1 ? `${a1}${link.url}${a2}` : `${b1}${link.url}${b2}`));
  if (changed !== html) {
    writeFileSync(website, changed);
    say(`  ✓ The Buy button on ${website} now opens the Payment Link (publish the website to put it online)`);
  } else if (!html.includes(link.url)) {
    say(`  ! No Buy button (data-buy) in ${website}: put ${link.url} on the page by hand`);
  }
}

say(`
Done. Buy link: ${link.url}
After paying, buyers land on ${server}/thanks and see their key.${live ? "" : "\nTry it: open the Buy link, pay with card 4242 4242 4242 4242 (any date ahead, any 3 digits)."}`);
