// Snapshot backend: searches store catalogues in the browser using the exact
// matching/classification code the server uses.
//
// The prices live in snapshot.json, published next to the page (not bundled), so the
// daily refresh only has to replace that one file. `ready` resolves once it's loaded.
import { prepareQuery } from '@matching/match.js';
import { processListings, classifyListing } from '@matching/pipeline.js';
import { topDeals } from '@matching/deals.js';
import { latestReleases } from '@matching/latest.js';
import releaseDates from '../../../ratings/dates.json';
import { tokenize } from '@matching/normalize.js';
import { POPULAR } from '../../../server/src/catalog.js';

let snapshot = { fetchedAt: null, stores: [], titles: [], listings: [] };
let stores = [];
let byStoreRaw = {};
let titleIndex = [];

export const ready = fetch('snapshot.json', { cache: 'no-cache' })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`snapshot.json ${r.status}`))))
  .then((s) => {
    snapshot = s;
    stores = s.stores.map(({ id, name }) => ({ id, name }));
    byStoreRaw = s.listings.reduce((acc, l) => ((acc[l.store] ||= []).push(l), acc), {});
    titleIndex = s.titles.map((t) => ({ display: t, key: tokenize(t).join(' ') })).filter((t) => t.key);
  });

export function info() {
  return { fetchedAt: snapshot.fetchedAt, stores: snapshot.stores };
}

export function getStores() {
  return stores;
}

export function search(query) {
  const pq = prepareQuery(query);
  const byStore = {};
  for (const s of snapshot.stores) {
    if (s.status !== 'ok') {
      byStore[s.id] = { store: s.id, status: 'error', listings: [], error: s.reason };
      continue;
    }
    const { kept, dropped } = processListings(byStoreRaw[s.id] || [], pq);
    byStore[s.id] = { store: s.id, status: 'ok', listings: kept.map((l) => ({ ...l, imageUrl: null })), dropped, fetchedAt: snapshot.fetchedAt };
  }
  return { stores, byStore, finished: true, error: null };
}

// Popular titles that the snapshot actually has.
export function getPopular() {
  return POPULAR.filter((t) => Object.values(search(t).byStore).some((b) => b.listings.some((l) => l.matchType === 'exact')));
}

export function suggest(q) {
  const qt = tokenize(q);
  if (!qt.length) return [];
  const last = qt.at(-1);
  const full = qt.slice(0, -1);
  const seen = new Set();
  const scored = [];
  for (const { display, key } of titleIndex) {
    if (seen.has(key)) continue;
    const tt = key.split(' ');
    if (!full.every((w) => tt.includes(w)) || !tt.some((w) => w.startsWith(last))) continue;
    seen.add(key);
    const typed = q.trim().toLowerCase();
    const score = (display.toLowerCase().startsWith(typed) ? 40 : 0) + (key.startsWith(qt.join(' ')) ? 10 : 0) + (tt.includes(last) ? 5 : 0) - tt.length;
    scored.push({ display, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 8).map((s) => s.display);
}

let deals = null;
export function getDeals() {
  deals ??= topDeals(snapshot.listings.map(classifyListing).filter((c) => c.listing).map((c) => c.listing));
  return deals;
}

const latest = {};
export function getLatest(mode = 'released') {
  latest[mode] ??= latestReleases(snapshot.listings.map(classifyListing).filter((c) => c.listing).map((c) => c.listing), releaseDates, { mode });
  return latest[mode];
}
