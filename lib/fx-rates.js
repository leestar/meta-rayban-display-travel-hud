// Live FX rates via open.er-api.com (free, no API key, USD-based).
// Cached in-memory + atomically on disk at data/fx-rates.json so a server
// restart without network still serves the last snapshot.
//
// Cross-rate math is left to the client: X→Y = rates[Y] / rates[X].

import { promises as fs } from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CACHE_FILE = path.join(DATA_DIR, 'fx-rates.json');
const API_URL = 'https://open.er-api.com/v6/latest/USD';
const TTL_MS = 12 * 60 * 60 * 1000; // 12h

let memCache = null;     // { base, rates, updatedAt }
let inflight = null;     // dedupes concurrent fetches

async function atomicWrite(obj) {
  const tmp = `${CACHE_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fs.rename(tmp, CACHE_FILE);
}

async function loadFromDisk() {
  try {
    const txt = await fs.readFile(CACHE_FILE, 'utf8');
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

async function fetchFresh() {
  const res = await fetch(API_URL, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`FX API HTTP ${res.status}`);
  const data = await res.json();
  if (data.result !== 'success' || !data.rates) {
    throw new Error('FX API returned no rates');
  }
  return {
    base: data.base_code || 'USD',
    rates: data.rates,
    updatedAt: (data.time_last_update_unix || Math.floor(Date.now() / 1000)) * 1000,
  };
}

/** Background refresh: write to disk + memory, swallow errors (we still have the old cache). */
async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const fresh = await fetchFresh();
      memCache = fresh;
      await fs.mkdir(DATA_DIR, { recursive: true });
      await atomicWrite(fresh);
      return fresh;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Load disk cache on first call; kick off background refresh on boot. */
export async function initFxRates() {
  if (memCache) return;
  const disk = await loadFromDisk();
  if (disk) memCache = disk;
  // Always try a refresh on boot, but don't block init on it.
  refresh().catch(() => {});
}

/**
 * Return cached rates, refreshing lazily if stale. Never throws — if the API is
 * unreachable AND there's no cache, returns { rates: null, error }.
 */
export async function getFxRates() {
  if (!memCache) {
    const disk = await loadFromDisk();
    if (disk) memCache = disk;
  }
  const stale = !memCache || (Date.now() - memCache.updatedAt > TTL_MS);
  if (stale) {
    try {
      await refresh();
    } catch (e) {
      if (!memCache) return { base: 'USD', rates: null, updatedAt: 0, error: e.message };
      // else fall through and serve the stale cache
    }
  }
  return memCache;
}

/**
 * Currency list: ISO 4217 codes (from Intl.supportedValuesOf) intersected with
 * what the FX API actually quotes, each paired with a localized name.
 * Falls back to the Intl list alone if rates are unavailable.
 */
export async function getCurrencies() {
  const fx = await getFxRates();
  let codes;
  if (typeof Intl.supportedValuesOf === 'function') {
    codes = Intl.supportedValuesOf('currency');
  } else {
    codes = fx.rates ? Object.keys(fx.rates) : [];
  }
  if (fx.rates) {
    const available = new Set(Object.keys(fx.rates));
    codes = codes.filter((c) => available.has(c));
  }
  const dn = new Intl.DisplayNames(['en'], { type: 'currency' });
  return codes
    .map((code) => ({ code, name: dn.of(code) || code }))
    .sort((a, b) => a.code.localeCompare(b.code));
}
