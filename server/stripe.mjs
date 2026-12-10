/**
 * Stripe Checkout + webhook verification over the REST API (no SDK, no deps).
 *
 * Configure with:
 *   STRIPE_SECRET_KEY     sk_test_… or sk_live_…
 *   STRIPE_WEBHOOK_SECRET whsec_… from the webhook endpoint in the Stripe dashboard
 *   STRIPE_CURRENCY       optional, defaults to usd
 *   PUBLIC_BASE_URL       optional public origin; otherwise taken from the request
 *   STRIPE_API_URL        override for local tests (defaults to https://api.stripe.com)
 *
 * Card data never touches this server: the visitor pays on Stripe's hosted
 * Checkout page, and plans are only granted from the signed webhook.
 */
import crypto from 'node:crypto';

import { planPrice } from './plans.mjs';

const clean = (value) => String(value || '').trim();

function apiBase() {
  return (clean(process.env.STRIPE_API_URL) || 'https://api.stripe.com').replace(/\/+$/, '');
}

export function stripeInfo() {
  const secret = clean(process.env.STRIPE_SECRET_KEY);
  return {
    configured: Boolean(secret),
    provider: 'stripe',
    mode: secret.startsWith('sk_live') ? 'live' : 'test',
    currency: (clean(process.env.STRIPE_CURRENCY) || 'usd').toLowerCase(),
    webhookConfigured: Boolean(clean(process.env.STRIPE_WEBHOOK_SECRET)),
  };
}

function notConfigured() {
  const err = new Error('Stripe is not configured. Set STRIPE_SECRET_KEY.');
  err.code = 'not_configured';
  return err;
}

/**
 * Create a hosted Checkout session for one plan. The amount comes from
 * server-side plan pricing, never from the browser.
 */
export async function createCheckoutSession({ plan, interval = 'month', email, visitorId, baseUrl }) {
  const info = stripeInfo();
  if (!info.configured) throw notConfigured();

  const period = interval === 'year' ? 'year' : 'month';
  const amount = Math.round(planPrice(plan, period) * 100);
  if (!amount || amount < 50) {
    const err = new Error('That plan has no payable amount.');
    err.code = 'bad_amount';
    throw err;
  }

  const body = new URLSearchParams();
  body.set('mode', 'subscription');
  body.set('success_url', `${baseUrl}/payment?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
  body.set('cancel_url', `${baseUrl}/payment?checkout=cancel&plan=${plan.id}`);
  body.set('customer_email', email);
  body.set('client_reference_id', visitorId);
  body.set('allow_promotion_codes', 'true');
  body.set('billing_address_collection', 'auto');
  body.set('line_items[0][quantity]', '1');
  body.set('line_items[0][price_data][currency]', info.currency);
  body.set('line_items[0][price_data][unit_amount]', String(amount));
  body.set('line_items[0][price_data][recurring][interval]', period);
  body.set('line_items[0][price_data][product_data][name]', `Clipex AI ${plan.name}`);
  body.set('line_items[0][price_data][product_data][description]', plan.tagline);
  body.set('metadata[plan]', plan.id);
  body.set('metadata[interval]', period);
  body.set('metadata[visitor]', visitorId);
  body.set('subscription_data[metadata][plan]', plan.id);
  body.set('subscription_data[metadata][visitor]', visitorId);

  const res = await fetch(`${apiBase()}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${clean(process.env.STRIPE_SECRET_KEY)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(15000),
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(payload?.error?.message || `Stripe returned HTTP ${res.status}`);
    err.status = res.status;
    err.code = payload?.error?.code || 'stripe_error';
    throw err;
  }
  if (!payload?.url) {
    const err = new Error('Stripe did not return a checkout URL.');
    err.code = 'stripe_error';
    throw err;
  }

  return { id: payload.id, url: payload.url, amount, currency: info.currency, interval: period };
}

/**
 * Verify the Stripe-Signature header against the raw request body and return
 * the parsed event. Throws when the secret is missing, the timestamp is stale,
 * or no signature matches.
 */
export function verifyWebhookSignature(rawBody, header, toleranceSec = 300) {
  const secret = clean(process.env.STRIPE_WEBHOOK_SECRET);
  if (!secret) {
    const err = new Error('STRIPE_WEBHOOK_SECRET is not set.');
    err.code = 'not_configured';
    throw err;
  }

  const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const parts = String(header || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }

  if (!timestamp || !signatures.length) throw new Error('Missing Stripe signature timestamp or signature.');

  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSec) {
    throw new Error('Stripe signature timestamp is outside the tolerance window.');
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${raw}`)
    .digest('hex');

  const valid = signatures.some((signature) => {
    try {
      return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
    } catch {
      return false;
    }
  });
  if (!valid) throw new Error('Stripe signature does not match.');

  return JSON.parse(raw);
}
