// Atomic JSON file storage with an in-process write mutex.
// Two stores: dataStore (POIs/objectives/notes/settings, namespaced by profile)
// and briefStore (AI cache, shared across profiles).
//
// Atomicity: write to <file>.tmp then rename. POSIX rename is atomic, so a crash
// mid-write leaves the previous file intact instead of a half-written JSON blob.
//
// Mutex: a promise chain serialises update() calls so concurrent admin edits
// don't read-modify-write over each other.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SEED_DATA, SEED_BRIEFS } from './seed-data.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');

class Store {
  constructor(filename, defaults) {
    this.file = path.join(DATA_DIR, filename);
    this.defaults = defaults;
    this._lock = Promise.resolve();
  }

  /** Run fn exclusively; subsequent callers wait for prior fn to settle. */
  _withLock(fn) {
    const run = this._lock.then(fn, fn);
    // Swallow rejection on the chain so one failed write doesn't poison the lock.
    this._lock = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async _atomicWrite(obj) {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }

  /** Ensure data dir exists and the file is seeded. Call once at startup. */
  async init() {
    await fs.mkdir(DATA_DIR, { recursive: true });
    try {
      await fs.access(this.file);
    } catch {
      await this._atomicWrite(this.defaults);
    }
  }

  /** Read and parse the whole file. */
  async read() {
    const txt = await fs.readFile(this.file, 'utf8');
    return JSON.parse(txt);
  }

  /**
   * Read → mutate → write under the lock.
   * mutator receives the parsed object and may mutate it in place.
   * Whatever mutator returns is passed back to the caller.
   */
  async update(mutator) {
    return this._withLock(async () => {
      const data = await this.read();
      const result = await mutator(data);
      await this._atomicWrite(data);
      return result;
    });
  }
}

export const dataStore = new Store('data.json', SEED_DATA);
export const briefStore = new Store('briefs.json', SEED_BRIEFS);

/** Short, human-skimmable id for profiles: prof_lq3k8x2a */
export function genProfileId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return `prof_${t}${r}`;
}

/** Build a fresh empty profile (used by /api/profiles POST without copyFromId). */
export function newEmptyProfile(name) {
  return {
    id: genProfileId(),
    name,
    createdAt: Date.now(),
    pois: [],
    objectives: [],
    notes: [],
    settings: { ...SEED_DATA.settings },
  };
}

/**
 * One-shot migration to schema v2 (profiles).
 * - Already v2: noop.
 * - Legacy shape: wrap {pois, objectives, notes, settings} into a single profile.
 *   `seedName` distinguishes "this is the user's real data" from "this is a
 *   brand-new install that just got the default seed written" — initStorage
 *   passes 'My Trip' for the former and 'Trip 1' for the latter.
 */
async function migrateToV2(seedName) {
  const data = await dataStore.read();
  if (data.schemaVersion >= 2 && data.profiles && data.activeProfileId) return;

  await dataStore.update((d) => {
    const profile = {
      id: genProfileId(),
      name: seedName,
      createdAt: Date.now(),
      pois: Array.isArray(d.pois) ? d.pois : [],
      objectives: Array.isArray(d.objectives) ? d.objectives : [],
      notes: Array.isArray(d.notes) ? d.notes : [],
      settings: { ...SEED_DATA.settings, ...(d.settings && typeof d.settings === 'object' ? d.settings : {}) },
    };
    for (const k of ['pois', 'objectives', 'notes', 'settings']) delete d[k];
    d.schemaVersion = 2;
    d.activeProfileId = profile.id;
    d.profiles = { [profile.id]: profile };
  });
}

/**
 * v2 → v3: backfill homeCurrency/tripCurrency on every profile that predates them.
 * Idempotent: if schemaVersion is already 3, returns immediately.
 */
async function migrateToV3() {
  const data = await dataStore.read();
  if ((data.schemaVersion || 0) >= 3) return;

  await dataStore.update((d) => {
    const profiles = d.profiles || {};
    for (const id of Object.keys(profiles)) {
      const p = profiles[id];
      if (!p || typeof p.settings !== 'object' || p.settings == null) {
        p.settings = { ...SEED_DATA.settings };
        continue;
      }
      if (typeof p.settings.homeCurrency !== 'string') p.settings.homeCurrency = SEED_DATA.settings.homeCurrency;
      if (typeof p.settings.tripCurrency !== 'string') p.settings.tripCurrency = SEED_DATA.settings.tripCurrency;
    }
    d.schemaVersion = 3;
  });
}

export async function initStorage() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  // Pre-init existence check lets the migration pick the right name for the
  // bootstrap profile: real user data → "My Trip"; fresh seed → "Trip 1".
  let preExisted = true;
  try {
    await fs.access(dataStore.file);
  } catch {
    preExisted = false;
  }
  await dataStore.init();
  await briefStore.init();
  await migrateToV2(preExisted ? 'My Trip' : 'Trip 1');
  await migrateToV3();
}
