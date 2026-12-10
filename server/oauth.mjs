/**
 * "Sign in with Google" and "Sign in with Apple".
 *
 * Plain OAuth 2.0 / OpenID Connect over fetch and node:crypto, no dependencies.
 * Each provider sends the visitor to its own page, then back to us with a code.
 * We exchange the code on the server and check the returned ID token
 * (signature, issuer, audience, expiry) before we trust the email in it.
 *
 * Keys come from the environment:
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 *   APPLE_CLIENT_ID (the Services ID), APPLE_TEAM_ID, APPLE_KEY_ID,
 *   APPLE_PRIVATE_KEY (the .p8 file content; \n is accepted)
 */
import crypto from 'node:crypto';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const APPLE_AUTH = 'https://appleid.apple.com/auth/authorize';
const APPLE_TOKEN = 'https://appleid.apple.com/auth/token';
const APPLE_KEYS = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';

const env = (name) => String(process.env[name] || '').trim();
const signInError = (message) => {
  const err = new Error(message);
  err.status = 400;
  return err;
};

export const PROVIDERS = ['google', 'apple'];

/** Which buttons the site can show. Also used by /api/auth/providers. */
export function oauthInfo() {
  return {
    google: Boolean(env('GOOGLE_CLIENT_ID') && env('GOOGLE_CLIENT_SECRET')),
    apple: Boolean(env('APPLE_CLIENT_ID') && env('APPLE_TEAM_ID') && env('APPLE_KEY_ID') && env('APPLE_PRIVATE_KEY')),
  };
}

export function redirectUriFor(provider, baseUrl) {
  return `${baseUrl}/api/auth/${provider}/callback`;
}

export function authUrlFor(provider, { baseUrl, state, nonce }) {
  const info = oauthInfo();
  if (!info[provider]) throw signInError(`${provider === 'apple' ? 'Apple' : 'Google'} sign-in is not set up on this site yet.`);

  if (provider === 'google') {
    const url = new URL(GOOGLE_AUTH);
    url.searchParams.set('client_id', env('GOOGLE_CLIENT_ID'));
    url.searchParams.set('redirect_uri', redirectUriFor('google', baseUrl));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  const url = new URL(APPLE_AUTH);
  url.searchParams.set('client_id', env('APPLE_CLIENT_ID'));
  url.searchParams.set('redirect_uri', redirectUriFor('apple', baseUrl));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'name email');
  url.searchParams.set('response_mode', 'form_post');
  url.searchParams.set('state', state);
  return url.toString();
}

/* ---------- small helpers ---------- */

function decodeSegment(segment) {
  return JSON.parse(Buffer.from(String(segment), 'base64url').toString('utf8'));
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* keep the empty object */
  }
  if (!res.ok || json.error) {
    console.warn(`[clipper] ${url} said:`, json.error || text.slice(0, 300));
    throw signInError('Sign-in failed. Please try again.');
  }
  return json;
}

const keyCache = new Map();

async function keysFrom(url) {
  const cached = keyCache.get(url);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.keys;
  const res = await fetch(url);
  if (!res.ok) throw signInError('Sign-in failed: could not check the sign-in key.');
  const json = await res.json().catch(() => ({}));
  const keys = Array.isArray(json.keys) ? json.keys : [];
  keyCache.set(url, { at: Date.now(), keys });
  return keys;
}

async function keyFor(url, kid) {
  let key = (await keysFrom(url)).find((candidate) => candidate.kid === kid);
  if (!key) {
    keyCache.delete(url);
    key = (await keysFrom(url)).find((candidate) => candidate.kid === kid);
  }
  if (!key) throw signInError('Sign-in failed: unknown sign-in key.');
  return key;
}

/** Check the signed ID token and return its claims. */
async function verifyIdToken(token, { issuers, audience, keysUrl, nonce }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw signInError('Sign-in failed: bad token.');
  const [rawHeader, rawPayload, rawSignature] = parts;

  let header;
  let claims;
  try {
    header = decodeSegment(rawHeader);
    claims = decodeSegment(rawPayload);
  } catch {
    throw signInError('Sign-in failed: bad token.');
  }
  if (header.alg !== 'RS256') throw signInError('Sign-in failed: bad token.');

  const key = await keyFor(keysUrl, header.kid);
  let valid = false;
  try {
    valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${rawHeader}.${rawPayload}`),
      crypto.createPublicKey({ key, format: 'jwk' }),
      Buffer.from(rawSignature, 'base64url'),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw signInError('Sign-in failed: bad signature.');

  if (!issuers.includes(claims.iss)) throw signInError('Sign-in failed: wrong issuer.');
  if (String(claims.aud) !== audience) throw signInError('Sign-in failed: wrong audience.');
  if (!claims.exp || Number(claims.exp) * 1000 < Date.now()) throw signInError('Sign-in failed: expired token.');
  if (nonce && claims.nonce !== nonce) throw signInError('Sign-in failed: bad nonce.');

  return claims;
}

function appleClientSecret() {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', kid: env('APPLE_KEY_ID'), typ: 'JWT' };
  const payload = {
    iss: env('APPLE_TEAM_ID'),
    iat: now,
    exp: now + 300,
    aud: APPLE_ISSUER,
    sub: env('APPLE_CLIENT_ID'),
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode(header)}.${encode(payload)}`;
  let privateKey = env('APPLE_PRIVATE_KEY').replace(/\\n/g, '\n');
  const signature = crypto
    .sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `${body}.${signature}`;
}

/* ---------- code exchange ---------- */

/**
 * Turn a one-time code into a verified identity.
 * Returns { provider, subject, email, emailVerified, name }.
 */
export async function identityFromCode(provider, code, { baseUrl, nonce }) {
  const info = oauthInfo();
  if (!info[provider]) throw signInError('This sign-in method is not set up on this site yet.');
  if (!code) throw signInError('Sign-in was cancelled.');

  if (provider === 'google') {
    const token = await postForm(GOOGLE_TOKEN, {
      code,
      client_id: env('GOOGLE_CLIENT_ID'),
      client_secret: env('GOOGLE_CLIENT_SECRET'),
      redirect_uri: redirectUriFor('google', baseUrl),
      grant_type: 'authorization_code',
    });
    const claims = await verifyIdToken(token.id_token, {
      issuers: GOOGLE_ISSUERS,
      audience: env('GOOGLE_CLIENT_ID'),
      keysUrl: GOOGLE_KEYS,
      nonce,
    });
    return {
      provider,
      subject: String(claims.sub || ''),
      email: String(claims.email || '').trim().toLowerCase(),
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      name: String(claims.name || '').trim(),
    };
  }

  const token = await postForm(APPLE_TOKEN, {
    code,
    client_id: env('APPLE_CLIENT_ID'),
    client_secret: appleClientSecret(),
    redirect_uri: redirectUriFor('apple', baseUrl),
    grant_type: 'authorization_code',
  });
  const claims = await verifyIdToken(token.id_token, {
    issuers: [APPLE_ISSUER],
    audience: env('APPLE_CLIENT_ID'),
    keysUrl: APPLE_KEYS,
  });
  return {
    provider,
    subject: String(claims.sub || ''),
    email: String(claims.email || '').trim().toLowerCase(),
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    name: '',
  };
}

/** Apple sends the name once, as JSON in the "user" form field. */
export function nameFromAppleUser(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    const name = parsed?.name || {};
    return [name.firstName, name.lastName].filter(Boolean).join(' ').trim();
  } catch {
    return '';
  }
}
