// Emails a sold key to the buyer through Resend (resend.com, free plan: 3,000 emails a month, 100 a day), so the key
// isn't lost with the thank-you page. Needs RESEND_API_KEY (a secret) and EMAIL_FROM (an address on a domain checked
// in Resend, set in wrangler.toml). Without them nothing is sent and the thank-you page says to save the key.
export function emailReady(env) {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
}

export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function keyEmail(env, key) {
  const help = env.SUPPORT_EMAIL ? `Questions? Just reply to this email.` : "";
  const text = `Thank you for buying Swoopy Pro!

Your key:

${key}

In Swoopy, click Unlock Pro (top right), paste the key and click Unlock. The key unlocks one Mac.

Don't have Swoopy yet? Get it at https://charliesweetland.com/swoopy

${help}`.trim() + "\n";
  const html = `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;color:#222;line-height:1.5">
<p>Thank you for buying Swoopy Pro!</p>
<p>Your key:</p>
<p style="font-family:Menlo,Consolas,monospace;font-size:20px;font-weight:bold;letter-spacing:1px;padding:12px 16px;border-radius:10px;background:#f3effd;display:inline-block">${escapeHtml(key)}</p>
<p>In Swoopy, click <b>Unlock Pro</b> (top right), paste the key and click <b>Unlock</b>. The key unlocks one Mac.</p>
<p>Don't have Swoopy yet? Get it at <a href="https://charliesweetland.com/swoopy">charliesweetland.com/swoopy</a>.</p>
${help ? `<p style="color:#666">${help}</p>` : ""}
</div>`;
  return { subject: "Your Swoopy Pro key", text, html };
}

// Sends the key. Resend won't send twice for the same session (idempotency key) within a day; the "emailed" mark in
// the database covers longer. Throws when Resend refuses, so Stripe sends its message again later and this is retried.
export async function sendKeyEmail(env, to, key, sessionId) {
  const { subject, text, html } = keyEmail(env, key);
  const message = { from: env.EMAIL_FROM, to: [to], subject, text, html };
  if (env.SUPPORT_EMAIL) message.reply_to = env.SUPPORT_EMAIL;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `swoopy-pro-${sessionId}`,
    },
    body: JSON.stringify(message),
  });
  // Only the kind of problem goes in the log (Resend's message can hold the buyer's address).
  if (!response.ok) throw new Error(`Resend answered ${response.status} ${(await response.json().catch(() => ({}))).name ?? ""}`);
}
