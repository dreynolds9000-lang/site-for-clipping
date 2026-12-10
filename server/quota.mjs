import fs from 'node:fs';
import path from 'node:path';

import { PLANS, getPlan } from './plans.mjs';

const VISITOR_RE = /^[a-f0-9-]{36}$/;

function monthKey(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function nextReset(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
}

/**
 * Per-visitor plan + monthly usage, persisted next to the clip jobs.
 * A visitor is either an anonymous cookie id or a signed-in account id; the
 * quota store is keyed by that id either way. Plans are granted server-side
 * only; the HTTP route refuses paid plans unless explicitly allowed for local
 * testing.
 */
export function createQuotaStore({ dataDir }) {
  const file = path.join(dataDir, 'accounts.json');
  let accounts = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') accounts = parsed;
  } catch {
    accounts = {};
  }

  function save() {
    try {
      fs.writeFileSync(file, JSON.stringify(accounts));
    } catch (err) {
      console.warn('[clipper] could not save usage:', err.message);
    }
  }

  function ensure(id) {
    if (!VISITOR_RE.test(String(id))) return { plan: 'free', month: monthKey(), videos: 0 };
    let account = accounts[id];
    if (!account || typeof account !== 'object') {
      account = { plan: 'free', month: monthKey(), videos: 0 };
    }
    if (account.month !== monthKey()) {
      account.month = monthKey();
      account.videos = 0;
    }
    if (!PLANS.some((plan) => plan.id === account.plan)) account.plan = 'free';
    if (account.pinned && !PLANS.some((plan) => plan.id === account.pinned)) delete account.pinned;
    account.videos = Math.max(0, Number(account.videos) || 0);
    accounts[id] = account;
    return account;
  }

  function view(id) {
    const account = ensure(id);
    const plan = getPlan(account.plan);
    const limit = plan.limits.videosPerMonth;
    return {
      plan: { id: plan.id, name: plan.name, price: plan.price, cadence: plan.cadence, pinned: account.pinned || null },
      usage: {
        month: account.month,
        videosUsed: account.videos,
        videosLimit: limit,
        videosLeft: limit === null ? null : Math.max(0, limit - account.videos),
        resetsAt: nextReset(),
      },
      limits: plan.limits,
    };
  }

  /** Take one video from this month's allowance. False when it is used up. */
  function reserve(id) {
    const account = ensure(id);
    const limit = getPlan(account.plan).limits.videosPerMonth;
    if (limit !== null && account.videos >= limit) return false;
    account.videos += 1;
    save();
    return true;
  }

  /** Give an allowance back when a video never got processed. */
  function refund(id) {
    const account = ensure(id);
    account.videos = Math.max(0, account.videos - 1);
    save();
  }

  function setPlan(id, planId) {
    if (!PLANS.some((plan) => plan.id === planId)) return null;
    const account = ensure(id);
    // A pinned plan (the owner's Studio) can never be taken away by a
    // cancellation, a browser switch or a webhook.
    if (account.pinned) return view(id);
    account.plan = planId;
    save();
    return view(id);
  }

  /** Pin an account to a plan permanently (owner accounts). */
  function pinPlan(id, planId) {
    if (!PLANS.some((plan) => plan.id === planId)) return null;
    const account = ensure(id);
    account.plan = planId;
    account.pinned = planId;
    save();
    return view(id);
  }

  /**
   * Move an anonymous visitor's plan and this month's usage onto a new account,
   * so signing up neither resets what they used nor loses a paid plan.
   */
  function adopt(fromId, toId) {
    if (fromId === toId) return view(toId);
    if (!VISITOR_RE.test(String(fromId)) || !VISITOR_RE.test(String(toId))) return view(toId);
    const from = accounts[fromId];
    if (!from) return view(toId);
    const to = ensure(toId);
    const fromPlan = getPlan(from.plan);
    if (to.plan === 'free' && fromPlan.price > 0) to.plan = fromPlan.id;
    to.month = monthKey();
    to.videos = Math.max(to.videos, from.month === monthKey() ? Number(from.videos) || 0 : 0);
    // The account now owns the plan and the usage. Drop the anonymous copy so
    // an old browser cookie cannot use it again after a sign-out.
    delete accounts[fromId];
    save();
    return view(toId);
  }

  function account(id) {
    return ensure(id);
  }

  return { view, reserve, refund, setPlan, pinPlan, adopt, account };
}
