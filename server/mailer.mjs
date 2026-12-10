/**
 * Contact + plan-request email delivery over the Resend HTTP API (no SDK).
 *
 * Configure with:
 *   RESEND_API_KEY       API key from resend.com
 *   CONTACT_TO_EMAIL     inbox that receives the messages
 *   CONTACT_FROM_EMAIL   verified sender (defaults to Resend's test sender)
 *   CONTACT_BILLING_EMAIL optional, shown on the contact page
 *   RESEND_API_URL       override (defaults to https://api.resend.com)
 *
 * Without a key + inbox the app still archives messages locally and tells the
 * visitor that the inbox is not connected, instead of silently pretending.
 */
const DEFAULT_FROM = 'Clipex AI <onboarding@resend.dev>';

const clean = (value) => String(value || '').trim();

const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]),
  );

export function mailInfo() {
  const inbox = clean(process.env.CONTACT_TO_EMAIL);
  return {
    configured: Boolean(inbox && clean(process.env.RESEND_API_KEY)),
    provider: 'resend',
    inbox,
    billing: clean(process.env.CONTACT_BILLING_EMAIL) || inbox,
    from: clean(process.env.CONTACT_FROM_EMAIL) || DEFAULT_FROM,
  };
}

function notConfigured() {
  const err = new Error('Email delivery is not configured. Set RESEND_API_KEY and CONTACT_TO_EMAIL.');
  err.code = 'not_configured';
  return err;
}

export async function sendMail({ to, subject, text, html, replyTo }) {
  const info = mailInfo();
  if (!info.configured) throw notConfigured();

  const base = clean(process.env.RESEND_API_URL) || 'https://api.resend.com';
  const res = await fetch(`${base.replace(/\/+$/, '')}/emails`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${clean(process.env.RESEND_API_KEY)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: info.from,
      to: [to || info.inbox],
      subject,
      text,
      html,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
    signal: AbortSignal.timeout(15000),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.message || payload?.error || `Email provider returned HTTP ${res.status}`);
  }
  return { id: payload?.id || null };
}

export async function sendContactEmail(entry) {
  const info = mailInfo();
  if (!info.configured) throw notConfigured();

  const subject = `[Clipex AI] ${entry.topic} — ${entry.name}`;
  const text = [
    'New message from the Clipex AI contact form',
    '',
    `Name:    ${entry.name}`,
    `Email:   ${entry.email}`,
    `Topic:   ${entry.topic}`,
    `Sent:    ${entry.at}`,
    `Browser: ${entry.visitor}`,
    '',
    entry.message,
  ].join('\n');
  const html = `
    <h2 style="margin:0 0 12px;font-family:system-ui,sans-serif">New contact message</h2>
    <p style="margin:0 0 8px;font-family:system-ui,sans-serif">
      <strong>${escapeHtml(entry.name)}</strong> &lt;${escapeHtml(entry.email)}&gt;
    </p>
    <p style="margin:0 0 16px;font-family:system-ui,sans-serif;color:#5d6470">
      <strong>Topic:</strong> ${escapeHtml(entry.topic)}<br />
      <strong>Sent:</strong> ${escapeHtml(entry.at)}
    </p>
    <pre style="white-space:pre-wrap;font:inherit;background:#f6f7f1;border-radius:10px;padding:14px">${escapeHtml(entry.message)}</pre>
  `;

  return sendMail({ to: info.inbox, subject, text, html, replyTo: entry.email });
}

export async function sendOrderEmail(order) {
  const info = mailInfo();
  if (!info.configured) throw notConfigured();

  const period = order.interval === 'year' || order.interval === 'month' ? order.interval : '';
  const amount = Number.isFinite(Number(order.amount)) ? Number(order.amount) : order.price;
  const summary = period ? `$${amount} / ${period}` : `$${amount}`;
  const paid = order.status === 'paid';
  const canceled = order.status === 'canceled';
  const headline = paid
    ? 'Payment received — plan activated'
    : canceled
      ? 'Subscription ended'
      : order.mode === 'stripe'
        ? 'Checkout started'
        : 'Plan request';
  const note = paid
    ? 'Stripe confirmed the payment, so this plan is now active for the visitor.'
    : canceled
      ? 'The subscription was cancelled, so the visitor was moved back to the Free plan.'
      : order.mode === 'stripe'
        ? 'The visitor was sent to Stripe Checkout. The plan activates only when a signed payment webhook arrives.'
        : 'Demo checkout: no payment was taken and no plan was activated. Follow up with a payment link once billing is connected.';

  const subject = `[Clipex AI] ${headline}: ${order.planName} (${summary}) — ${order.email || 'no email'}`;
  const text = [
    `${headline} on the Clipex AI payment page.`,
    '',
    `Reference:   ${order.id}`,
    `Plan:        ${order.planName} (${order.plan}) — ${summary}`,
    `Email:       ${order.email || '—'}`,
    `Requested:   ${order.at}`,
    ...(order.stripeSessionId ? [`Stripe:      ${order.stripeSessionId}`] : []),
    '',
    note,
  ].join('\n');

  const html = `
    <h2 style="margin:0 0 12px;font-family:system-ui,sans-serif">${escapeHtml(headline)}</h2>
    <p style="margin:0 0 8px;font-family:system-ui,sans-serif">
      <strong>${escapeHtml(order.planName)}</strong> — ${escapeHtml(summary)}
    </p>
    <p style="margin:0 0 8px;font-family:system-ui,sans-serif">
      Contact: <a href="mailto:${escapeHtml(order.email || '')}">${escapeHtml(order.email || '—')}</a>
    </p>
    <p style="margin:0 0 16px;font-family:system-ui,sans-serif;color:#5d6470">
      Reference ${escapeHtml(order.id)} · ${escapeHtml(order.at)}
    </p>
    <p style="font-family:system-ui,sans-serif;font-size:14px;color:#6a5a12">
      ${escapeHtml(note)}
    </p>
  `;

  return sendMail({ to: info.inbox, subject, text, html, replyTo: order.email || undefined });
}
