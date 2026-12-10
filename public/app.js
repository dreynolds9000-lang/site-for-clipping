const $ = (id) => document.getElementById(id);

const el = {
  modeBadge: $('modeBadge'),
  modeNote: $('modeNote'),
  dropzone: $('dropzone'),
  fileInput: $('fileInput'),
  dzSub: $('dzSub'),
  linkRow: $('linkRow'),
  linkInput: $('linkInput'),
  linkBtn: $('linkBtn'),
  hero: $('hero'),
  progressPanel: $('progressPanel'),
  progressFile: $('progressFile'),
  progressTitle: $('progressTitle'),
  progressPct: $('progressPct'),
  progressMsg: $('progressMsg'),
  barFill: $('barFill'),
  results: $('results'),
  resultsTitle: $('resultsTitle'),
  resultsMeta: $('resultsMeta'),
  clipGrid: $('clipGrid'),
  warnings: $('warnings'),
  topPick: $('topPick'),
  topPickTitle: $('topPickTitle'),
  topPickWhy: $('topPickWhy'),
  topPickScore: $('topPickScore'),
  errorCard: $('errorCard'),
  errorText: $('errorText'),
  errorRetry: $('errorRetry'),
  newVideoBtn: $('newVideoBtn'),
  footerMeta: $('footerMeta'),
  template: $('clipTemplate'),
  quotaBar: $('quotaBar'),
  quotaPlan: $('quotaPlan'),
  quotaCount: $('quotaCount'),
  quotaFill: $('quotaFill'),
  quotaLimits: $('quotaLimits'),
  planPill: $('planPill'),
  planPillText: $('planPillText'),
  contactForm: $('contactForm'),
  contactStatus: $('contactStatus'),
  supportEmail: $('supportEmail'),
  supportLink: $('supportLink'),
  billingEmail: $('billingEmail'),
  billingLink: $('billingLink'),
  payForm: $('payForm'),
  payBtn: $('payBtn'),
  payStatus: $('payStatus'),
  authLink: $('authLink'),
};

const state = { config: null, account: null, user: null, plans: [], jobId: null, pollTimer: null, busy: false };

function retentionLabel(hours) {
  if (hours === null || hours === undefined) return 'forever';
  if (hours >= 48 && hours % 24 === 0) return `${hours / 24} days`;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

function renderAccount(account) {
  state.account = account;
  const { plan, usage, limits } = account;

  if (el.planPill && el.planPillText) {
    el.planPill.hidden = false;
    el.planPillText.textContent =
      usage.videosLimit === null
        ? `${plan.name} · unlimited videos`
        : `${plan.name} · ${usage.videosLeft} of ${usage.videosLimit} videos left`;
  }

  if (!el.quotaBar) return;
  el.quotaBar.hidden = false;
  el.quotaPlan.textContent = `${plan.name} plan`;

  if (usage.videosLimit === null) {
    el.quotaCount.textContent = 'Unlimited videos this month';
    el.quotaFill.style.width = '100%';
    el.quotaFill.classList.add('unlimited');
  } else {
    el.quotaCount.textContent = `${usage.videosLeft} of ${usage.videosLimit} videos left this month`;
    const pct = usage.videosLimit ? (usage.videosUsed / usage.videosLimit) * 100 : 0;
    el.quotaFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    el.quotaFill.classList.remove('unlimited');
  }

  const bits = [
    `${limits.clipsPerVideo} clips per video`,
    limits.maxDurationSec ? `up to ${Math.round(limits.maxDurationSec / 60)} min` : 'no length cap',
    `${limits.maxVideoHeight}p max`,
    limits.vertical ? 'vertical 9:16' : 'no vertical exports',
    limits.watermark ? 'watermarked' : 'no watermark',
    `clips kept ${retentionLabel(limits.retentionHours)}`,
  ];
  el.quotaLimits.innerHTML = `${bits.map(escapeHtml).join(' · ')} · <a href="/pricing">compare plans</a>`;
}

function renderUser(user) {
  state.user = user;
  if (!el.authLink) return;
  el.authLink.textContent = user ? user.name || user.email : 'Sign in';
  el.authLink.title = user ? `Signed in as ${user.email}` : 'Sign in to keep your plan on your account';
}

async function loadAccount() {
  try {
    const res = await fetch('/api/account');
    const { account, user } = await res.json();
    renderUser(user || null);
    if (account) renderAccount(account);
  } catch {
    /* quota banner stays hidden */
  }
}

function money(value) {
  return value === 0 ? '$0' : `$${value}`;
}

const TIER_ICONS = { free: '🎬', starter: '🌱', pro: '🚀', studio: '👑' };

async function loadPlans() {
  const grid = $('tierGrid');
  if (!grid) return;
  try {
    const res = await fetch('/api/plans');
    const { plans } = await res.json();
    state.plans = plans;
    const current = state.account?.plan?.id || 'free';
    grid.innerHTML = plans
      .map((plan) => {
        const features = plan.features
          .map(
            (feature) =>
              `<li${feature.included === false ? ' class="off"' : ''}>${escapeHtml(feature.label)}</li>`,
          )
          .join('');
        const isCurrent = plan.id === current;
        const cta = isCurrent
          ? '<button class="cta current" type="button" disabled>Current plan</button>'
          : `<a class="cta" href="/payment?plan=${encodeURIComponent(plan.id)}">${escapeHtml(plan.cta)} →</a>`;
        return `
          <article class="tier${plan.featured ? ' featured' : ''}${isCurrent ? ' current' : ''}" data-plan="${escapeHtml(plan.id)}">
            ${plan.featured ? '<span class="tier-badge">Most popular</span>' : ''}
            <div>
              <h3 class="tier-name">${escapeHtml(plan.name)}</h3>
              <div class="tier-price"><strong>${money(plan.price)}</strong><span>${escapeHtml(plan.cadence)}</span></div>
            </div>
            <p class="tier-tagline">${escapeHtml(plan.tagline)}</p>
            ${cta}
            <ul class="tier-features">${features}</ul>
          </article>`;
      })
      .join('');
  } catch {
    grid.innerHTML = '<p class="muted">Plans could not be loaded.</p>';
  }
}


function fmt(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function statusLabel(job) {
  switch (job.status) {
    case 'queued':
      return 'Queued';
    case 'downloading':
      return 'Downloading from YouTube';
    case 'probing':
      return 'Reading video';
    case 'extracting':
      return 'Extracting audio';
    case 'transcribing':
      return 'Transcribing speech';
    case 'analyzing':
      return 'Finding highlights';
    case 'done':
      return 'Clips ready';
    case 'error':
      return 'Failed';
    default:
      return 'Working';
  }
}

function showProgress({ file, title, pct, message }) {
  el.hero.hidden = true;
  el.errorCard.hidden = true;
  el.results.hidden = true;
  el.progressPanel.hidden = false;
  if (file !== undefined) el.progressFile.textContent = file;
  if (title !== undefined) el.progressTitle.textContent = title;
  el.progressPct.textContent = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
  el.barFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (message !== undefined) el.progressMsg.textContent = message;
}

function showError(message) {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  el.progressPanel.hidden = true;
  el.results.hidden = true;
  el.hero.hidden = true;
  el.errorCard.hidden = false;
  el.errorText.textContent = message;
  el.newVideoBtn.hidden = false;
  state.busy = false;
}

function resetView() {
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.jobId = null;
  state.busy = false;
  el.fileInput.value = '';
  el.progressPanel.hidden = true;
  el.results.hidden = true;
  el.errorCard.hidden = true;
  el.warnings.hidden = true;
  el.hero.hidden = false;
  el.newVideoBtn.hidden = true;
  el.clipGrid.innerHTML = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderContact(contact = {}) {
  const support = contact.inbox || '';
  const billing = contact.billing || support;

  if (el.supportEmail) el.supportEmail.textContent = support || 'Send us a message';
  if (el.supportLink) {
    el.supportLink.hidden = !support;
    if (support) el.supportLink.href = `mailto:${support}`;
  }
  if (el.billingEmail) el.billingEmail.textContent = billing || 'Ask us with the form';
  if (el.billingLink) {
    el.billingLink.hidden = !billing;
    if (billing) el.billingLink.href = `mailto:${billing}`;
  }
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    const config = await res.json();
    state.config = config;
    renderContact(config.contact);
    if (!el.dropzone) return;
    el.dzSub.textContent = `MP4, MOV, MKV, WebM, AVI · up to ${config.maxUploadMb} MB`;
    if (el.linkRow) el.linkRow.hidden = !config.youtube;
    if (config.enabled) {
      el.modeBadge.textContent = 'AI mode';
      el.modeBadge.classList.add('on');
      el.modeBadge.title = `Whisper transcription + ${config.model}`;
    } else {
      el.modeBadge.textContent = 'Audio analysis';
      el.modeBadge.classList.remove('on');
      el.modeBadge.title = 'No AI key configured — clips are picked from speech density';
      el.modeNote.hidden = false;
      el.modeNote.innerHTML =
        'Running without an AI key, so clips are chosen from speech and pacing. Set <code>OPENAI_API_KEY</code> in <code>.env</code> (or as a project secret) and restart to unlock transcript-based clipping.';
    }
    el.footerMeta.textContent = `Rendering with ${config.ffmpeg || 'ffmpeg'}`;
  } catch {
    if (el.modeBadge) el.modeBadge.textContent = 'Offline';
  }
}

function upload(file) {
  if (state.busy) return;
  state.busy = true;
  state.jobId = null;
  el.clipGrid.innerHTML = '';
  el.warnings.hidden = true;
  el.newVideoBtn.hidden = false;

  const maxBytes = (state.config?.maxUploadMb || 1024) * 1024 * 1024;
  if (file.size > maxBytes) {
    showError(`That file is ${(file.size / (1024 * 1024)).toFixed(0)} MB. The limit is ${state.config?.maxUploadMb || 1024} MB.`);
    return;
  }
  if (!file.size) {
    showError('That file looks empty. Try another video.');
    return;
  }

  showProgress({ file: file.name, title: 'Uploading', pct: 0, message: 'Sending the video to Clipex AI…' });

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/jobs?name=${encodeURIComponent(file.name)}`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name).slice(0, 200));

  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const pct = (event.loaded / event.total) * 100;
    el.progressPct.textContent = `${Math.round(pct)}%`;
    el.barFill.style.width = `${pct}%`;
    el.progressMsg.textContent = `Uploading ${(event.loaded / (1024 * 1024)).toFixed(0)} of ${(event.total / (1024 * 1024)).toFixed(0)} MB…`;
  };

  xhr.onerror = () => showError('The upload failed. Check the server is running and try again.');

  xhr.onload = () => {
    let payload = {};
    try {
      payload = JSON.parse(xhr.responseText || '{}');
    } catch {
      payload = {};
    }
    if (xhr.status >= 200 && xhr.status < 300 && payload.job) {
      state.jobId = payload.job.id;
      loadAccount();
      showProgress({ title: 'Processing', pct: 3, message: 'Reading video…' });
      poll();
    } else {
      loadAccount();
      showError(payload.error || `Upload failed (HTTP ${xhr.status}).`);
    }
  };

  xhr.send(file);
}

// Clip a YouTube link: the server fetches the video, then the normal job runs.
async function clipLink(url) {
  if (state.busy) return;
  state.busy = true;
  state.jobId = null;
  el.clipGrid.innerHTML = '';
  el.warnings.hidden = true;
  el.newVideoBtn.hidden = false;
  showProgress({ file: url, title: 'Downloading', pct: 1, message: 'Fetching the video from YouTube…' });

  try {
    const res = await fetch('/api/jobs/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload.job) throw new Error(payload.error || `That link did not work (HTTP ${res.status}).`);
    state.jobId = payload.job.id;
    loadAccount();
    showProgress({ title: 'Downloading', pct: 2, message: 'Fetching the video from YouTube…' });
    poll();
  } catch (err) {
    showError(err.message);
  }
}

function poll() {
  clearInterval(state.pollTimer);
  const tick = async () => {
    if (!state.jobId) return;
    try {
      const res = await fetch(`/api/jobs/${state.jobId}`);
      if (!res.ok) throw new Error('This job is no longer available.');
      const { job } = await res.json();
      if (job.status === 'error') {
        showError(job.error || 'Processing failed.');
        return;
      }
      if (job.status === 'done') {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        state.busy = false;
        renderResults(job);
        return;
      }
      showProgress({
        title: statusLabel(job),
        pct: Math.max(3, job.progress || 0),
        message: job.message || 'Working…',
      });
    } catch (err) {
      showError(err.message);
    }
  };
  tick();
  state.pollTimer = setInterval(tick, 1500);
}

function renderResults(job) {
  el.progressPanel.hidden = true;
  el.hero.hidden = true;
  el.errorCard.hidden = true;
  el.results.hidden = false;
  el.newVideoBtn.hidden = false;
  el.clipGrid.innerHTML = '';

  const mode = job.mode === 'ai' ? 'AI-picked' : 'Audio-detected';
  el.resultsTitle.textContent = `${job.clips.length} clip${job.clips.length === 1 ? '' : 's'} from ${job.filename}`;
  const kept = job.retentionHours ? ` · clips kept ${retentionLabel(job.retentionHours)}` : '';
  el.resultsMeta.textContent = `${mode} · ${fmt(job.duration)} source${job.width ? ` · ${job.width}×${job.height}` : ''}${kept}`;

  if (job.warnings?.length) {
    el.warnings.hidden = false;
    el.warnings.innerHTML = job.warnings.map((w) => `<p>${escapeHtml(w)}</p>`).join('');
  } else {
    el.warnings.hidden = true;
  }

  const bests = job.clips.filter((clip) => clip.best);
  const best = bests[0];
  if (el.topPick) {
    el.topPick.hidden = !best;
    if (best) {
      el.topPickTitle.textContent =
        bests.length > 1 ? `${bests.length} clips tie for the best at ${best.score}/100` : best.title;
      const detail =
        bests.length > 1
          ? 'They scored the same — pick the one whose topic fits your feed.'
          : best.reason || best.hook;
      el.topPickWhy.textContent = [best.verdict, detail].filter(Boolean).join(' · ');
      el.topPickScore.textContent = `${best.score}/100`;
      el.topPickScore.title = `${best.verdict || 'Score'} — hook ${best.scores?.hook ?? best.score}, pacing ${best.scores?.pacing ?? best.score}, substance ${best.scores?.substance ?? best.score}`;
    }
  }

  job.clips.forEach((clip, index) => {
    const node = el.template.content.firstElementChild.cloneNode(true);
    const video = node.querySelector('.preview');
    const score = node.querySelector('[data-role="score"]');
    const status = node.querySelector('[data-role="status"]');

    score.textContent = `${clip.score}`;
    score.title = `${clip.verdict || ''} — ${clip.score}/100`.trim();
    score.classList.add(clip.score >= 75 ? 'high' : clip.score >= 55 ? 'mid' : 'low');
    if (clip.best) {
      node.classList.add('best');
      const tag = node.querySelector('[data-role="best"]');
      if (tag) tag.hidden = false;
    }
    node.querySelector('[data-role="title"]').textContent = clip.title;
    const hook = node.querySelector('[data-role="hook"]');
    if (clip.hook) hook.textContent = clip.hook;
    else hook.remove();
    node.querySelector('[data-role="meta"]').textContent =
      `${fmt(clip.start)} – ${fmt(clip.end)} · ${Math.round(clip.duration)}s${clip.hasCaptions ? ' · captions' : ''}${clip.verdict ? ` · ${clip.verdict}` : ''}`;

    const scoresEl = node.querySelector('[data-role="scores"]');
    if (scoresEl && clip.scores) {
      const parts = [
        ['Hook', clip.scores.hook, 'How quickly the opening grabs attention.'],
        ['Pacing', clip.scores.pacing, 'How tight the cut is: little dead air and a fitting length.'],
        ['Substance', clip.scores.substance, 'Whether the clip delivers one clear idea.'],
      ];
      scoresEl.innerHTML = parts
        .map(
          ([label, value, hint]) =>
            `<span class="score-chip" title="${hint}">${label} <b>${Math.round(value)}</b></span>`,
        )
        .join('');
    }

    // Preview just this range, without rendering an export first.
    video.src = `/api/jobs/${job.id}/source#t=${clip.start},${clip.end}`;
    video.addEventListener('loadedmetadata', () => {
      try {
        video.currentTime = clip.start;
      } catch {
        /* ignore */
      }
    });
    video.addEventListener('timeupdate', () => {
      if (video.currentTime >= clip.end - 0.05) {
        video.pause();
        video.currentTime = clip.start;
      }
    });
    video.addEventListener('play', () => {
      if (video.currentTime < clip.start - 0.3 || video.currentTime > clip.end) video.currentTime = clip.start;
    });

    const baseName = job.filename.replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '-').slice(0, 40) || 'clip';

    if (state.account && state.account.limits.vertical === false) {
      const verticalBtn = node.querySelector('[data-role="download-vertical"]');
      verticalBtn.disabled = true;
      verticalBtn.textContent = 'Vertical (upgrade)';
      verticalBtn.title = 'Vertical 9:16 exports start on the Starter plan.';
    }

    node.querySelector('[data-role="download-original"]').addEventListener('click', (event) => {
      download(
        event.currentTarget,
        `/api/jobs/${job.id}/clips/${clip.id}/download?format=original`,
        `${baseName}-${index + 1}.mp4`,
        status,
      );
    });
    node.querySelector('[data-role="download-vertical"]').addEventListener('click', (event) => {
      download(
        event.currentTarget,
        `/api/jobs/${job.id}/clips/${clip.id}/download?format=vertical`,
        `${baseName}-${index + 1}-vertical.mp4`,
        status,
      );
    });

    el.clipGrid.appendChild(node);
  });
}

async function download(button, url, filename, statusEl) {
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Rendering…';
  statusEl.textContent = 'Cutting the clip on the server…';
  try {
    const res = await fetch(url);
    if (!res.ok) {
      let message = 'Export failed.';
      try {
        const body = await res.json();
        message = body.error || message;
      } catch {
        /* non-JSON error */
      }
      throw new Error(message);
    }
    const blob = await res.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
    statusEl.textContent = 'Saved to your downloads.';
  } catch (err) {
    statusEl.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// Drag & drop (home page only)
if (el.dropzone) {
  ['dragenter', 'dragover'].forEach((type) => {
    el.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      el.dropzone.classList.add('dragging');
    });
  });
  ['dragleave', 'drop'].forEach((type) => {
    el.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      if (type === 'dragleave' && event.relatedTarget && el.dropzone.contains(event.relatedTarget)) return;
      el.dropzone.classList.remove('dragging');
    });
  });
  el.dropzone.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) upload(file);
  });
  el.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      el.fileInput.click();
    }
  });
  el.fileInput.addEventListener('change', () => {
    const file = el.fileInput.files?.[0];
    if (file) upload(file);
  });

  if (el.linkBtn && el.linkInput) {
    const send = () => {
      const url = el.linkInput.value.trim();
      if (!url) {
        el.linkInput.focus();
        return;
      }
      if (!/youtu\.?be/i.test(url)) {
        showError('Paste a YouTube link. Other links are not supported yet.');
        return;
      }
      clipLink(url);
    };
    el.linkBtn.addEventListener('click', send);
    el.linkInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        send();
      }
    });
  }
}

if (el.errorRetry) el.errorRetry.addEventListener('click', resetView);
if (el.newVideoBtn) el.newVideoBtn.addEventListener('click', resetView);

// Contact page
async function submitContact(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const button = form.querySelector('button[type="submit"]');
  const data = Object.fromEntries(new FormData(form));
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Sending…';
  if (el.contactStatus) el.contactStatus.hidden = true;
  try {
    const res = await fetch('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || 'Your message could not be sent.');
    form.reset();
    if (el.contactStatus) {
      el.contactStatus.hidden = false;
      el.contactStatus.className = 'form-status ok';
      el.contactStatus.textContent = `Thanks, ${String(data.name).trim().split(/\s+/)[0]} — your message is on its way to our inbox. We’ll reply at ${data.email}.`;
    }
  } catch (err) {
    if (el.contactStatus) {
      el.contactStatus.hidden = false;
      el.contactStatus.className = 'form-status err';
      el.contactStatus.textContent = err.message;
    }
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

if (el.contactForm) el.contactForm.addEventListener('submit', submitContact);

// Payment page
function planSummary(plan) {
  const limits = plan.limits;
  const bits = [
    limits.videosPerMonth === null ? 'Unlimited videos' : `${limits.videosPerMonth} videos/month`,
    limits.maxDurationSec ? `up to ${Math.round(limits.maxDurationSec / 60)} min videos` : 'no length cap',
    `${limits.clipsPerVideo} clips per video`,
    `${limits.maxVideoHeight}p`,
  ];
  return bits.join(' · ');
}

async function initPayment() {
  const root = $('checkoutPlans');
  if (!root) return;

  // Buying a subscription needs an account, so the plan stays with the person.
  let currentUser = null;
  try {
    const accountRes = await fetch('/api/account');
    const accountPayload = await accountRes.json().catch(() => ({}));
    currentUser = accountPayload?.user || null;
  } catch {
    currentUser = null;
  }
  if (!currentUser) {
    root.innerHTML =
      '<p class="muted">Please <a href="/login?next=/payment">sign in or create an account</a> before buying a subscription.</p>';
    if (el.payBtn) el.payBtn.disabled = true;
    return;
  }
  const payEmail = $('payEmail');
  if (payEmail && !payEmail.value) payEmail.value = currentUser.email || '';

  let payable = [];
  let checkout = { mode: 'demo' };
  try {
    const [plansRes, configRes] = await Promise.all([fetch('/api/plans'), fetch('/api/config')]);
    const { plans } = await plansRes.json();
    const config = await configRes.json().catch(() => ({}));
    checkout = config?.checkout || { mode: 'demo' };
    payable = plans.filter((plan) => plan.price > 0);
  } catch {
    root.innerHTML = '<p class="muted">Plans could not be loaded.</p>';
    return;
  }
  if (!payable.length) {
    root.innerHTML = '<p class="muted">No paid plans are available right now.</p>';
    return;
  }

  const params = new URLSearchParams(location.search);
  const wanted = params.get('plan');
  let selected = payable.some((plan) => plan.id === wanted)
    ? wanted
    : payable.find((plan) => plan.featured)?.id || payable[0].id;

  const interval = () =>
    document.querySelector('#payInterval input:checked')?.value === 'year' ? 'year' : 'month';
  const periodLabel = () => (interval() === 'year' ? 'yr' : 'mo');
  const amountFor = (plan) =>
    plan.price <= 0 ? 0 : interval() === 'year' ? plan.annualPrice ?? plan.price * 12 : plan.price;

  function renderPlans() {
    root.innerHTML = payable
      .map(
        (plan) => `
        <label class="pay-plan">
          <input type="radio" name="plan" value="${plan.id}"${plan.id === selected ? ' checked' : ''} />
          <span class="pay-plan-body">
            <span class="pay-plan-top"><strong>${escapeHtml(plan.name)}</strong><span class="pay-plan-price">$${amountFor(plan)}<span>/${periodLabel()}</span></span></span>
            <span class="pay-plan-tag">${escapeHtml(plan.tagline)}</span>
            <span class="pay-plan-limits">${escapeHtml(planSummary(plan))}</span>
          </span>
        </label>`,
      )
      .join('');
  }

  const apply = () => {
    const checked = root.querySelector('input[name="plan"]:checked')?.value;
    const plan = payable.find((entry) => entry.id === checked) || payable[0];
    selected = plan.id;
    const amount = amountFor(plan);
    $('sumPlan').textContent = `${plan.name} plan`;
    $('sumPrice').textContent = `$${amount}/${periodLabel()}`;
    $('sumTagline').textContent = plan.tagline;
    $('sumCadence').textContent = interval() === 'year' ? 'Yearly total' : 'Monthly total';
    $('sumTotal').textContent = `$${amount}`;
    if ($('sumDue')) $('sumDue').textContent = checkout.mode === 'stripe' ? `$${amount}.00` : '$0.00';
  };

  renderPlans();
  root.addEventListener('change', apply);
  document.querySelectorAll('#payInterval input').forEach((input) => {
    input.addEventListener('change', () => {
      renderPlans();
      apply();
    });
  });
  apply();

  // Messaging depends on whether a real payment provider is connected.
  if ($('payBanner')) {
    $('payBanner').hidden = false;
    $('payBanner').innerHTML =
      checkout.mode === 'stripe'
        ? '<strong>Secure checkout.</strong> Payment is handled by Stripe, so card details never touch this site. Your plan activates automatically once the payment is confirmed.'
        : '<strong>Demo checkout.</strong> Card payments aren’t connected yet, so no card is collected and no charge is made. Submitting saves your plan request and sends it to our team.';
  }
  if (checkout.mode !== 'stripe') {
    if (el.payBtn) el.payBtn.textContent = 'Request checkout';
    if ($('payFineprint'))
      $('payFineprint').textContent =
        'No card is charged. We’ll email a payment link, and your plan stays the same until it is paid.';
    if ($('payMethodNote')) $('payMethodNote').textContent = 'Not connected';
  }

  const result = params.get('checkout');
  if (result === 'success' && el.payStatus) {
    el.payStatus.hidden = false;
    el.payStatus.className = 'form-status ok';
    el.payStatus.textContent = 'Payment received. Activating your plan — this page updates in a few seconds.';
    setTimeout(loadAccount, 1500);
    setTimeout(loadAccount, 5000);
  } else if (result === 'cancel' && el.payStatus) {
    el.payStatus.hidden = false;
    el.payStatus.className = 'form-status err';
    el.payStatus.textContent = 'Checkout was cancelled. Nothing was charged.';
  }
}

if (el.payForm) {
  el.payForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;

    const data = Object.fromEntries(new FormData(form));
    const label = el.payBtn.textContent;
    el.payBtn.disabled = true;
    el.payBtn.textContent = 'Starting checkout…';
    if (el.payStatus) el.payStatus.hidden = true;

    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: data.plan, email: data.email, interval: data.interval }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || 'That request could not be saved.');

      if (payload.url) {
        if (el.payStatus) {
          el.payStatus.hidden = false;
          el.payStatus.className = 'form-status ok';
          el.payStatus.textContent = 'Redirecting to the secure checkout…';
        }
        window.location.assign(payload.url);
        return;
      }

      const order = payload.order;
      if (el.payStatus) {
        el.payStatus.hidden = false;
        el.payStatus.className = 'form-status ok';
        el.payStatus.innerHTML =
          `Request <strong>#${escapeHtml(order.id)}</strong> saved for the ${escapeHtml(order.planName)} plan. ` +
          'No card was charged and your plan is unchanged. ' +
          (payload.delivered ? 'It has been emailed to our team' : 'Our team will see it in the queue') +
          `, and we’ll send a payment link to <strong>${escapeHtml(order.email)}</strong>.`;
      }
      el.payBtn.textContent = 'Request received';
      form.querySelectorAll('.pay-plan input').forEach((input) => {
        input.disabled = true;
      });
      form.querySelector('#payEmail')?.setAttribute('readonly', 'readonly');
    } catch (err) {
      if (el.payStatus) {
        el.payStatus.hidden = false;
        el.payStatus.className = 'form-status err';
        el.payStatus.textContent = err.message;
      }
      el.payBtn.disabled = false;
      el.payBtn.textContent = label;
    }
  });
}

// Account page: sign in, create account, or show the signed-in state.
function initAuthPage() {
  const panel = $('authPanel');
  if (!panel) return;

  const signedIn = $('signedInPanel');
  const status = $('authStatus');
  const forms = { login: $('loginForm'), signup: $('signupForm') };

  function showStatus(message, kind) {
    if (!status) return;
    status.hidden = false;
    status.className = `form-status ${kind || 'err'}`;
    status.textContent = message;
  }

  function showSignedIn(user, account) {
    if (forms.login) forms.login.hidden = true;
    if (forms.signup) forms.signup.hidden = true;
    if ($('authTabs')) $('authTabs').hidden = true;
    panel.hidden = true;
    signedIn.hidden = false;
    $('signedInName').textContent = user.name || user.email;
    $('signedInEmail').textContent = user.email;
    const planName = account?.plan?.name || 'Free';
    $('signedInPlan').innerHTML = `<span class="chip">${escapeHtml(planName)} plan</span>`;
    $('signedInNote').textContent = user.owner
      ? 'Owner account — Studio is pinned to this login permanently.'
      : account?.usage?.videosLimit === null
        ? 'Unlimited videos this month.'
        : `${account?.usage?.videosLeft ?? 0} of ${account?.usage?.videosLimit ?? 0} videos left this month.`;
    renderUser(user);
  }

  async function refresh() {
    try {
      const res = await fetch('/api/account');
      const payload = await res.json();
      if (payload.user) {
        showSignedIn(payload.user, payload.account);
        return true;
      }
      renderUser(null);
    } catch {
      /* stay on the forms */
    }
    return false;
  }

  // Google and Apple buttons only show when the server holds their keys.
  (async () => {
    try {
      const res = await fetch('/api/auth/providers');
      const info = await res.json();
      if ($('googleBtn')) $('googleBtn').hidden = !info.google;
      if ($('appleBtn')) $('appleBtn').hidden = !info.apple;
      if (info.google || info.apple) {
        $('authSocial').hidden = false;
        $('authDivider').hidden = false;
      }
    } catch {
      /* keep the email form working */
    }
  })();

  // The server sends people back here after a Google or Apple sign-in.
  const params = new URLSearchParams(window.location.search);
  if (params.get('error')) showStatus(params.get('error'));
  if (params.has('error') || params.has('signedin')) {
    params.delete('error');
    params.delete('signedin');
    const rest = params.toString();
    window.history.replaceState({}, '', `/login${rest ? `?${rest}` : ''}`);
  }

  // Tabs switch between signing in and creating an account.
  document.querySelectorAll('.auth-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.auth-tab').forEach((other) => other.classList.toggle('active', other === tab));
      const mode = tab.dataset.mode === 'signup' ? 'signup' : 'login';
      if (forms.login) forms.login.hidden = mode !== 'login';
      if (forms.signup) forms.signup.hidden = mode !== 'signup';
      if (status) status.hidden = true;
    });
  });

  Object.entries(forms).forEach(([mode, form]) => {
    if (!form) return;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const data = Object.fromEntries(new FormData(form));
      const button = form.querySelector('button[type="submit"]');
      const label = button.textContent;
      button.disabled = true;
      button.textContent = mode === 'signup' ? 'Creating account…' : 'Signing in…';
      if (status) status.hidden = true;
      try {
        const res = await fetch(`/api/auth/${mode}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload.error || 'That did not work. Please try again.');
        showSignedIn(payload.user, payload.account);
        renderAccount(payload.account);
      } catch (err) {
        showStatus(err.message);
        button.disabled = false;
        button.textContent = label;
      }
    });
  });

  const signOut = $('signOutBtn');
  if (signOut) {
    signOut.addEventListener('click', async () => {
      signOut.disabled = true;
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch {
        /* clear the UI anyway */
      }
      window.location.href = '/login';
    });
  }

  refresh();
}

// Tool shed: caption remover, watermark remover, subtitle maker.
const TOOL_TITLES = {
  'caption-remover': 'Caption remover',
  'watermark-remover': 'Watermark remover',
  'subtitle-maker': 'Subtitle maker',
};

function initTools() {
  const grid = $('toolsGrid');
  if (!grid) return;

  const panel = $('toolResult');
  const doneBox = $('toolResultDone');
  const resultVideo = $('toolResultVideo');
  const resultBar = $('toolResultBar');
  const resultPct = $('toolResultPct');
  const resultMsg = $('toolResultMsg');
  const videoLink = $('toolDownloadVideo');
  const srtLink = $('toolDownloadSrt');
  const runAnother = $('toolRunAnother');
  let timer = null;
  let current = null;

  function setResult({ file, title, pct, message, kind }) {
    panel.hidden = false;
    doneBox.hidden = true;
    $('toolResultFile').textContent = file;
    $('toolResultTitle').textContent = title;
    const value = Math.max(0, Math.min(100, Math.round(pct)));
    resultPct.textContent = `${value}%`;
    resultBar.style.width = `${value}%`;
    resultMsg.textContent = message;
    resultMsg.className = `tool-status${kind === 'err' ? ' err' : ''}`;
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function resetResult() {
    clearInterval(timer);
    timer = null;
    current = null;
    panel.hidden = true;
    resultVideo.removeAttribute('src');
    resultVideo.load();
    grid.querySelectorAll('form').forEach((form) => {
      form.reset();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = false;
      const drop = form.querySelector('[data-role="drop"]');
      drop.classList.remove('has-file');
      form.querySelector('[data-role="filename"]').textContent = 'Choose a video';
      const run = form.closest('.tool-card')?.querySelector('[data-role="run"]');
      if (run) run.hidden = true;
      updateLabels(form);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function updateLabels(form) {
    const band = form.querySelector('input[name="band"]');
    const size = form.querySelector('input[name="size"]');
    if (band) form.querySelector('[data-role="bandLabel"]').textContent = `${band.value}%`;
    if (size) form.querySelector('[data-role="sizeLabel"]').textContent = `${size.value}%`;
  }

  function poll() {
    clearInterval(timer);
    const tick = async () => {
      if (!current) return;
      try {
        const res = await fetch(`/api/tools/jobs/${current.id}`);
        if (!res.ok) throw new Error('This job is no longer available. It may have expired.');
        const { job } = await res.json();
        if (job.status === 'error') {
          setResult({
            file: job.filename,
            title: 'That didn’t work',
            pct: 100,
            message: job.error || 'Processing failed.',
            kind: 'err',
          });
          clearInterval(timer);
          timer = null;
          enableButtons();
          return;
        }
        if (job.status === 'done') {
          clearInterval(timer);
          timer = null;
          enableButtons();
          showDone(job);
          return;
        }
        setResult({
          file: job.filename,
          title: TOOL_TITLES[job.tool] || 'Working',
          pct: Math.max(4, job.progress || 0),
          message: job.message || 'Working…',
        });
      } catch (err) {
        setResult({ file: 'Error', title: 'That didn’t work', pct: 100, message: err.message, kind: 'err' });
        clearInterval(timer);
        timer = null;
        enableButtons();
      }
    };
    tick();
    timer = setInterval(tick, 1500);
  }

  function showDone(job) {
    setResult({
      file: job.filename,
      title: job.tool === 'subtitle-maker' ? 'Subtitles are ready' : 'The video is ready',
      pct: 100,
      message: job.tool === 'subtitle-maker' ? `${job.cues} caption lines written.` : 'Rendered and ready to download.',
    });
    doneBox.hidden = false;
    resultVideo.src = `/api/tools/jobs/${job.id}/download?inline=1`;
    videoLink.href = `/api/tools/jobs/${job.id}/download`;
    videoLink.setAttribute('download', '');
    if (job.hasSubtitles) {
      srtLink.hidden = false;
      srtLink.href = `/api/tools/jobs/${job.id}/subtitles`;
    } else {
      srtLink.hidden = true;
    }
    const kept = job.retentionHours
      ? ` Kept for ${retentionLabel(job.retentionHours)} on the server, then deleted.`
      : ' Kept on the server until you delete it.';
    $('toolResultNotes').textContent = `${job.width}×${job.height} · ${fmt(job.duration)} long.${kept}`;
  }

  function enableButtons() {
    grid.querySelectorAll('button[type="submit"]').forEach((button) => {
      button.disabled = false;
      button.textContent = button.dataset.label || button.textContent;
    });
  }

  function upload(form) {
    const tool = form.dataset.tool;
    const file = form.querySelector('input[type="file"]')?.files?.[0];
    const run = form.closest('.tool-card')?.querySelector('[data-role="run"]');
    if (!run) return;
    const bar = run.querySelector('[data-role="bar"]');
    const status = run.querySelector('[data-role="status"]');
    const button = form.querySelector('button[type="submit"]');

    const fail = (message) => {
      run.hidden = false;
      bar.style.width = '0%';
      status.className = 'tool-status err';
      status.textContent = message;
      button.disabled = false;
      button.textContent = button.dataset.label || button.textContent;
    };

    if (!file) {
      fail('Pick a video first.');
      return;
    }
    const maxMb = state.config?.maxUploadMb || 1024;
    if (file.size > maxMb * 1024 * 1024) {
      fail(`That file is ${(file.size / (1024 * 1024)).toFixed(0)} MB. The limit is ${maxMb} MB.`);
      return;
    }

    form.querySelectorAll('button[type="submit"]').forEach((entry) => {
      if (!entry.dataset.label) entry.dataset.label = entry.textContent.trim();
      entry.disabled = true;
    });

    run.hidden = false;
    bar.style.width = '0%';
    status.className = 'tool-status';
    status.textContent = 'Uploading…';

    const params = new URLSearchParams({ tool, name: file.name });
    ['mode', 'corner', 'band', 'size', 'script'].forEach((key) => {
      const input = form.elements[key];
      if (input && String(input.value).trim()) params.set(key, String(input.value).trim());
    });

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/tools/jobs?${params.toString()}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name).slice(0, 200));

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      const pct = (event.loaded / event.total) * 100;
      bar.style.width = `${pct}%`;
      status.textContent = `Uploading ${(event.loaded / (1024 * 1024)).toFixed(0)} of ${(event.total / (1024 * 1024)).toFixed(0)} MB…`;
    };

    xhr.onerror = () => fail('The upload failed. Check the server is running and try again.');

    xhr.onload = () => {
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText || '{}');
      } catch {
        payload = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && payload.job) {
        current = payload.job;
        run.hidden = true;
        loadAccount();
        setResult({ file: file.name, title: TOOL_TITLES[tool] || 'Working', pct: 4, message: 'Reading the video…' });
        poll();
      } else {
        enableButtons();
        if (payload.upgrade) {
          fail(`${payload.error} Open Pricing to see bigger plans.`);
        } else {
          fail(payload.error || `Upload failed (HTTP ${xhr.status}).`);
        }
        loadAccount();
      }
    };

    xhr.send(file);
  }

  grid.querySelectorAll('.tool-form').forEach((form) => {
    const input = form.querySelector('input[type="file"]');
    const drop = form.querySelector('[data-role="drop"]');
    const name = form.querySelector('[data-role="filename"]');

    input.addEventListener('change', () => {
      const file = input.files?.[0];
      name.textContent = file ? file.name : 'Choose a video';
      drop.classList.toggle('has-file', Boolean(file));
    });

    form.querySelectorAll('input[type="range"]').forEach((range) => {
      range.addEventListener('input', () => updateLabels(form));
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      upload(form);
    });
  });

  if (runAnother) runAnother.addEventListener('click', resetResult);

  // Subtitle maker: tell the truth about whether auto transcription is on.
  const aiNote = document.querySelector('[data-role="aiNote"]');
  if (aiNote) {
    fetch('/api/config')
      .then((res) => res.json())
      .then((config) => {
        aiNote.textContent = config.enabled
          ? 'Leave the script empty to transcribe the speech. Paste one if you want exact wording.'
          : 'Auto transcription is not connected yet — paste your script above.';
      })
      .catch(() => {});
  }
}

initPayment();
initAuthPage();
initTools();
loadConfig();
loadAccount().then(loadPlans);
