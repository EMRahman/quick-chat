/*
 * rules.js: the plain rules of a room. No Cloudflare APIs, so the tests run
 * in Node.
 */
export const LIFE_MS = 24 * 60 * 60 * 1000;
export const MAX_TOPIC = 60;
export const MAX_NAME = 24;
export const MAX_TEXT = 8000; // room to paste notes, an email or another chat; app.js has it too
export const MAX_QUESTION = 120;
export const MAX_FRAME = 60000; // the longest message, even if JSON escapes much of it
export const MAX_MESSAGES = 1000;
export const MAX_SOCKETS = 60;
export const SUMMARY_GAP_MS = 4000;

/* Close codes the page understands. */
export const CLOSE = { bad: 4400, gone: 4404, ended: 4410, full: 4429 };

// No 0/o, 1/l/i: links get read out across a room.
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const CODE = new RegExp(`^[${ALPHABET}]{8}$`);

/* The code is the only key to a room, so it comes from the secure generator. */
export function newCode() {
  let out = '';
  while (out.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && out.length < 8) out += ALPHABET[b % 31]; // 248 = 8 x 31, so no bias
    }
  }
  return out;
}

export const isCode = (s) => typeof s === 'string' && CODE.test(s);

/* "Coffee orders" → "coffee-orders". Decoration only: the code finds the room. */
export function slug(topic) {
  return topic
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '');
}

export function roomPath(topic, code) {
  const s = slug(topic);
  return '/' + (s ? s + '-' : '') + code;
}

/* One line of text: control and direction-override characters out, spaces tidied. */
export function clean(value, max) {
  if (typeof value !== 'string') return '';
  const flat = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...flat].slice(0, max).join('').trim();
}

/* A message: like clean(), but its line breaks and indents survive. */
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, '')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return [...text].slice(0, max).join('').trim();
}

/* Token bucket: a burst of 12 frames, then 2 a second. */
const BURST = 12;
const PER_SECOND = 2;
export const freshBucket = (now) => ({ n: BURST, at: now });
export function takeToken(bucket, now) {
  const n = Math.min(BURST, bucket.n + ((now - bucket.at) / 1000) * PER_SECOND);
  return n < 1 ? null : { n: n - 1, at: now };
}

/*
 * When to ask the classifier: at the first message, which may be a long paste,
 * at the third, then once every four. Not on every message, which would waste
 * the daily allowance.
 */
export const labelDue = (count, lastAt) => count >= (lastAt === 0 ? 1 : lastAt < 3 ? 3 : lastAt + 4);

/* Count one new room against the day's limit and the network's hourly limit. */
export function claimRoom(ledger, now, network, limits) {
  const day = new Date(now).toISOString().slice(0, 10);
  const hour = Math.floor(now / 3600000);
  const l = {
    day,
    rooms: ledger && ledger.day === day ? ledger.rooms : 0,
    hour,
    networks: ledger && ledger.hour === hour ? { ...ledger.networks } : {}
  };
  if (l.rooms >= limits.daily) return { ok: false, reason: 'day', ledger: l };
  if ((l.networks[network] || 0) >= limits.hourly) return { ok: false, reason: 'network', ledger: l };
  l.rooms++;
  l.networks[network] = (l.networks[network] || 0) + 1;
  return { ok: true, ledger: l };
}

/* Public rooms still to be had today, without claiming one. */
export function roomsLeft(ledger, now, limits) {
  const today = new Date(now).toISOString().slice(0, 10);
  return Math.max(0, limits.daily - (ledger && ledger.day === today ? ledger.rooms : 0));
}

/*
 * Neurons, Cloudflare's unit of AI use. The day's ledger is { day, used, outAt }.
 * outAt is when Cloudflare last said the allowance was gone, which can be before
 * our own count gets there if other apps share the account. That is believed for
 * an hour, not all day, in case it came from just before the midnight reset.
 */
const OUT_MS = 60 * 60 * 1000;

export function spendNeurons(ledger, now, spent, out = false) {
  const day = new Date(now).toISOString().slice(0, 10);
  const l = ledger && ledger.day === day ? ledger : { day, used: 0, outAt: 0 };
  return { day, used: l.used + spent, outAt: out ? now : l.outAt };
}

/* Whole neurons left, so that "0 left" on the page always means no more. */
export const neuronsLeft = (used, limit) => Math.max(0, Math.floor(limit - (used || 0)));

export function neuronsLeftToday(ledger, now, limit) {
  const l = spendNeurons(ledger, now, 0);
  return l.outAt && now - l.outAt < OUT_MS ? 0 : neuronsLeft(l.used, limit);
}

/*
 * The site owner's key skips the room limits. A key under 16 characters could
 * be guessed, so it counts as not set. Compared without leaking, through
 * timing, how much of it matched.
 */
export function ownerKeyMatches(offered, configured) {
  const want = typeof configured === 'string' ? configured.trim() : '';
  if (want.length < 16 || typeof offered !== 'string') return false;
  const got = offered.trim();
  let diff = got.length ^ want.length;
  for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i) || 0) ^ want.charCodeAt(i);
  return diff === 0;
}

export function limitsFrom(env) {
  const num = (v, d) => (/^\d+$/.test(String(v ?? '')) ? Number(v) : d);
  return {
    daily: num(env.DAILY_ROOM_LIMIT, 10),
    hourly: num(env.HOURLY_ROOMS_PER_NETWORK, 5),
    neurons: num(env.DAILY_NEURONS, 10000),
    roomNeurons: num(env.ROOM_NEURONS, 1000)
  };
}
