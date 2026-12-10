/**
 * Email + password accounts and server-side sessions.
 *
 * Storage lives next to the clips in DATA_ROOT:
 *   users.json     { version, users: { [id]: {id,email,name,passwordHash,salt,providers,createdAt} } }
 *   sessions.json  { [tokenHash]: { userId, createdAt, expiresAt } }
 *
 * Passwords use scrypt with a per-user salt; session cookies hold a random
 * token whose SHA-256 is what is stored, so a leaked file cannot be replayed.
 * Google and Apple sign-ins store the provider's stable subject id in
 * `providers`, so the same person always lands in the same account.
 * There are no dependencies here on purpose.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_DAYS = 30;
const KEY_LEN = 64;

const clean = (value) => String(value || '').trim();

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, KEY_LEN).toString('hex');
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Emails allowed to hold the permanent Studio plan, from OWNER_EMAIL / OWNER_EMAILS. */
export function ownerEmails() {
  return String(`${process.env.OWNER_EMAIL || ''},${process.env.OWNER_EMAILS || ''}`)
    .split(',')
    .map((email) => clean(email).toLowerCase())
    .filter((email) => EMAIL_RE.test(email));
}

export function isOwnerEmail(email) {
  return ownerEmails().includes(clean(email).toLowerCase());
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name || '',
    owner: isOwnerEmail(user.email),
    providers: Object.keys(user.providers || {}),
    hasPassword: Boolean(user.passwordHash),
    createdAt: user.createdAt,
  };
}

export function createAccounts({ dataDir }) {
  const usersFile = path.join(dataDir, 'users.json');
  const sessionsFile = path.join(dataDir, 'sessions.json');

  let users = {};
  let sessions = {};

  try {
    const parsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
    if (parsed?.users && typeof parsed.users === 'object') users = parsed.users;
  } catch {
    users = {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
    if (parsed && typeof parsed === 'object') sessions = parsed;
  } catch {
    sessions = {};
  }

  function saveUsers() {
    try {
      fs.writeFileSync(usersFile, JSON.stringify({ version: 1, users }, null, 2));
    } catch (err) {
      console.warn('[clipper] could not save accounts:', err.message);
    }
  }

  function saveSessions() {
    try {
      fs.writeFileSync(sessionsFile, JSON.stringify(sessions));
    } catch (err) {
      console.warn('[clipper] could not save sessions:', err.message);
    }
  }

  function pruneSessions() {
    const now = Date.now();
    let changed = false;
    for (const [key, session] of Object.entries(sessions)) {
      if (!session || session.expiresAt < now) {
        delete sessions[key];
        changed = true;
      }
    }
    if (changed) saveSessions();
  }
  pruneSessions();

  function findByEmail(email) {
    const wanted = clean(email).toLowerCase();
    return Object.values(users).find((user) => user.email === wanted) || null;
  }

  function get(id) {
    return users[id] || null;
  }

  function signup({ email, password, name }) {
    const address = clean(email).toLowerCase();
    const pass = String(password || '');
    if (!EMAIL_RE.test(address)) {
      const err = new Error('Please use a valid email address.');
      err.status = 400;
      throw err;
    }
    if (pass.length < 8) {
      const err = new Error('Use at least 8 characters for your password.');
      err.status = 400;
      throw err;
    }
    if (findByEmail(address)) {
      const err = new Error('An account with that email already exists. Sign in instead.');
      err.status = 409;
      throw err;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: crypto.randomUUID(),
      email: address,
      name: clean(name).slice(0, 60),
      salt,
      passwordHash: hashPassword(pass, salt),
      createdAt: new Date().toISOString(),
    };
    users[user.id] = user;
    saveUsers();
    return user;
  }

  function login({ email, password }) {
    const user = findByEmail(email);
    const pass = String(password || '');
    // Compare against a dummy hash when the account is missing so timing does
    // not reveal which emails exist.
    if (!user) {
      hashPassword(pass || 'x', 'f'.repeat(32));
      const err = new Error('Email or password is incorrect.');
      err.status = 401;
      throw err;
    }
    if (!user.passwordHash) {
      const err = new Error('This account signs in with Google or Apple. Use that button instead.');
      err.status = 401;
      throw err;
    }
    const expected = Buffer.from(user.passwordHash, 'hex');
    const actual = Buffer.from(hashPassword(pass, user.salt), 'hex');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      const err = new Error('Email or password is incorrect.');
      err.status = 401;
      throw err;
    }
    return user;
  }

  /**
   * Find or make the account for a verified Google/Apple identity.
   * An existing email account is linked to the provider, so a visitor who used
   * a password before keeps the same plan and history.
   */
  function upsertOAuthUser({ provider, subject, email, emailVerified, name }) {
    const brand = provider === 'apple' ? 'Apple' : 'Google';
    const sub = clean(subject);
    if (!sub) {
      const err = new Error(`That ${brand} account did not send a user id. Please try again.`);
      err.status = 400;
      throw err;
    }

    const linked = Object.values(users).find((user) => user.providers?.[provider] === sub);
    if (linked) {
      if (!linked.name && clean(name)) {
        linked.name = clean(name).slice(0, 60);
        saveUsers();
      }
      return { user: linked, created: false };
    }

    const address = clean(email).toLowerCase();
    if (!EMAIL_RE.test(address)) {
      const err = new Error(
        `That ${brand} account did not share an email address. Try again and allow access to your email.`,
      );
      err.status = 400;
      throw err;
    }

    const existing = findByEmail(address);
    if (existing) {
      // Only attach a provider to a password account when the provider says
      // the address is verified. Otherwise anyone could claim the account.
      if (!emailVerified && existing.passwordHash) {
        const err = new Error(`Sign in with your password first, then link ${brand} from your account page.`);
        err.status = 409;
        throw err;
      }
      existing.providers = { ...(existing.providers || {}), [provider]: sub };
      if (!existing.name && clean(name)) existing.name = clean(name).slice(0, 60);
      saveUsers();
      return { user: existing, created: false };
    }

    const user = {
      id: crypto.randomUUID(),
      email: address,
      name: clean(name).slice(0, 60),
      providers: { [provider]: sub },
      createdAt: new Date().toISOString(),
    };
    users[user.id] = user;
    saveUsers();
    return { user, created: true };
  }

  function startSession(userId, days) {
    pruneSessions();
    const length = Number(days) > 0 ? Number(days) : SESSION_DAYS;
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    sessions[tokenHash(token)] = {
      userId,
      createdAt: now,
      expiresAt: now + length * 24 * 60 * 60 * 1000,
    };
    saveSessions();
    return token;
  }

  function userForToken(token) {
    if (!token) return null;
    const session = sessions[tokenHash(token)];
    if (!session) return null;
    if (session.expiresAt < Date.now()) {
      delete sessions[tokenHash(token)];
      saveSessions();
      return null;
    }
    return get(session.userId);
  }

  function endSession(token) {
    if (!token) return;
    const key = tokenHash(token);
    if (sessions[key]) {
      delete sessions[key];
      saveSessions();
    }
  }

  function count() {
    return Object.keys(users).length;
  }

  return { signup, login, upsertOAuthUser, get, findByEmail, startSession, userForToken, endSession, count };
}
