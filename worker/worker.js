/**
 * ============================================================
 * Rivulet — sync Worker (Cloudflare Workers + KV)
 * ============================================================
 * Backs token and Google accounts. Guest accounts never touch this.
 *
 * Endpoints (the contract auth.js / app.js expect):
 *   GET  /                       → 200 health check
 *   GET  /auth/config            → { googleClientId }   (no secret leaves here)
 *   POST /auth/google            → verify GIS ID token → { ok, kvKey, profile }
 *   POST /auth/verify            → re-verify an ID token → { ok, profile }
 *   POST /auth/migrate           → token → Google (one-way) → { ok, kvKey, profile }
 *   GET  /storage/:key/profile   → read blob (or 410 / X-Token-Migrated)
 *   PUT  /storage/:key/profile   → write blob
 *   GET  /notify/:key            → ntfy settings (signed like storage)
 *   PUT  /notify/:key            → save ntfy settings
 *   POST /notify/:key/test       → send a test push with the posted settings
 *
 * ntfy notifications (optional): add a Cron Trigger running every 5 minutes to this
 * Worker. Each run, per account in its own timezone:
 *   • due-soon — once a day at the chosen time, one push listing every opted-in
 *     charge that has entered the reminder window (settings.reminderLeads in
 *     the profile blob), each charge announced once.
 *   • monthly summary — on the last day of the month at the summary time, one
 *     push for next month's bills; tapping it opens ?summary=YYYY-MM.
 *
 * Auth per request:
 *   Token account  → X-Timestamp + X-Signature (HMAC over the token).
 *                    Derivation MUST match auth.js _deriveHmacKey:
 *                    HKDF(SHA-256, salt='rivulet-hmac-v1', info='request-signing').
 *   Google account → Authorization: Bearer <Google ID token>, verified
 *                    against Google's public keys with aud = GOOGLE_CLIENT_ID.
 *
 * KV layout (binding: RIVULET_KV):
 *   profile:<key>     → the app-data blob. <key> is a token, or "google:<sub>".
 *   forward:<token>   → newToken     (legacy token → secure token upgrade)
 *   tombstone:<token> → newKey       (token → Google migration; old token retired)
 *   notify:<key>      → ntfy settings + send bookkeeping (kept out of the
 *                       profile blob so cron writes never race app syncs)
 *   nindex:<key>      → '1' while notifications are on (what cron iterates)
 *
 * Env:
 *   GOOGLE_CLIENT_ID  (var)    — public OAuth client ID. '' disables Google auth.
 *   GOOGLE_CLIENT_SECRET       — NOT required: ID-token verification needs only
 *                                Google's public JWKS + the client ID as audience.
 *                                Add it later only if you introduce a code-exchange flow.
 * ============================================================ */

const HMAC_SALT   = 'rivulet-hmac-v1';
const HMAC_INFO   = 'request-signing';
const REPLAY_MS   = 5 * 60 * 1000;          // accepted clock skew for signed requests
const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISS  = ['accounts.google.com', 'https://accounts.google.com'];

// ─── HTTP helpers ─────────────────────────────────────────────────
// ─── Origin allowlist ─────────────────────────────────────────────
// ALLOWED_ORIGINS is a comma-separated list of origins permitted to use this
// worker (e.g. "https://you.github.io,http://localhost:3000"). It's more than
// CORS: unlisted browser origins are rejected outright before any handler runs,
// so the worker won't act as a backend for sites you didn't authorize.
//
// Fails CLOSED: if ALLOWED_ORIGINS is unset or empty, every data/auth route is
// blocked until you configure it — a missing config is loud, not silently open.
// The health check (GET /) stays open so you can confirm the worker is alive.
//
// Caveat: the Origin header is browser-set, so this stops other *websites* and
// casual cross-site abuse, not a direct scripted client (curl) that sets its own
// headers. Real data protection is still the HMAC / Google-token auth on each
// storage and migrate request; this is a defense-in-depth layer on top.
function parseAllowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

// Resolve the reflected origin for a request, or a verdict for the gate.
//   { allowed: true,  origin }  → permitted; reflect `origin` (may be null for
//                                 non-browser requests with no Origin header)
//   { allowed: false }          → a browser origin that isn't on the list
function resolveOrigin(request, env) {
  const origin = request.headers.get('Origin');
  const list = parseAllowedOrigins(env);
  // No Origin header → not a cross-site browser call. Let it reach the auth
  // layer (which still requires a valid token/signature); nothing to reflect.
  if (!origin) return { allowed: true, origin: null };
  if (list.includes(origin)) return { allowed: true, origin };
  return { allowed: false };
}

// Build CORS headers reflecting a specific allowed origin. When `origin` is a
// concrete allowed value we echo it (and Vary: Origin so caches stay correct);
// when null (non-browser request) we omit the ACAO header entirely.
function cors(origin = null, extra = {}) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Timestamp, X-Signature',
    'Access-Control-Expose-Headers': 'X-Token-Migrated',  // so the browser can read it
    'Vary': 'Origin',
    ...extra,
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}
// Request-scoped reflected origin. Set once at the top of fetch() AFTER the
// origin gate has rejected any disallowed browser origin, so this only ever
// holds one of your own configured origins (or null for non-browser requests).
// Reset per request; handlers read it via cors() without threading a parameter.
let _reqOrigin = null;

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', ...cors(_reqOrigin, extra) },
  });
}
function gone()         { return new Response('Gone', { status: 410, headers: cors(_reqOrigin) }); }
function unauthorized() { return json({ ok: false, error: 'unauthorized' }, 401); }

// A disallowed origin never reaches a handler — rejected at the gate. This
// response deliberately carries no Access-Control-Allow-Origin, so the browser
// blocks the caller from reading it.
function forbiddenOrigin() {
  return new Response(JSON.stringify({ ok: false, error: 'origin not allowed' }), {
    status: 403,
    headers: { 'Content-Type': 'application/json', 'Vary': 'Origin' },
  });
}

// ─── Encoding helpers ─────────────────────────────────────────────
const enc = new TextEncoder();

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64urlToString(s) { return new TextDecoder().decode(b64urlToBytes(s)); }

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ─── HMAC verification (token accounts) ───────────────────────────
// Mirrors auth.js: derive an HMAC key from the token via HKDF, then verify
// the signature over `METHOD:token:timestamp:sha256hex(body)`.
async function deriveHmacKey(token) {
  const keyMat = await crypto.subtle.importKey(
    'raw', enc.encode(token), { name: 'HKDF' }, false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(HMAC_SALT), info: enc.encode(HMAC_INFO) },
    keyMat,
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['verify']
  );
}

async function verifyHmac(method, token, timestamp, signature, body) {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > REPLAY_MS) return false;
  const bodyHash = await sha256Hex(body || '');
  const message  = `${method.toUpperCase()}:${token}:${timestamp}:${bodyHash}`;
  try {
    const key = await deriveHmacKey(token);
    return await crypto.subtle.verify('HMAC', key, b64urlToBytes(signature), enc.encode(message));
  } catch { return false; }
}

// ─── Google ID token verification (RS256 via JWKS) ────────────────
let _certs = { keys: null, exp: 0 };  // module-scope cache, lives for the isolate's life

async function googleKey(kid) {
  if (!_certs.keys || Date.now() > _certs.exp) {
    const res  = await fetch(GOOGLE_CERTS);
    const data = await res.json();
    const m    = (res.headers.get('cache-control') || '').match(/max-age=(\d+)/);
    _certs = { keys: data.keys || [], exp: Date.now() + (m ? Number(m[1]) * 1000 : 3600 * 1000) };
  }
  return _certs.keys.find(k => k.kid === kid) || null;
}

// Returns the verified payload, or null if anything fails.
async function verifyGoogleIdToken(idToken, clientId) {
  if (!idToken || !clientId) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header  = JSON.parse(b64urlToString(parts[0]));
    payload = JSON.parse(b64urlToString(parts[1]));
  } catch { return null; }

  const now = Math.floor(Date.now() / 1000);
  if (!GOOGLE_ISS.includes(payload.iss)) return null;
  if (payload.aud !== clientId)          return null;
  if (!payload.exp || payload.exp < now) return null;

  const jwk = await googleKey(header.kid);
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
    );
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key,
      b64urlToBytes(parts[2]),
      enc.encode(`${parts[0]}.${parts[1]}`)
    );
    return ok ? payload : null;
  } catch { return null; }
}

function profileOf(p) {
  return { sub: p.sub, email: p.email || '', name: p.name || '', picture: p.picture || '' };
}

// ─── Per-request storage auth ─────────────────────────────────────
// google:<sub> keys need a matching Bearer ID token; everything else is a
// token account authenticated by HMAC.
async function authStorage(env, method, key, request, body) {
  if (key.startsWith('google:')) {
    const m = (request.headers.get('Authorization') || '').match(/^Bearer (.+)$/);
    if (!m) return false;
    const payload = await verifyGoogleIdToken(m[1], env.GOOGLE_CLIENT_ID);
    return !!payload && key === `google:${payload.sub}`;
  }
  return verifyHmac(method, key,
    request.headers.get('X-Timestamp'),
    request.headers.get('X-Signature'),
    body);
}

// ─── Storage handlers ─────────────────────────────────────────────
async function storageGet(env, key, request) {
  // token → Google migration: old token is retired
  if (await env.RIVULET_KV.get(`tombstone:${key}`)) return gone();

  // legacy → secure token upgrade: forward to the new token and tell the client
  const fwd = await env.RIVULET_KV.get(`forward:${key}`);
  if (fwd) {
    if (!await authStorage(env, 'GET', key, request, '')) return unauthorized();
    const data = await env.RIVULET_KV.get(`profile:${fwd}`, 'json');
    return json({ value: data ?? null }, 200, { 'X-Token-Migrated': fwd });
  }

  if (!await authStorage(env, 'GET', key, request, '')) return unauthorized();
  const data = await env.RIVULET_KV.get(`profile:${key}`, 'json');
  if (data == null) return json({ error: 'not found' }, 404);
  return json({ value: data }, 200);
}

async function storagePut(env, key, request) {
  if (await env.RIVULET_KV.get(`tombstone:${key}`)) return gone();

  const body = await request.text();
  if (!await authStorage(env, 'PUT', key, request, body)) return unauthorized();

  let data;
  try { data = JSON.parse(body); } catch { return json({ error: 'bad json' }, 400); }

  // Legacy → secure token upgrade carries the old token in `_legacyToken`.
  // Stamp a forward pointer so other devices auto-migrate on their next pull.
  if (data._legacyToken && !key.startsWith('google:')) {
    const legacy = String(data._legacyToken);
    delete data._legacyToken;
    await env.RIVULET_KV.put(`profile:${key}`, JSON.stringify(data));
    await env.RIVULET_KV.put(`forward:${legacy}`, key);
    return json({ ok: true });
  }

  // A device that hasn't pulled since a legacy→secure token upgrade still signs
  // with the old token. storageGet forwards it; PUT must forward too, or the
  // write lands on a key nothing ever reads again and is silently orphaned.
  let target = key;
  if (!key.startsWith('google:')) {
    const fwd = await env.RIVULET_KV.get(`forward:${key}`);
    if (fwd) target = fwd;
  }

  // Timestamp guard — refuse a write that is older than what we already hold.
  // Writes with no usable `lastModified` pass through untouched so imports,
  // migrations and older clients aren't blocked.
  const submittedAt = Number(data.lastModified);
  if (Number.isFinite(submittedAt) && submittedAt > 0) {
    const existing = await env.RIVULET_KV.get(`profile:${target}`, 'json');
    const storedAt = Number(existing && existing.lastModified);
    if (Number.isFinite(storedAt) && storedAt > submittedAt) {
      return json({ ok: false, error: 'stale write', storedAt, submittedAt }, 409);
    }
  }

  await env.RIVULET_KV.put(`profile:${target}`, JSON.stringify(data));
  return json({ ok: true, storedAt: submittedAt || Date.now() });
}

// ─── Auth handlers ────────────────────────────────────────────────
async function authGoogle(env, request) {
  const { idToken } = await request.json().catch(() => ({}));
  const payload = await verifyGoogleIdToken(idToken, env.GOOGLE_CLIENT_ID);
  if (!payload) return json({ ok: false, error: 'invalid token' }, 401);
  return json({ ok: true, kvKey: `google:${payload.sub}`, profile: profileOf(payload) });
}

async function authVerify(env, request) {
  const { idToken } = await request.json().catch(() => ({}));
  const payload = await verifyGoogleIdToken(idToken, env.GOOGLE_CLIENT_ID);
  if (!payload) return json({ ok: false }, 401);
  return json({ ok: true, profile: profileOf(payload) });
}

// token → Google, one-way. Caller proves the old token via HMAC over the body.
async function authMigrate(env, request) {
  const body = await request.text();
  let parsed;
  try { parsed = JSON.parse(body); } catch { return json({ ok: false, error: 'bad json' }, 400); }
  const { idToken, oldToken } = parsed;
  if (!idToken || !oldToken) return json({ ok: false, error: 'missing fields' }, 400);

  const okHmac = await verifyHmac('POST', oldToken,
    request.headers.get('X-Timestamp'), request.headers.get('X-Signature'), body);
  if (!okHmac) return json({ ok: false, error: 'bad signature' }, 401);

  const payload = await verifyGoogleIdToken(idToken, env.GOOGLE_CLIENT_ID);
  if (!payload) return json({ ok: false, error: 'invalid google token' }, 401);

  const newKey = `google:${payload.sub}`;
  // Refuse if that Google account already exists — this is the 409 the client knows.
  if (await env.RIVULET_KV.get(`profile:${newKey}`)) {
    return json({ ok: false, error: 'account already exists' }, 409);
  }

  const profile = profileOf(payload);
  const data = (await env.RIVULET_KV.get(`profile:${oldToken}`, 'json')) || {};
  data.authMethod   = 'google';
  data.userToken    = newKey;
  data.linkedGoogle = profile;

  await env.RIVULET_KV.put(`profile:${newKey}`, JSON.stringify(data));
  await env.RIVULET_KV.put(`tombstone:${oldToken}`, newKey);  // old token now returns 410
  return json({ ok: true, kvKey: newKey, profile });
}

// ─── ntfy notifications ───────────────────────────────────────────
// Bills are read straight from the profile blob (it's plain JSON), so the app
// never has to report anything — only the ntfy settings live in notify:<key>.
const NOTIFY_GRACE_MIN = 60;    // a late or missed cron run can still send up to an hour after
const NOTIFY_MAX_LINES = 12;    // lines listed in one push before "+N more"
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
// Static FX table — must match FX_USD in app.js (USD per 1 unit).
const FX_USD = { USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73, AUD: 0.66, JPY: 0.0067, INR: 0.012, BRL: 0.18, MXN: 0.055 };
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

// Wall-clock date and minute-of-day in a timezone (Intl handles DST).
function localParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, y: +p.year, m: +p.month, d: +p.day,
           minutes: (+p.hour % 24) * 60 + (+p.minute) };
}
const toMinutes = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// ── Date math on pure calendar dates (UTC midnight, no timezone drift) ──
// Mirrors app.js stepDate/chargeDatesWithin, including the month-end clamp:
// a bill on the 31st lands on Feb 28/29, then back on the 31st.
function pDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str || '');
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
const dStr = d => d.toISOString().slice(0, 10);
const dim  = (y, m0) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();   // days in month (m0 = 0-based)
function addMonthsClamped(d, n, day) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  t.setUTCDate(Math.min(day, dim(t.getUTCFullYear(), t.getUTCMonth())));
  return t;
}
function stepDate(d, freq, day) {
  const x = new Date(d);
  switch (freq) {
    case 'weekly':     x.setUTCDate(x.getUTCDate() + 7);  return x;
    case 'biweekly':   x.setUTCDate(x.getUTCDate() + 14); return x;
    case 'fourweekly': x.setUTCDate(x.getUTCDate() + 28); return x;
    case 'quarterly':  return addMonthsClamped(d, 3, day);
    case 'yearly':     return addMonthsClamped(d, 12, day);
    default:           return addMonthsClamped(d, 1, day);
  }
}
function billingDay(sub) {
  const n = Number(sub.billingDay);
  if (Number.isInteger(n) && n >= 1 && n <= 31) return n;
  const d = pDate(sub.nextChargeDate);
  return d ? d.getUTCDate() : 1;
}
// Charge dates in [start, end). Finite plans stop after remainingPayments.
function chargeDatesWithin(sub, start, end) {
  const out = [];
  let d = pDate(sub.nextChargeDate);
  if (!d) return out;
  const day = billingDay(sub);
  const finite = !!(sub.isFinite && sub.remainingPayments >= 1);
  let left = finite ? sub.remainingPayments : Infinity, guard = 0;
  while (d < end && left > 0 && guard++ < 3000) {
    if (d >= start) out.push(d);
    d = stepDate(d, sub.frequency, day); left--;
  }
  return out;
}

function fmtMoney(n, cur) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur,
      minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 }).format(n);
  } catch { return `${cur} ${Number(n).toFixed(2)}`; }
}
const convert = (amt, from, to) => from === to ? amt : amt * (FX_USD[from] || 1) / (FX_USD[to] || 1);
const shortDate = d => `${MONTHS[d.getUTCMonth()].slice(0, 3)} ${d.getUTCDate()}`;
const pushesOn  = s => s.pushAlert !== false;   // opt-in, default on

// Every active charge in a calendar month, sorted by date.
function monthCharges(profile, y, m0) {
  const start = new Date(Date.UTC(y, m0, 1)), end = new Date(Date.UTC(y, m0 + 1, 1));
  const out = [];
  for (const s of (profile.subscriptions || [])) {
    if (!s || s.status !== 'active') continue;
    for (const d of chargeDatesWithin(s, start, end)) out.push({ s, d });
  }
  return out.sort((a, b) => a.d - b.d || String(a.s.name).localeCompare(String(b.s.name)));
}

// Opted-in charges from today through today + lead days (active bills and
// trials that are about to convert). Each has a stable id for de-duplication.
function dueSoon(profile, todayStr) {
  // Same rule as app.js normalizeLeads: [7, 1] was the old fixed default and
  // means "default" (5) until the app syncs a real choice.
  let leads = (profile.settings && Array.isArray(profile.settings.reminderLeads)) ? profile.settings.reminderLeads : [];
  if (!leads.length || (leads.length === 2 && leads[0] === 7 && leads[1] === 1)) leads = [5];
  const lead  = Math.max(0, Math.min(60, Math.max(...leads.map(Number).filter(Number.isFinite), 0)));
  const today = pDate(todayStr);
  const end   = new Date(today); end.setUTCDate(end.getUTCDate() + lead + 1);
  const out = [];
  for (const s of (profile.subscriptions || [])) {
    if (!s || !pushesOn(s)) continue;
    if (s.status === 'active') {
      for (const d of chargeDatesWithin(s, today, end)) out.push({ s, d, trial: false, id: `${s.id}:${dStr(d)}` });
    } else if (s.status === 'trial') {
      const d = pDate(s.nextChargeDate);
      if (d && d >= today && d < end) out.push({ s, d, trial: true, id: `trial:${s.id}:${dStr(d)}` });
    }
  }
  return out.sort((a, b) => a.d - b.d);
}

function whenText(d, today) {
  const n = Math.round((d - today) / 86400000);
  return n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
}

function buildDueMessage(items, todayStr, details) {
  const today = pDate(todayStr);
  if (!details) {
    return { title: 'Rivulet', message: items.length === 1
      ? 'A bill is coming up soon. Tap to see it.'
      : `${items.length} bills are coming up soon. Tap to see them.` };
  }
  const line = x => `${shortDate(x.d)} · ${x.s.name || 'Untitled'} · ${fmtMoney(Number(x.s.amount) || 0, x.s.currency || 'USD')}`
    + (x.trial ? ' (trial ends)' : '') + ` — ${whenText(x.d, today)}`;
  const shown = items.slice(0, NOTIFY_MAX_LINES).map(line);
  if (items.length > NOTIFY_MAX_LINES) shown.push(`+${items.length - NOTIFY_MAX_LINES} more`);
  const title = items.length === 1
    ? `${items[0].s.name || 'A bill'} ${items[0].trial ? 'trial ends' : 'is due'} ${whenText(items[0].d, today)}`
    : `${items.length} bills coming up`;
  return { title, message: shown.join('\n') };
}

function buildSummaryMessage(profile, y, m0, details) {
  const charges = monthCharges(profile, y, m0);
  const month = MONTHS[m0];
  if (!charges.length) return { title: `${month} summary`, message: `No bills scheduled for ${month}.` };
  if (!details) return { title: `${month} summary`, message: `Your ${month} bill summary is ready. Tap to view it.` };
  const disp = (profile.settings && profile.settings.currency) || 'USD';
  const total = charges.reduce((t, c) => t + convert(Number(c.s.amount) || 0, c.s.currency || disp, disp), 0);
  const lines = charges.slice(0, NOTIFY_MAX_LINES).map(c =>
    `${shortDate(c.d)} · ${c.s.name || 'Untitled'} · ${fmtMoney(Number(c.s.amount) || 0, c.s.currency || disp)}`);
  if (charges.length > NOTIFY_MAX_LINES) lines.push(`+${charges.length - NOTIFY_MAX_LINES} more`);
  return {
    title: `${month}: ${charges.length} bill${charges.length === 1 ? '' : 's'} · ${fmtMoney(Math.round(total * 100) / 100, disp)}`,
    message: lines.join('\n'),
  };
}

// Validate settings from the app. Bookkeeping the cron owns (sent, dueRanOn,
// summarySent, lastError) is carried over from `prev`, never taken from input.
function cleanNotify(r, prev) {
  if (!r || typeof r !== 'object') return { error: 'Invalid settings' };
  const tz = typeof r.tz === 'string' ? r.tz : '';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return { error: 'Unknown timezone' }; }
  if (!tz) return { error: 'Unknown timezone' };
  let server;
  try {
    const u = new URL(String(r.server || 'https://ntfy.sh'));
    if (u.protocol !== 'https:') return { error: 'ntfy server must use https://' };
    server = u.origin + u.pathname.replace(/\/+$/, '');
  } catch { return { error: 'Invalid ntfy server URL' }; }
  const topic = String(r.topic || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) return { error: 'Topic: 1–64 letters, numbers, - or _' };
  const token = String(r.token || '');
  if (token.length > 200 || /[^\x21-\x7e]/.test(token)) return { error: 'Invalid access token' };
  const dueTime     = HHMM.test(r.dueTime || '') ? r.dueTime : null;
  const summaryTime = HHMM.test(r.summaryTime || '') ? r.summaryTime : null;
  if (!dueTime || !summaryTime) return { error: 'Times must be HH:MM' };
  let appUrl = '';
  try {
    if (r.appUrl) {
      const u = new URL(String(r.appUrl));
      if (u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1') appUrl = (u.origin + u.pathname).slice(0, 300);
    }
  } catch {}
  return { value: {
    enabled: !!r.enabled, server, topic, token, tz, dueTime, summaryTime, appUrl,
    dueEnabled: r.dueEnabled !== false, summaryEnabled: r.summaryEnabled !== false, details: r.details !== false,
    sent: (prev && prev.sent && typeof prev.sent === 'object') ? prev.sent : {},
    dueRanOn: (prev && prev.dueRanOn) || '', summarySent: (prev && prev.summarySent) || '',
    lastError: (prev && prev.lastError) || '',
  } };
}

// Settings as returned to the app (bookkeeping stripped, token kept so the
// form can show it — the caller is the account owner).
function publicNotify(n) {
  const { sent, dueRanOn, summarySent, ...rest } = n;
  return rest;
}

const withQuery = (base, q) => base ? `${base}?${q}` : '';

async function sendNtfy(n, { title, message, click = '', tags = ['droplet'], priority = 3 }) {
  const headers = { 'Content-Type': 'application/json' };
  if (n.token) headers.Authorization = `Bearer ${n.token}`;
  const body = { topic: n.topic, title, message, tags, priority };
  if (click) body.click = click;
  try {
    const res = await fetch(n.server + '/', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (res.ok) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: await describeFailure(res) };
  } catch (e) {
    return { ok: false, status: 0, error: `couldn’t connect: ${String(e && e.message || e).slice(0, 120)}` };
  }
}

// Say who refused a send — ntfy itself, or Cloudflare / a proxy in front of it.
async function describeFailure(res) {
  const text = (await res.text().catch(() => '')).slice(0, 4000);
  try {
    const j = JSON.parse(text);
    if (j && (j.error || j.code)) return `ntfy says ${res.status}: ${j.error || ''}${j.code ? ` (code ${j.code})` : ''}`.trim();
  } catch {}
  const server = res.headers.get('server') || '';
  const title  = text.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
  if (/cloudflare/i.test(server) && /<html/i.test(text)) return `blocked by Cloudflare (HTTP ${res.status}${title ? `: ${title[1].trim()}` : ''})`;
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `HTTP ${res.status}${server ? ` from ${server}` : ''}${plain ? `: ${plain}` : ''}`;
}

// One account's cron work. Returns { changed, sent } — the caller persists.
async function processNotify(n, profile, now) {
  let lp;
  try { lp = localParts(now, n.tz); } catch { return { changed: false, sent: 0 }; }
  let changed = false, sent = 0;
  const stamp = res => `${new Date(now).toISOString()} — ${res.error || `HTTP ${res.status}`}`;

  // 1. Due-soon digest, once a day at dueTime.
  const dueAt = toMinutes(n.dueTime);
  if (n.dueEnabled && n.dueRanOn !== lp.date && lp.minutes >= dueAt && lp.minutes < dueAt + NOTIFY_GRACE_MIN) {
    // Forget charges whose date has passed so the map stays small.
    for (const [id, date] of Object.entries(n.sent)) if (date < lp.date) { delete n.sent[id]; changed = true; }
    const fresh = dueSoon(profile, lp.date).filter(x => !n.sent[x.id]);
    if (!fresh.length) { n.dueRanOn = lp.date; changed = true; }
    else {
      const msg = buildDueMessage(fresh, lp.date, n.details);
      const res = await sendNtfy(n, { ...msg, click: withQuery(n.appUrl, 'open=reminders'), tags: ['bell'], priority: 4 });
      if (res.ok) { for (const x of fresh) n.sent[x.id] = dStr(x.d); n.dueRanOn = lp.date; n.lastError = ''; sent++; }
      else n.lastError = stamp(res);   // dueRanOn untouched → retried next run within the grace window
      changed = true;
    }
  }

  // 2. Monthly summary on the last day of the month at summaryTime.
  const sumAt = toMinutes(n.summaryTime);
  const nextY = lp.m === 12 ? lp.y + 1 : lp.y, nextM0 = lp.m % 12;   // 0-based month after this one
  const nextKey = `${nextY}-${String(nextM0 + 1).padStart(2, '0')}`;
  if (n.summaryEnabled && lp.d === dim(lp.y, lp.m - 1) && n.summarySent !== nextKey
      && lp.minutes >= sumAt && lp.minutes < sumAt + NOTIFY_GRACE_MIN) {
    const msg = buildSummaryMessage(profile, nextY, nextM0, n.details);
    const res = await sendNtfy(n, { ...msg, click: withQuery(n.appUrl, `summary=${nextKey}`), tags: ['calendar'] });
    if (res.ok) { n.summarySent = nextKey; n.lastError = ''; sent++; }
    else n.lastError = stamp(res);
    changed = true;
  }
  return { changed, sent };
}

// Cron entry: walk every account with notifications on.
async function runNotifications(env, now) {
  const kv = env.RIVULET_KV;
  let cursor, sent = 0;
  do {
    const listed = await kv.list({ prefix: 'nindex:', cursor });
    for (const k of listed.keys) {
      const key = k.name.slice('nindex:'.length);
      try {
        const n = await kv.get(`notify:${key}`, 'json');
        if (!n || !n.enabled) { await kv.delete(k.name); continue; }
        const profile = await kv.get(`profile:${key}`, 'json');
        if (!profile) continue;
        const r = await processNotify(n, profile, now);
        if (r.changed) await kv.put(`notify:${key}`, JSON.stringify(n));
        sent += r.sent;
      } catch (e) { console.error('[notify]', key, e); }
    }
    cursor = listed.list_complete ? undefined : listed.cursor;
  } while (cursor);
  return sent;
}

// GET/PUT /notify/:key and POST /notify/:key/test — signed exactly like storage.
async function handleNotify(env, request, key, action) {
  if (await env.RIVULET_KV.get(`tombstone:${key}`)) return gone();
  const method = request.method.toUpperCase();
  const body = method === 'GET' ? '' : await request.text();
  if (body.length > 8192) return json({ ok: false, error: 'too large' }, 413);
  if (!await authStorage(env, method, key, request, body)) return unauthorized();
  const prev = await env.RIVULET_KV.get(`notify:${key}`, 'json');

  if (!action && method === 'GET') {
    return prev ? json({ value: publicNotify(prev) }) : json({ error: 'not found' }, 404);
  }

  let input;
  try { input = JSON.parse(body); } catch { return json({ ok: false, error: 'bad json' }, 400); }
  const clean = cleanNotify(input, action === 'test' ? null : prev);
  if (clean.error) return json({ ok: false, error: clean.error }, 400);
  const n = clean.value;

  if (action === 'test' && method === 'POST') {
    // Throttle tests so the endpoint can't be used to spam a topic.
    const rlKey = `rl:ntest:${key}`;
    const count = Number(await env.RIVULET_KV.get(rlKey)) || 0;
    if (count >= 20) return json({ ok: false, error: 'Test limit reached (20 an hour). Try again later.' }, 429);
    await env.RIVULET_KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });
    const res = await sendNtfy(n, { title: 'Rivulet', message: 'Test notification — ntfy is working.',
      click: withQuery(n.appUrl, 'open=reminders'), tags: ['white_check_mark'] });
    return json({ ok: res.ok, status: res.status, error: res.ok ? undefined : (res.error || `HTTP ${res.status}`) });
  }

  if (!action && method === 'PUT') {
    await env.RIVULET_KV.put(`notify:${key}`, JSON.stringify(n));
    if (n.enabled) await env.RIVULET_KV.put(`nindex:${key}`, '1');
    else await env.RIVULET_KV.delete(`nindex:${key}`);
    return json({ ok: true, value: publicNotify(n) });
  }
  return json({ error: 'not found' }, 404);
}

// ─── Router ───────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    const url  = new URL(request.url);
    const path = url.pathname;

    // Health check is always open: no data, no auth, reachable in a browser to
    // confirm the worker is alive even before ALLOWED_ORIGINS is configured.
    if (path === '/' && request.method === 'GET') {
      const origin = request.headers.get('Origin');
      const ok = !origin || parseAllowedOrigins(env).includes(origin);
      return new Response('Rivulet sync worker — ok', { status: 200, headers: cors(ok ? origin : null) });
    }

    // Origin gate for everything else. Resolve once, up front; a disallowed
    // browser origin is rejected here before any handler (or preflight) runs.
    const verdict = resolveOrigin(request, env);
    if (!verdict.allowed) return forbiddenOrigin();
    _reqOrigin = verdict.origin;   // request-scoped; only ever an allowed origin

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(_reqOrigin) });
    }

    try {
      if (path === '/auth/config' && request.method === 'GET') {
        return json({ googleClientId: env.GOOGLE_CLIENT_ID || '' });
      }
      if (path === '/auth/google'  && request.method === 'POST') return authGoogle(env, request);
      if (path === '/auth/verify'  && request.method === 'POST') return authVerify(env, request);
      if (path === '/auth/migrate' && request.method === 'POST') return authMigrate(env, request);

      const m = path.match(/^\/storage\/([^/]+)\/profile$/);
      if (m) {
        const key = decodeURIComponent(m[1]);
        if (request.method === 'GET') return storageGet(env, key, request);
        if (request.method === 'PUT') return storagePut(env, key, request);
      }

      const nm = path.match(/^\/notify\/([^/]+)(?:\/(test))?$/);
      if (nm) return handleNotify(env, request, decodeURIComponent(nm[1]), nm[2] || '');

      return json({ error: 'not found' }, 404);
    } catch (err) {
      return json({ error: 'server error', detail: String(err && err.message || err) }, 500);
    }
  },

  // Cron Trigger (every 5 minutes) — ntfy due-soon digests and monthly summaries.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNotifications(env, event.scheduledTime || Date.now()));
  },
};

export { processNotify, cleanNotify, dueSoon, monthCharges, chargeDatesWithin, localParts };   // for tests
