/**
 * Single source of truth for plan limits and marketing copy.
 * The UI renders whatever this exports, and the server enforces the same
 * `limits` object, so pricing never drifts from what the app actually does.
 *
 * A `null` limit means unlimited.
 */
export const PLANS = [
  {
    id: 'free',
    name: 'Free',
    price: 0,
    tagline: 'Try the clipper on a couple of videos.',
    cadence: 'forever',
    cta: 'Start free',
    featured: false,
    limits: {
      videosPerMonth: 3,
      maxDurationSec: 10 * 60,
      clipsPerVideo: 2,
      maxVideoHeight: 720,
      verticalHeight: 1280,
      vertical: false,
      captions: false,
      watermark: true,
      retentionHours: 24,
    },
    features: [
      { label: '3 videos per month' },
      { label: 'Videos up to 10 minutes' },
      { label: '2 clips per video' },
      { label: 'Audio-analysis highlights only' },
      { label: '720p exports' },
      { label: 'Vertical 9:16 exports', included: false },
      { label: 'Watermark-free exports', included: false },
      { label: 'Clips kept longer than 24 hours', included: false },
    ],
  },
  {
    id: 'starter',
    name: 'Starter',
    price: 30,
    tagline: 'For creators posting a few times a week.',
    cadence: 'per month',
    annualPrice: 300,
    cta: 'Choose Starter',
    featured: false,
    limits: {
      videosPerMonth: 20,
      maxDurationSec: 45 * 60,
      clipsPerVideo: 5,
      maxVideoHeight: 1080,
      verticalHeight: 1920,
      vertical: true,
      captions: true,
      watermark: false,
      retentionHours: 7 * 24,
    },
    features: [
      { label: '20 videos per month' },
      { label: 'Videos up to 45 minutes' },
      { label: '5 clips per video' },
      { label: 'AI transcript-based moment picking' },
      { label: '1080p vertical 9:16 + original' },
      { label: 'Auto-burned captions' },
      { label: '2 GB uploads' },
      { label: 'Clips kept for 7 days' },
      { label: 'Watermark removed' },
      { label: 'Brand kit on exports', included: false },
    ],
  },
  {
    id: 'pro',
    name: 'Pro',
    price: 75,
    tagline: 'Almost everything, for people who clip daily.',
    cadence: 'per month',
    annualPrice: 750,
    cta: 'Choose Pro',
    featured: true,
    limits: {
      videosPerMonth: 100,
      maxDurationSec: 2 * 60 * 60,
      clipsPerVideo: 10,
      maxVideoHeight: 1080,
      verticalHeight: 1920,
      vertical: true,
      captions: true,
      watermark: false,
      retentionHours: 30 * 24,
    },
    features: [
      { label: '100 videos per month' },
      { label: 'Videos up to 2 hours' },
      { label: '10 clips per video' },
      { label: 'Caption styles: bold, karaoke, minimal' },
      { label: 'Silence and filler-word trimming' },
      { label: '12 transcription languages' },
      { label: 'Brand kit: logo + colours' },
      { label: 'Priority render queue' },
      { label: '5 GB uploads, 3 at a time' },
      { label: 'Clips kept for 30 days' },
      { label: 'API access', included: false },
      { label: 'Team seats and 4K exports', included: false },
    ],
  },
  {
    id: 'studio',
    name: 'Studio',
    price: 100,
    tagline: 'Every feature, every format, no caps.',
    cadence: 'per month',
    annualPrice: 1000,
    cta: 'Choose Studio',
    featured: false,
    limits: {
      videosPerMonth: null,
      maxDurationSec: null,
      clipsPerVideo: 20,
      maxVideoHeight: 2160,
      verticalHeight: 3840,
      vertical: true,
      captions: true,
      watermark: false,
      retentionHours: 365 * 24,
    },
    features: [
      { label: 'Unlimited videos and minutes' },
      { label: 'Up to 20 clips per video' },
      { label: '4K vertical exports' },
      { label: 'Every caption style + custom fonts' },
      { label: '100+ transcription languages' },
      { label: 'Brand templates and presets' },
      { label: 'REST API + webhooks' },
      { label: '3 team seats' },
      { label: '10 GB uploads, unlimited batches' },
      { label: 'Clips kept for 1 year' },
      { label: 'Fastest GPU queue' },
      { label: 'Email support' },
    ],
  },
];

export function getPlan(id) {
  return PLANS.find((plan) => plan.id === id) || PLANS[0];
}

/**
 * Payable amount for one billing period. Free plans cost nothing, and annual
 * pricing is stored explicitly so the yearly total can never drift from what
 * the payment provider charges.
 */
export function planPrice(plan, interval = 'month') {
  if (!plan || plan.price <= 0) return 0;
  if (interval === 'year') return plan.annualPrice ?? plan.price * 12;
  return plan.price;
}
