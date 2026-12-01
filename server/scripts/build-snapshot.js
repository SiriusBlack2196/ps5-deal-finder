// Builds a price snapshot for the static (artifact) version of the app.
// Input: full PS5 catalogues captured from each store. Output: one JSON file of
// raw listings that the browser runs through the SAME matching pipeline as the
// server (server/src/matching/*), so results are identical to the live app.
//
//   node scripts/build-snapshot.js <dir-with-catalogues> <out.json>
//
// Expected files in <dir>: cg*.json (Shopify collection products.json pages),
// e2z*.json and gl*.json (WooCommerce Store API pages: E2Z, Gameloot), gn*.json (Game Nation games API pages).

import fs from 'node:fs';
import path from 'node:path';
import { wooPrice } from '../src/adapters/woocommerce.js';
import { mapGameNationProduct } from '../src/adapters/gamenation.js';
import { mapCexHit, CEX_PS5_CATEGORY } from '../src/adapters/cex.js';
import { mapGtsProduct } from '../src/adapters/gamestheshop.js';
import { detectKind, detectPlatform, isBuyback } from '../src/matching/classify.js';
import { displayTitle } from '../src/matching/normalize.js';

const [dir, out] = process.argv.slice(2);
// <dir> is either one flat folder of page files, or the repo's catalog/ root with one
// folder per store (catalog/<store>/*.json plus _at.txt, when that store was last fetched).
const files = fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory()
  ? fs.readdirSync(path.join(dir, e.name)).map((f) => path.join(dir, e.name, f))
  : [path.join(dir, e.name)]));
const read = (prefix) => files.filter((f) => path.basename(f).startsWith(prefix) && f.endsWith('.json')).sort()
  .map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
const fetchedAt = process.env.SNAPSHOT_AT || new Date().toISOString();
const STORE_DIRS = { consolegarage: 'consolegarage', e2z: 'e2z', gameloot: 'gameloot', gamenation: 'gamenation', cex: 'cex', gamestheshop: 'gts', dacby: 'dacby' };
const ENV_AT = { consolegarage: 'CG_AT', e2z: 'E2Z_AT', gameloot: 'GL_AT', gamenation: 'GN_AT', cex: 'CEX_AT', gamestheshop: 'GTS_AT', dacby: 'DACBY_AT' };
const storeAt = (id) => {
  try { return fs.readFileSync(path.join(dir, STORE_DIRS[id], '_at.txt'), 'utf8').trim(); } catch { /* flat folder */ }
  return process.env[ENV_AT[id]] || null;
};
// A store not refreshed within MAX_AGE_DAYS (default 3) is left out rather than shown with old prices.
const MAX_AGE_MS = Number(process.env.MAX_AGE_DAYS || 3) * 86_400_000;
const decode = (s) => String(s).replace(/&#8217;/g, '’').replace(/&#8211;/g, '–').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&quot;/g, '"');

const listings = [];

// Console Garage (Shopify collection products.json: prices are rupee strings)
for (const page of read('cg')) {
  for (const p of page.products) {
    const hints = [p.product_type, ...(Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(','))].filter(Boolean);
    const onlyDefault = p.variants.length === 1 && /^default title$/i.test(p.variants[0].title);
    for (const v of p.variants) {
      if (isBuyback(v.title)) continue;
      listings.push({
        store: 'consolegarage',
        title: p.title,
        variantTitle: onlyDefault ? undefined : v.title,
        price: Number(v.price),
        mrp: v.compare_at_price ? Number(v.compare_at_price) : null,
        shipping: null,
        inStock: Boolean(v.available),
        url: `https://www.consolegarage.com/products/${p.handle}${onlyDefault ? '' : `?variant=${v.id}`}`,
        imageUrl: p.images?.[0]?.src || null,
        fetchedAt: storeAt('consolegarage') || fetchedAt,
        hints,
      });
    }
  }
}

// WooCommerce Store API stores: E2Z (prices in paise) and Gameloot (rupees).
// wooPrice() reads currency_minor_unit, so both map the same way.
for (const [prefix, store, at] of [['e2z', 'e2z', storeAt('e2z') || fetchedAt], ['gl', 'gameloot', storeAt('gameloot') || fetchedAt]]) {
  for (const page of read(prefix)) {
    for (const p of page) {
      const cats = (p.categories || []).map((c) => decode(c.name));
      listings.push({
        store,
        title: decode(p.name),
        price: wooPrice(p.prices),
        mrp: wooPrice({ ...p.prices, price: p.prices?.regular_price }),
        shipping: null,
        inStock: Boolean(p.is_in_stock),
        url: p.permalink,
        imageUrl: p.images?.[0]?.thumbnail || null,
        fetchedAt: at,
        hints: cats,
        conditionHint: cats.some((c) => /pre-?owned/i.test(c)) ? 'preowned' : undefined,
        preorder: cats.some((c) => /pre-?order/i.test(c)),
      });
    }
  }
}

// Game Nation (games API: rupees; UsageType New/Used)
for (const page of read('gn')) {
  for (const p of page.Products || []) {
    if (p.FullName && p.Price > 0) listings.push(mapGameNationProduct(p, storeAt('gamenation') || fetchedAt));
  }
}

// CeX India (Algolia search hits; pre-owned, bought in store)
for (const page of read('cex')) {
  for (const h of page) {
    if (h.categoryName === CEX_PS5_CATEGORY && h.sellPrice > 0) listings.push(mapCexHit(h, storeAt('cex') || fetchedAt));
  }
}

// Games The Shop (storefront API: new copies; regular_price is the MRP)
for (const page of read('gts')) {
  if (!Array.isArray(page)) continue;   // skip sample/debug files
  for (const p of page) {
    if (!p.is_digital && p.platform?.name === 'PS5' && (p.sale_price ?? p.regular_price) > 0) listings.push(mapGtsProduct(p, storeAt('gamestheshop') || fetchedAt));
  }
}

let dacbyAt = null;
// DACBY (crawled catalogue index: { at, listings: RawListing[] }, see adapters/dacby.js)
for (const idx of read('dacby')) {
  for (const l of idx.listings || []) listings.push({ ...l, fetchedAt: l.fetchedAt || idx.at || fetchedAt }); dacbyAt ??= idx.at;
}

// Query-independent pre-filter to keep the page small; matching happens in the browser.
const kept = listings.filter((l) => {
  const hint = (l.hints || []).join(' | ');
  const pf = detectPlatform(l.title, hint);
  return l.price > 0 && detectKind(l.title, hint) === 'game' && (pf === 'ps5' || pf === 'ps4-ps5-upgrade');
});
// Trim hints to what classification needs.
for (const l of kept) l.hints = (l.hints || []).filter((h) => /ps\s?[45]|playstation|game|pre-?owned/i.test(h)).slice(0, 4);

// Which stores are fresh enough to show. A stale store's listings are dropped and the store
// is reported as "couldn't be checked", so old prices are never shown as current.
const NAMES = { gameloot: 'Gameloot', consolegarage: 'Console Garage', gamenation: 'Game Nation', e2z: 'E2Z', cex: 'CeX', gamestheshop: 'Games The Shop', dacby: 'DACBY' };
const now = Date.now();
const stores = Object.entries(NAMES).map(([id, name]) => {
  const at = id === 'dacby' ? (storeAt('dacby') || dacbyAt) : storeAt(id);
  const count = kept.filter((l) => l.store === id).length;
  if (!count) return { id, name, status: 'error', reason: 'No listings in the latest check', at, count: 0 };
  if (!at) return { id, name, status: 'error', reason: 'Prices not checked recently', at: null, count: 0 };
  if (now - Date.parse(at) > MAX_AGE_MS) {
    const day = new Date(at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
    return { id, name, status: 'error', reason: `Prices not updated since ${day}`, at, count: 0 };
  }
  return { id, name, status: 'ok', at, count };
});
const okIds = new Set(stores.filter((s) => s.status === 'ok').map((s) => s.id));
const shown = kept.filter((l) => okIds.has(l.store));
for (const s of stores) if (s.status !== 'ok') console.warn(`${s.name}: left out (${s.reason})`);

const titles = [...new Set(shown.map((l) => displayTitle(l.title)))].sort();
// The page says "Prices checked <time>": use the oldest check among the stores shown.
const oldest = stores.filter((s) => s.status === 'ok').map((s) => s.at).sort()[0];
const snapshot = {
  fetchedAt: process.env.SNAPSHOT_AT || oldest || fetchedAt,
  stores,
  titles,
  listings: shown,
};
fs.writeFileSync(out, JSON.stringify(snapshot));
console.log(`listings: ${listings.length} raw -> ${kept.length} PS5 games; titles: ${titles.length}; ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
