import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { dataStore, briefStore, initStorage, genProfileId, newEmptyProfile } from './lib/storage.js';
import { reverseGeocode } from './lib/geocode.js';
import { generateBrief, briefingsAvailable } from './lib/anthropic.js';
import { initFxRates, getFxRates, getCurrencies } from './lib/fx-rates.js';

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

// ---------------------------------------------------------------------------
// Auth: web form → 30-day signed cookie
// ---------------------------------------------------------------------------
// No-op when AUTH_PASSWORD_HASH / SESSION_SECRET are unset, so local dev stays
// passwordless. On Cloud Run both are set as env vars. The hash is produced by
// scripts/hash-password.js (scrypt; format scrypt$N=…,r=…,p=…$saltB64$hashB64).
const AUTH_PASSWORD_HASH = process.env.AUTH_PASSWORD_HASH;
const SESSION_SECRET     = process.env.SESSION_SECRET;
const COOKIE_NAME        = 'jhud_sess';
const COOKIE_MAX_AGE     = 30 * 24 * 60 * 60 * 1000;
const authEnabled        = !!(AUTH_PASSWORD_HASH && SESSION_SECRET);

function safeEq(a, b) {
  const A = Buffer.from(a || '');
  const B = Buffer.from(b || '');
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function sign(expiresAt) {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(expiresAt)).digest('hex');
  return `${expiresAt}.${sig}`;
}
function verify(token) {
  const m = /^(\d+)\.([a-f0-9]+)$/.exec(token || '');
  if (!m) return false;
  const exp = +m[1];
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex');
  return safeEq(m[2], expected);
}
function getCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1));
  }
  return null;
}

function parseHash(stored) {
  // scrypt$N=32768,r=8,p=1$saltB64$hashB64
  const m = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(stored || '');
  if (!m) return null;
  return {
    N: +m[1], r: +m[2], p: +m[3],
    salt: Buffer.from(m[4], 'base64'),
    hash: Buffer.from(m[5], 'base64'),
  };
}
function verifyPassword(plain, stored) {
  return new Promise((resolve) => {
    const parsed = parseHash(stored);
    if (!parsed) return resolve(false);
    crypto.scrypt(plain || '', parsed.salt, parsed.hash.length,
      { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: 64 << 20 },
      (err, derived) => {
        if (err) return resolve(false);
        resolve(derived.length === parsed.hash.length && crypto.timingSafeEqual(derived, parsed.hash));
      });
  });
}
function issueSessionCookie(res) {
  const expires = Date.now() + COOKIE_MAX_AGE;
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(sign(expires))}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(COOKIE_MAX_AGE / 1000)}`);
}
// Accept only same-origin relative paths so ?next= can't be turned into an
// open redirect. Rejects protocol-relative (//evil), backslash tricks, and
// anything containing scheme-like sequences.
function safeNextPath(next) {
  if (typeof next !== 'string' || next.length === 0 || next.length > 256) return '/';
  if (next[0] !== '/' || next[1] === '/' || next[1] === '\\') return '/';
  if (/[\s\x00-\x1f]/.test(next)) return '/';
  if (next.includes('://')) return '/';
  return next;
}
function escAttr(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

// Pair-by-code flow: the glasses (no soft keyboard) GET /pair to display a
// short code and poll /api/pair/poll. The user types password + code at
// /login on their phone; that marks the matching record confirmed, and the
// next poll redeems a real jhud_sess cookie. State is in-process: Cloud Run
// runs max-instances=1, and records TTL out in 10 minutes.
const PAIR_COOKIE_NAME   = 'jhud_pair';
const PAIR_TTL_MS        = 10 * 60 * 1000;
const PAIR_MAX_RECORDS   = 1000;
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const PAIR_HTML          = authEnabled ? readFileSync(path.join(PUBLIC_DIR, 'pair.html'), 'utf8') : '';
const pairings           = new Map(); // token -> { code, createdAt, confirmed }

function genPairToken() {
  return crypto.randomBytes(24).toString('base64url');
}
function genPairCode() {
  const live = new Set();
  for (const r of pairings.values()) live.add(r.code);
  for (let attempt = 0; attempt < 8; attempt++) {
    let c = '';
    for (let i = 0; i < 6; i++) c += PAIR_CODE_ALPHABET[crypto.randomInt(PAIR_CODE_ALPHABET.length)];
    if (!live.has(c)) return c;
  }
  throw new Error('genPairCode: could not allocate unique code');
}
function prunePairings() {
  const cutoff = Date.now() - PAIR_TTL_MS;
  for (const [tok, r] of pairings) if (r.createdAt < cutoff) pairings.delete(tok);
}
function findPairingByCode(code) {
  for (const [tok, r] of pairings) if (r.code === code) return { token: tok, record: r };
  return null;
}
function setPairCookie(res, token) {
  res.append('Set-Cookie',
    `${PAIR_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(PAIR_TTL_MS / 1000)}`);
}
function clearPairCookie(res) {
  res.append('Set-Cookie', `${PAIR_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
}
function sanitizePairCode(input) {
  if (typeof input !== 'string') return '';
  const up = input.toUpperCase();
  return /^[A-Z2-9]{0,6}$/.test(up) ? up : '';
}

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));

if (authEnabled) {
  // Public routes mounted BEFORE the gate so login / pair pages render
  // unauthenticated. Favicon/manifest also bypass so the page chrome works.
  app.get('/login', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
  app.post('/login', async (req, res) => {
    const password = (req.body && req.body.password) || '';
    const next = safeNextPath(req.body && req.body.next);
    const code = sanitizePairCode(req.body && req.body.code);
    const ok = await verifyPassword(password, AUTH_PASSWORD_HASH);
    if (!ok) {
      const q = new URLSearchParams({ error: '1', next });
      if (code) q.set('code', code);
      return res.redirect(302, `/login?${q.toString()}`);
    }
    issueSessionCookie(res);
    if (code.length === 6) {
      prunePairings();
      const found = findPairingByCode(code);
      if (found) {
        found.record.confirmed = true;
        return res.redirect(302, '/login?paired=1');
      }
      return res.redirect(302, '/login?expired=1');
    }
    res.redirect(302, next);
  });

  app.get('/pair', (req, res) => {
    // If already authenticated, skip the pair page and go straight through.
    if (verify(getCookie(req.headers.cookie, COOKIE_NAME))) {
      return res.redirect(302, safeNextPath(req.query && req.query.next));
    }
    prunePairings();
    if (pairings.size >= PAIR_MAX_RECORDS) {
      return res.status(503).type('text/plain').send('Pair queue full — try again in a minute.');
    }
    const token = genPairToken();
    const code = genPairCode();
    pairings.set(token, { code, createdAt: Date.now(), confirmed: false });
    setPairCookie(res, token);
    const next = safeNextPath(req.query && req.query.next);
    const loginHref = next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
    const html = PAIR_HTML
      .replaceAll('__CODE__', escAttr(code))
      .replaceAll('__LOGIN_HREF__', escAttr(loginHref));
    res.type('text/html').send(html);
  });
  app.get('/api/pair/poll', (req, res) => {
    prunePairings();
    const token = getCookie(req.headers.cookie, PAIR_COOKIE_NAME);
    const record = token ? pairings.get(token) : null;
    if (!record) return res.status(410).json({ status: 'expired' });
    if (!record.confirmed) return res.status(202).json({ status: 'pending' });
    // Confirmed: delete BEFORE issuing the session cookie so a racing
    // duplicate poll gets a 410 rather than a second cookie.
    pairings.delete(token);
    issueSessionCookie(res);
    clearPairCookie(res);
    res.status(200).json({ status: 'ok' });
  });

  app.get('/favicon.png', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'favicon.png')));
  app.get('/manifest.webmanifest', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'manifest.webmanifest')));

  app.use((req, res, next) => {
    if (verify(getCookie(req.headers.cookie, COOKIE_NAME))) return next();
    // HTML navigation → bounce to the pair page (the glasses is the primary
    // device; desktop users can click through to /login from there).
    // Anything else (API / fetch) → 401 JSON so the client JS can redirect.
    // No WWW-Authenticate header: that's what spawned the native auth dialog
    // that fought the glasses Back gesture.
    if (req.method === 'GET' && (req.headers.accept || '').includes('text/html')) {
      return res.redirect(302, `/pair?next=${encodeURIComponent(req.originalUrl)}`);
    }
    res.status(401).json({ error: 'auth required' });
  });
} else {
  console.log('auth disabled — set AUTH_PASSWORD_HASH and SESSION_SECRET to enable');
}

app.use(express.static(PUBLIC_DIR));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Short, human-skimmable unique id: poi_lq3k8x2a */
function genId(prefix) {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return `${prefix}_${t}${r}`;
}

// Collection → id-prefix table. Used by the boot backfill and /api/import so
// every row in pois/objectives/notes always has an id — the AR renderer (and
// any future code that keys off `item.id`) breaks silently on undefined ids.
const ID_PREFIXES = { pois: 'poi', objectives: 'obj', notes: 'note' };

/**
 * Resolve the currently-active profile slice from a v2 data document.
 * Throws a 500 if the active id is missing or points at nothing — that means
 * the migration didn't run or someone hand-edited the file into an invalid
 * state. CRUD routes shouldn't paper over that with empty arrays.
 */
function getActive(d) {
  const p = d?.profiles?.[d?.activeProfileId];
  if (!p) {
    const err = new Error('no active profile (data.json is missing profiles or activeProfileId)');
    err.status = 500;
    throw err;
  }
  return p;
}

/** Wrap an async route handler so thrown errors become 500s instead of hangs. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Mount GET/POST/PUT/DELETE for a top-level array on the *active profile*.
 *   collection — key inside the profile (e.g. 'pois')
 *   prefix     — id prefix (e.g. 'poi')
 *   defaults   — fields applied to new items if the client omits them
 */
function mountCrud(collection, prefix, defaults = {}) {
  const r = express.Router();

  r.get(
    '/',
    wrap(async (_req, res) => {
      const data = await dataStore.read();
      res.json(getActive(data)[collection]);
    }),
  );

  r.post(
    '/',
    wrap(async (req, res) => {
      // id last so a client-supplied id is overwritten, not honoured.
      const item = { ...defaults, ...req.body, id: genId(prefix) };
      await dataStore.update((d) => {
        getActive(d)[collection].push(item);
      });
      res.status(201).json(item);
    }),
  );

  r.put(
    '/:id',
    wrap(async (req, res) => {
      const updated = await dataStore.update((d) => {
        const arr = getActive(d)[collection];
        const idx = arr.findIndex((x) => x.id === req.params.id);
        if (idx === -1) return null;
        const next = { ...arr[idx], ...req.body, id: req.params.id };
        arr[idx] = next;
        return next;
      });
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(updated);
    }),
  );

  r.delete(
    '/:id',
    wrap(async (req, res) => {
      const removed = await dataStore.update((d) => {
        const arr = getActive(d)[collection];
        const idx = arr.findIndex((x) => x.id === req.params.id);
        if (idx === -1) return false;
        arr.splice(idx, 1);
        return true;
      });
      if (!removed) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    }),
  );

  app.use(`/api/${collection}`, r);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

mountCrud('pois', 'poi', { nameJa: '', notes: '', visited: false, order: 0 });
mountCrud('objectives', 'obj', { completed: false, order: 0 });
mountCrud('notes', 'note', { content: '', pinned: false, order: 0 });

app.get(
  '/api/settings',
  wrap(async (_req, res) => {
    const data = await dataStore.read();
    res.json(getActive(data).settings);
  }),
);

app.put(
  '/api/settings',
  wrap(async (req, res) => {
    const settings = await dataStore.update((d) => {
      const p = getActive(d);
      p.settings = { ...p.settings, ...req.body };
      return p.settings;
    });
    res.json(settings);
  }),
);

// Manual backup for the admin Settings tab.
// Default GET returns the active profile's slice in the legacy shape so existing
// backups round-trip. `?full=1` returns the whole v2 document (all profiles +
// activeProfileId) for full restores.
app.get(
  '/api/export',
  wrap(async (req, res) => {
    const data = await dataStore.read();
    if (req.query.full === '1') return res.json(data);
    const p = getActive(data);
    res.json({ pois: p.pois, objectives: p.objectives, notes: p.notes, settings: p.settings });
  }),
);

// Import accepts both shapes:
//   legacy {pois,objectives,notes,settings} → replaces contents of the active profile
//   full   {schemaVersion:2, profiles, activeProfileId} → replaces the whole document
app.post(
  '/api/import',
  wrap(async (req, res) => {
    const incoming = req.body;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ error: 'body must be an object' });
    }
    const isFull = incoming.schemaVersion === 2 && incoming.profiles && typeof incoming.profiles === 'object';

    if (isFull) {
      const result = await dataStore.update((d) => {
        d.schemaVersion = 2;
        d.profiles = {};
        for (const [pid, p] of Object.entries(incoming.profiles)) {
          if (!p || typeof p !== 'object') continue;
          d.profiles[pid] = {
            id: pid,
            name: typeof p.name === 'string' ? p.name : 'Untitled',
            createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
            pois: backfillIds(p.pois, 'poi'),
            objectives: backfillIds(p.objectives, 'obj'),
            notes: backfillIds(p.notes, 'note'),
            settings: p.settings && typeof p.settings === 'object' ? p.settings : {},
          };
        }
        // Pick a valid active profile: prefer the incoming one, else any.
        d.activeProfileId = d.profiles[incoming.activeProfileId]
          ? incoming.activeProfileId
          : Object.keys(d.profiles)[0];
        return { profiles: Object.keys(d.profiles).length, activeProfileId: d.activeProfileId };
      });
      return res.json({ ok: true, shape: 'full', ...result });
    }

    // Legacy shape → into the active profile.
    const result = await dataStore.update((d) => {
      const p = getActive(d);
      for (const [key, prefix] of Object.entries(ID_PREFIXES)) {
        if (Array.isArray(incoming[key])) p[key] = backfillIds(incoming[key], prefix);
      }
      if (incoming.settings && typeof incoming.settings === 'object') {
        p.settings = { ...p.settings, ...incoming.settings };
      }
      return { pois: p.pois.length, objectives: p.objectives.length, notes: p.notes.length };
    });
    res.json({ ok: true, shape: 'legacy', counts: result });
  }),
);

function backfillIds(arr, prefix) {
  if (!Array.isArray(arr)) return [];
  return arr.map((item) => (item && item.id ? item : { ...item, id: genId(prefix) }));
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------
// Each profile holds its own pois/objectives/notes/settings. The active profile
// is what every CRUD route (and the HUD via /api/active-profile) reads from.

function profileDescriptor(p, activeId) {
  return { id: p.id, name: p.name, createdAt: p.createdAt, isActive: p.id === activeId };
}

app.get(
  '/api/profiles',
  wrap(async (_req, res) => {
    const d = await dataStore.read();
    const list = Object.values(d.profiles || {})
      .map((p) => profileDescriptor(p, d.activeProfileId))
      .sort((a, b) => a.createdAt - b.createdAt);
    res.json(list);
  }),
);

app.post(
  '/api/profiles',
  wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    const copyFromId = req.body?.copyFromId;

    const created = await dataStore.update((d) => {
      let profile;
      if (copyFromId) {
        const src = d.profiles?.[copyFromId];
        if (!src) {
          const err = new Error('copyFromId profile not found');
          err.status = 404;
          throw err;
        }
        profile = {
          id: genProfileId(),
          name,
          createdAt: Date.now(),
          // Regenerate every item id so the duplicated profile can never share
          // an id with the source (in case any code keys by id globally).
          pois:       (src.pois || []).map((x) => ({ ...x, id: genId('poi') })),
          objectives: (src.objectives || []).map((x) => ({ ...x, id: genId('obj') })),
          notes:      (src.notes || []).map((x) => ({ ...x, id: genId('note') })),
          settings:   { ...src.settings },
        };
      } else {
        profile = newEmptyProfile(name);
      }
      d.profiles[profile.id] = profile;
      return profile;
    });
    res.status(201).json(profileDescriptor(created, (await dataStore.read()).activeProfileId));
  }),
);

app.put(
  '/api/profiles/:id',
  wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name required' });
    const updated = await dataStore.update((d) => {
      const p = d.profiles?.[req.params.id];
      if (!p) return null;
      p.name = name;
      return p;
    });
    if (!updated) return res.status(404).json({ error: 'profile not found' });
    const d = await dataStore.read();
    res.json(profileDescriptor(updated, d.activeProfileId));
  }),
);

app.delete(
  '/api/profiles/:id',
  wrap(async (req, res) => {
    const outcome = await dataStore.update((d) => {
      if (!d.profiles?.[req.params.id]) return { status: 404 };
      if (Object.keys(d.profiles).length <= 1) return { status: 409, error: "can't delete the only profile" };
      if (d.activeProfileId === req.params.id) return { status: 409, error: "can't delete the active profile; switch first" };
      delete d.profiles[req.params.id];
      return { status: 204 };
    });
    if (outcome.status === 204) return res.status(204).end();
    res.status(outcome.status).json({ error: outcome.error || 'not found' });
  }),
);

app.get(
  '/api/active-profile',
  wrap(async (_req, res) => {
    const d = await dataStore.read();
    const p = getActive(d);
    res.json({ id: p.id, name: p.name });
  }),
);

app.put(
  '/api/active-profile',
  wrap(async (req, res) => {
    const id = String(req.body?.id || '');
    const result = await dataStore.update((d) => {
      if (!d.profiles?.[id]) return null;
      d.activeProfileId = id;
      return d.profiles[id];
    });
    if (!result) return res.status(404).json({ error: 'profile not found' });
    res.json({ id: result.id, name: result.name });
  }),
);

// ---------------------------------------------------------------------------
// Briefs ("Where Am I?")
// ---------------------------------------------------------------------------

const BRIEF_TTL_MS      = 24 * 60 * 60 * 1000;  // default
const BRIEF_TTL_NEWS_MS = 60 * 60 * 1000;       // news goes stale fast

const VALID_SCALES = new Set(['block', 'neighborhood', 'city']);
const VALID_CATEGORIES = new Set(['general', 'history', 'places', 'dining', 'shopping', 'news']);

app.post(
  '/api/brief',
  wrap(async (req, res) => {
    const { lat, lng, scale: scaleIn, category = 'general', force = false } = req.body || {};
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'lat and lng (numbers) required' });
    }
    if (scaleIn !== undefined && !VALID_SCALES.has(scaleIn)) {
      return res.status(400).json({ error: `scale must be one of ${[...VALID_SCALES].join(', ')}` });
    }
    if (!VALID_CATEGORIES.has(category)) {
      return res.status(400).json({ error: `category must be one of ${[...VALID_CATEGORIES].join(', ')}` });
    }

    const settings = getActive(await dataStore.read()).settings;
    if (!settings.enableBriefs) return res.status(403).json({ error: 'briefs disabled in settings' });
    if (!briefingsAvailable()) return res.status(503).json({ error: 'ANTHROPIC_API_KEY not configured' });

    // 1. Reverse-geocode to a place name + scale.
    const geo = await reverseGeocode(lat, lng);
    // Client-supplied scale overrides the geocoder's auto-pick.
    const scale = scaleIn || geo.scale;

    // Cache key: narrow (block) keys on the specific place; broader scales key
    // on the city so the same city brief doesn't get regenerated per corner.
    const cacheKey = scale === 'block'
      ? `${geo.placeName}|block|${category}`
      : `${geo.city}|${scale}|${category}`;

    // 2. Cache check.
    const store = await briefStore.read();
    const now = Date.now();
    const hit = (store.briefs || []).find((b) => b.cacheKey === cacheKey && b.expiresAt > now);
    if (hit && !force) return res.json({ ...hit, cached: true });

    // 3. Generate.
    const { content, sources, usage } = await generateBrief({
      placeName: geo.placeName,
      city: geo.city,
      region: geo.region,
      country: geo.country,
      countryCode: geo.countryCode,
      lat,
      lng,
      scale,
      category,
    });

    // 4. Persist + accumulate totals.
    const ttl = category === 'news' ? BRIEF_TTL_NEWS_MS : BRIEF_TTL_MS;
    const brief = {
      id: genId('brief'),
      cacheKey,
      placeName: geo.placeName,
      city: geo.city,
      region: geo.region,
      country: geo.country,
      countryCode: geo.countryCode,
      scale,
      category,
      lat,
      lng,
      content,
      sources,
      usage,
      createdAt: now,
      expiresAt: now + ttl,
    };
    await briefStore.update((d) => {
      d.briefs = (d.briefs || []).filter((b) => b.expiresAt > now); // prune expired while we're here
      d.briefs.push(brief);
      const t = (d.totals = d.totals || { briefCount: 0, inputTokens: 0, outputTokens: 0, searches: 0 });
      t.briefCount += 1;
      t.inputTokens += usage.inputTokens;
      t.outputTokens += usage.outputTokens;
      t.searches += usage.searches;
    });

    res.json({ ...brief, cached: false });
  }),
);

app.get(
  '/api/brief/cache',
  wrap(async (_req, res) => {
    const d = await briefStore.read();
    const now = Date.now();
    res.json((d.briefs || []).filter((b) => b.expiresAt > now));
  }),
);

app.delete(
  '/api/brief/cache',
  wrap(async (_req, res) => {
    await briefStore.update((d) => {
      d.briefs = [];
    });
    res.status(204).end();
  }),
);

app.delete(
  '/api/brief/cache/:id',
  wrap(async (req, res) => {
    const removed = await briefStore.update((d) => {
      const i = (d.briefs || []).findIndex((b) => b.id === req.params.id);
      if (i === -1) return false;
      d.briefs.splice(i, 1);
      return true;
    });
    if (!removed) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  }),
);

app.get(
  '/api/brief/usage',
  wrap(async (_req, res) => {
    const d = await briefStore.read();
    res.json(d.totals || { briefCount: 0, inputTokens: 0, outputTokens: 0, searches: 0 });
  }),
);

// ---------------------------------------------------------------------------
// FX rates + currency list (used by the HUD's CONVERT view and admin settings).
// ---------------------------------------------------------------------------

app.get(
  '/api/fx-rates',
  wrap(async (_req, res) => {
    const fx = await getFxRates();
    res.json(fx);
  }),
);

app.get(
  '/api/currencies',
  wrap(async (_req, res) => {
    res.json(await getCurrencies());
  }),
);

// Explicit page routes (no UA sniffing — open the URL you want).
app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));

// Error handler — keep last.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'internal error' });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

await initStorage();
await initFxRates();
// One-shot backfill across all profiles: assign ids to any row that's missing
// one. Idempotent on subsequent boots. Needed because /api/import previously
// copied arrays wholesale and could land id-less rows, which silently break
// the AR view.
await dataStore.update((d) => {
  for (const profile of Object.values(d.profiles ?? {})) {
    for (const [key, prefix] of Object.entries(ID_PREFIXES)) {
      for (const item of profile[key] ?? []) {
        if (!item.id) item.id = genId(prefix);
      }
    }
  }
});
app.listen(PORT, () => {
  console.log(`travel-hud listening on http://localhost:${PORT}`);
  console.log(`  glasses → http://localhost:${PORT}/`);
  console.log(`  admin   → http://localhost:${PORT}/admin`);
});
