import express from 'express';
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

import blinkitSource from './sources/blinkit.mjs';
import hamleysSource from './sources/hamleys.mjs';
import firstcrySource from './sources/firstcry.mjs';
import amazonSource from './sources/amazon.mjs';
import { createShopifySource } from './sources/shopify.mjs';
import { classify } from './sources/series.mjs';

const PORT = process.env.PORT || 3000;
const ROOT = dirname(fileURLToPath(import.meta.url));
const DIR = path.resolve(process.env.DATA_DIR || ROOT);
fs.mkdirSync(DIR, { recursive: true });
const DATA = path.join(DIR, 'data.json');
const PROFILE = path.join(DIR, '.browser-profile');
const UA = process.platform === 'win32'
  ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
  : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const allSources = [
  blinkitSource,
  hamleysSource,
  firstcrySource,
  amazonSource,
  createShopifySource({ id: 'funcorp', name: 'FunCorp', emoji: '🔵', baseUrl: 'https://www.funcorp.in', collection: 'hot-wheels', defaultInterval: 3600 }),
  createShopifySource({ id: 'crossword', name: 'Crossword', emoji: '📗', baseUrl: 'https://www.crossword.in', collection: 'hotwheels', defaultInterval: 3600 }),
  createShopifySource({ id: 'playfolio', name: 'Playfolio', emoji: '🏎️', baseUrl: 'https://playfolio.in', collection: 'hot-wheels', defaultInterval: 3600 })
];

const defaults = { 
  settings: { query: 'hot wheels', autoCart: false }, 
  sources: {},
  locations: [], 
  models: [],
  priceTrackers: [],
  alerts: [],
  firstcryRapid: { intervalSec: 20, models: [], productIds: [] }
};

for (const s of allSources) {
  defaults.sources[s.id] = { enabled: true, intervalSec: s.defaultInterval };
}

const uid = () => Math.random().toString(36).slice(2, 9);
const roundMoney = (v) => Math.round((Number(v) || 0) * 100) / 100;

function recomputeTrackerMetrics(item) {
  item.currentPrice = roundMoney(item.currentPrice);
  item.initialPrice = roundMoney(item.initialPrice || item.currentPrice);
  item.lowestPrice = roundMoney(item.lowestPrice ? Math.min(item.lowestPrice, item.currentPrice || item.lowestPrice) : item.currentPrice);
  const allPrices = (item.history || []).map(h => roundMoney(h.price)).filter(p => p > 0);
  item.usualPrice = roundMoney(Math.max(item.initialPrice || 0, item.currentPrice || 0, ...allPrices));

  const baseline = item.usualPrice;
  const isBelowUsual = item.currentPrice > 0 && item.currentPrice < baseline;
  const isBelowTarget = !!(item.targetPrice && item.currentPrice > 0 && item.currentPrice <= item.targetPrice);
  item.targetReached = isBelowTarget;

  if (isBelowUsual || isBelowTarget) {
    item.hasDropped = true;
    item.dropAmount = Math.max(0, roundMoney(baseline - item.currentPrice));
    item.dropPercent = baseline > 0 ? Math.round((item.dropAmount / baseline) * 100) : 0;
  } else {
    item.hasDropped = false;
    item.dropAmount = 0;
    item.dropPercent = 0;
  }
  return item;
}

function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA));
    if (d.settings?.intervalSec && !d.sources?.blinkit) {
      d.sources = d.sources || {};
      d.sources.blinkit = { enabled: true, intervalSec: d.settings.intervalSec };
    }
    const mergedSources = { ...defaults.sources };
    if (d.sources) {
      for (const [k, v] of Object.entries(d.sources)) {
        mergedSources[k] = { ...mergedSources[k], ...v };
      }
    }
    const trackers = (d.priceTrackers || []).map(t => {
      const clean = { ...t };
      delete clean.lastError;
      return recomputeTrackerMetrics(clean);
    });
    const fcRapidCfg = {
      intervalSec: Math.max(10, Math.min(300, Number(d.firstcryRapid?.intervalSec) || 20)),
      models: Array.isArray(d.firstcryRapid?.models) ? d.firstcryRapid.models.filter(Boolean) : [],
      productIds: Array.isArray(d.firstcryRapid?.productIds) ? d.firstcryRapid.productIds.map(String).filter(Boolean) : []
    };
    return { ...defaults, ...d, settings: { ...defaults.settings, ...d.settings }, sources: mergedSources, priceTrackers: trackers, alerts: d.alerts || [], firstcryRapid: fcRapidCfg };
  } catch { return structuredClone(defaults); }
}

const db = loadDb();

function addAlert(alert) {
  db.alerts = db.alerts || [];
  const isDup = db.alerts.some(a => 
    a.productId === alert.productId &&
    a.type === alert.type &&
    a.currentPrice === alert.currentPrice &&
    (Date.now() - (a.time || 0) < 2 * 3600 * 1000)
  );
  if (isDup) return;
  db.alerts.unshift({
    id: uid(),
    read: false,
    time: Date.now(),
    ...alert
  });
  if (db.alerts.length > 80) db.alerts = db.alerts.slice(0, 80);
  save();
}

// Seed initial alert history from currently active price drops if empty
if ((!db.alerts || !db.alerts.length) && db.priceTrackers?.length) {
  for (const t of db.priceTrackers) {
    if (t.hasDropped && t.currentPrice > 0) {
      db.alerts.push({
        id: uid(),
        type: 'price_drop',
        productId: t.id,
        name: t.name,
        image: t.image || '',
        url: t.url,
        store: t.store,
        storeName: t.storeName || t.store,
        currentPrice: t.currentPrice,
        previousPrice: t.usualPrice || t.initialPrice,
        dropAmount: t.dropAmount,
        dropPercent: t.dropPercent,
        targetPrice: t.targetPrice,
        targetReached: t.targetReached,
        read: false,
        time: t.lastChecked || Date.now()
      });
    }
  }
}

const save = () => fs.writeFileSync(DATA, JSON.stringify(db, null, 2));
save();

const results = {}; // locationId or sourceId -> {checkedAt, error, products}
let log = [];
const carted = new Map();
const brief = (e) => String(e?.message || e).split('\n').map(s => s.trim()).filter(s => s && !/^[\u2550\u2551\u2554\u2557\u255a\u255d\u2560\u2563\u2566\u2569\u256c]/.test(s)).slice(0, 2).join(' ').slice(0, 220);
const note = (m) => { log.unshift(`${new Date().toLocaleTimeString()}  ${m}`); log = log.slice(0, 300); console.log(m); };

const sState = {};
for (const s of allSources) {
  sState[s.id] = { checking: false, lastRun: null, nextRun: null, backoff: 1, timer: null };
}

let ctx = null, page = null, headed = false, uses = 0, queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(() => fn());
  queue = run.catch(() => {});
  return run;
}
async function openBrowser(wantHeaded = false) {
  if (ctx && headed === wantHeaded && uses < 200) return page;
  await closeBrowser();
  headed = wantHeaded; uses = 0;
  const c = ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: !wantHeaded, userAgent: UA, args: ['--disable-blink-features=AutomationControlled'], viewport: { width: 1280, height: 850 } });
  c.on('close', () => { if (ctx === c) { ctx = null; page = null; } });
  page = ctx.pages()[0] || await ctx.newPage();
  return page;
}
async function closeBrowser() { const c = ctx; ctx = null; page = null; await c?.close().catch(() => {}); }

const norm = (s) => s.toLowerCase().replace(/['’‘`"]/g, '').replace(/(\w)-(\w)/g, '$1$2').replace(/[^a-z0-9.]+/g, ' ').trim();
const squash = (s) => norm(s).replace(/[^a-z0-9]/g, '');
const sameWord = (a, b) => a === b || (/^\d{2}$/.test(a) && /^(19|20)\d{2}$/.test(b) && b.endsWith(a)) || (/^\d{2}$/.test(b) && /^(19|20)\d{2}$/.test(a) && a.endsWith(b));
export function matches(name, model) {
  const n = norm(name).split(' '), m = norm(model).split(' ').filter(Boolean);
  if (!m.length) return false;
  if (m.every(w => n.some(x => sameWord(w, x)))) return true;
  const want = squash(model);
  for (let i = 0; i < n.length; i++) {
    let acc = '';
    for (let j = i; j < n.length && acc.length < want.length; j++) if ((acc += n[j].replace(/[^a-z0-9]/g, '')) === want) return true;
  }
  return false;
}
const watchedBy = (p) => db.models.find(m => matches(p.name, m.text))?.text || null;

// Canonicalize product URLs for accurate matching between catalog cards and price trackers
function productKeyOfUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl).startsWith('http') ? String(rawUrl) : `https://${rawUrl}`);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const asin = u.href.match(/(?:\/dp\/|\/gp\/product\/|\/d\/)([A-Z0-9]{10})/i)?.[1];
    if (host.includes('amazon') && asin) return `amazon:${asin.toUpperCase()}`;
    const prid = u.href.match(/prid\/(\d+)/i)?.[1];
    if (host.includes('blinkit') && prid) return `blinkit:${prid}`;
    if (u.pathname.includes('/products/')) {
      const handle = u.pathname.split('/products/')[1]?.split('/')[0]?.split('?')[0]?.toLowerCase();
      if (handle) return `shopify:${host}:${handle}`;
    }
    return `${host}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return String(rawUrl || '').trim().toLowerCase();
  }
}

function sameProductUrl(urlA, urlB) {
  if (!urlA || !urlB) return false;
  if (urlA === urlB) return true;
  return productKeyOfUrl(urlA) === productKeyOfUrl(urlB);
}

async function addToCart(loc, pr) {
  const p = await openBrowser(headed);
  await p.context().addCookies(['lat', 'lon'].map(k => ({ name: `gr_1_${k}`, value: String(loc[k]), domain: 'blinkit.com', path: '/' })));
  await p.goto('https://blinkit.com/', { waitUntil: 'domcontentloaded' });
  await p.evaluate(({ lat, lon }) => {
    try { const l = JSON.parse(localStorage.location || '{}'); l.coords = { ...(l.coords || {}), lat, lon, isDefault: false }; localStorage.location = JSON.stringify(l); } catch {}
  }, loc);
  await p.goto(pr.url, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(3000);
  const inCart = () => p.evaluate(id => { try { return !!JSON.parse(localStorage.cart).items[id]; } catch { return false; } }, String(pr.id));
  if (await inCart()) return note(`🛒 Already in cart: ${pr.name}`);
  await p.getByText(/^add to cart$/i).first().click({ timeout: 8000 })
    .catch(() => { throw new Error('no "Add to cart" button on the product page (out of stock at this location?)'); });
  await p.waitForTimeout(2000);
  if (!(await inCart())) throw new Error('clicked "Add to cart" but it did not appear in the cart');
  note(`🛒 Added to cart for ${loc.name}: ${pr.name} (₹${pr.price}). Open Blinkit to check out.`);
}

async function processProducts(runId, locName, products, prev, stateObj) {
  for (const p of products) {
    p.watched = watchedBy(p);
    p.lastSeen = Date.now();
  }
  for (const old of prev?.products || []) {
    if (!products.some(p => p.id === old.id)) products.push({ ...old, inStock: false, state: 'gone', watched: watchedBy(old) });
  }
  for (const p of products) Object.assign(p, classify(p));
  for (const pr of products) {
    const was = prev?.products?.find(x => x.id === pr.id);
    pr.since = pr.inStock ? (was?.inStock ? was.since : prev?.products ? Date.now() : null) : null;
  }
  results[runId] = { checkedAt: Date.now(), products, error: null };
  const inStock = products.filter(p => p.inStock);
  
  if (!prev?.products) {
    note(`${locName}: ${inStock.length} of ${products.length} Hot Wheels items in stock`);
  } else {
    for (const pr of inStock) {
      if (!prev.products.find(x => x.id === pr.id && x.inStock)) {
        note(`✅ ${locName}: now in stock — ${pr.name} ₹${pr.price}${pr.watched ? '  ★ WATCHED' : ''}`);
        if (pr.watched) {
          addAlert({
            type: 'restock',
            productId: pr.id,
            name: pr.name,
            image: pr.image || '',
            url: pr.url,
            store: pr.source,
            storeName: pr.source === 'blinkit' ? `Blinkit (${locName})` : (allSources.find(s => s.id === pr.source)?.name || pr.source),
            location: locName,
            currentPrice: pr.price,
            mrp: pr.mrp || pr.price,
            watched: pr.watched
          });
        }
      }
    }
    for (const pr of prev.products.filter(x => x.inStock))
      if (!inStock.find(x => x.id === pr.id)) note(`❌ ${locName}: sold out — ${pr.name}`);
  }
}

async function checkSource(src) {
  const st = sState[src.id];
  if (st.checking || !db.sources[src.id].enabled) return;
  st.checking = true; st.lastRun = Date.now();
  
  let blocked = false;
  try {
    if (src.id === 'blinkit') {
      const done = new Set();
      let loc;
      while ((loc = db.locations.find(l => !done.has(l.id)))) {
        done.add(loc.id);
        const prev = results[loc.id];
        try {
          uses++;
          const products = await exclusive(() => src.check({ db, openBrowser, note, loc }));
          if (!db.locations.some(l => l.id === loc.id)) continue;
          await processProducts(loc.id, loc.name, products, prev, st);
          
          if (db.settings.autoCart) {
            for (const pr of products.filter(p => p.inStock && p.watched)) {
              const key = `${loc.id}:${pr.id}`;
              if (carted.has(key)) continue;
              carted.set(key, Date.now());
              await exclusive(() => addToCart(loc, pr)).catch(e => { carted.delete(key); note(`⚠️ Auto-cart failed for ${pr.name}: ${brief(e)}`); });
            }
          }
        } catch (e) {
          results[loc.id] = { ...prev, checkedAt: Date.now(), error: brief(e) };
          if (e.message.includes('too many requests') || e.name === 'Blocked') {
            st.backoff = Math.min(st.backoff * 2, 16);
            note(`⏸ Blinkit blocked searches. Waiting longer.`);
            blocked = true; break;
          }
          note(`⚠️ ${loc.name}: ${brief(e)}`);
          await exclusive(closeBrowser);
        }
        await new Promise(r => setTimeout(r, 1000 + Math.random() * 1500));
      }
    } else {
      const prev = results[src.id];
      try {
        uses++;
        const products = src.id === 'amazon'
          ? await exclusive(() => src.check({ db, openBrowser, note }))
          : await src.check({ db, openBrowser, exclusive, note });
        await processProducts(src.id, src.name, products, prev, st);
      } catch (e) {
        results[src.id] = { ...prev, checkedAt: Date.now(), error: brief(e) };
        note(`⚠️ ${src.name}: ${brief(e)}`);
        if (src.id === 'amazon') await exclusive(closeBrowser);
      }
    }
    if (!blocked) st.backoff = 1;
  } finally {
    st.checking = false;
    scheduleSource(src);
  }
}

function scheduleSource(src) {
  const st = sState[src.id];
  clearTimeout(st.timer);
  if (!db.sources[src.id].enabled) {
    st.nextRun = null;
    return;
  }
  const ms = Math.max(30, db.sources[src.id].intervalSec) * 1000 * st.backoff;
  st.nextRun = Date.now() + ms;
  st.timer = setTimeout(() => checkSource(src), ms);
}

function checkAll() {
  for (const src of allSources) {
    if (db.sources[src.id].enabled) checkSource(src);
  }
}

// ============================================================================
// FirstCry Rapid Restock Poller (manual opt-in, supports specific models/items)
// ============================================================================
const fcRapid = {
  enabled: false,
  checking: false,
  lastRun: null,
  nextRun: null,
  polls: 0,
  lastDurationMs: null,
  lastPages: null,
  backoff: 1,
  rateLimited: false,
  lastError: null,
  hits: [],
  timer: null,
  alertedIds: new Set()
};

function fcRapidSnapshot() {
  const { timer, alertedIds, ...rest } = fcRapid;
  return {
    ...rest,
    intervalSec: db.firstcryRapid.intervalSec,
    models: db.firstcryRapid.models,
    productIds: db.firstcryRapid.productIds
  };
}

function matchFirstCryTarget(p) {
  const pids = db.firstcryRapid.productIds || [];
  const mods = db.firstcryRapid.models || [];
  if (!pids.length && !mods.length) return { targeted: false, matchedBy: 'Any FirstCry restock' };
  if (pids.includes(String(p.id))) return { targeted: true, matchedBy: p.name };
  const hitMod = mods.find(m => matches(p.name, m));
  if (hitMod) return { targeted: true, matchedBy: hitMod };
  return null;
}

function scheduleFirstCryRapid() {
  clearTimeout(fcRapid.timer);
  if (!fcRapid.enabled) {
    fcRapid.nextRun = null;
    return;
  }
  const baseSec = Math.max(10, Math.min(300, Number(db.firstcryRapid.intervalSec) || 20));
  const ms = baseSec * 1000 * fcRapid.backoff;
  fcRapid.nextRun = Date.now() + ms;
  fcRapid.timer = setTimeout(runFirstCryRapidPoll, ms);
}

async function runFirstCryRapidPoll() {
  if (!fcRapid.enabled || fcRapid.checking) return;
  fcRapid.checking = true;
  fcRapid.lastRun = Date.now();
  const t0 = Date.now();
  try {
    const prev = results.firstcry;
    const prevInStock = new Set((prev?.products || []).filter(p => p.inStock).map(p => String(p.id)));
    const hadBaseline = !!prev?.products?.length;

    const { products, pagesFetched } = await firstcrySource.checkFast();
    fcRapid.polls++;
    fcRapid.lastDurationMs = Date.now() - t0;
    fcRapid.lastPages = pagesFetched;
    fcRapid.backoff = 1;
    fcRapid.rateLimited = false;
    fcRapid.lastError = null;

    await processProducts('firstcry', 'FirstCry', products, prev, sState.firstcry);
    sState.firstcry.lastRun = Date.now();

    const hasSelection = (db.firstcryRapid.models?.length || 0) + (db.firstcryRapid.productIds?.length || 0) > 0;
    for (const p of products) {
      if (!p.inStock) {
        fcRapid.alertedIds.delete(String(p.id));
        continue;
      }
      const match = matchFirstCryTarget(p);
      if (!match) continue;

      const wasInStock = prevInStock.has(String(p.id));
      const newlyRestocked = hadBaseline && !wasInStock;
      // When specific models/products are selected, alert if in stock and not yet alerted in this session;
      // when watching "All FirstCry", alert only on genuine OOS -> In-Stock transitions.
      const shouldAlert = hasSelection ? !fcRapid.alertedIds.has(String(p.id)) : newlyRestocked;
      if (shouldAlert) {
        fcRapid.alertedIds.add(String(p.id));
        const hitObj = {
          id: String(p.id),
          name: p.name,
          price: p.price,
          mrp: p.mrp || p.price,
          stock: p.stock || null,
          image: p.image || '',
          url: p.url,
          matchedBy: match.matchedBy,
          time: Date.now()
        };
        fcRapid.hits = [hitObj, ...fcRapid.hits.filter(h => h.id !== hitObj.id)].slice(0, 30);
        note(`⚡ FirstCry Rapid Hit: ${p.name} ₹${p.price}${hasSelection ? ` (matched "${match.matchedBy}")` : ''}`);
        addAlert({
          type: 'restock',
          productId: p.id,
          name: p.name,
          image: p.image || '',
          url: p.url,
          store: 'firstcry',
          storeName: 'FirstCry ⚡',
          location: 'FirstCry Rapid Poll',
          currentPrice: p.price,
          mrp: p.mrp || p.price,
          watched: match.matchedBy
        });
      }
    }
  } catch (e) {
    fcRapid.lastError = brief(e);
    if (e.status === 429 || e.status === 403 || /429|403|rate/i.test(String(e.message))) {
      fcRapid.rateLimited = true;
      fcRapid.backoff = Math.min(fcRapid.backoff * 2, 8);
      note(`⏸ FirstCry Rapid Poll hit HTTP ${e.status || 'limit'} — backing off x${fcRapid.backoff}`);
    } else {
      note(`⚠️ FirstCry Rapid Poll error: ${brief(e)}`);
    }
  } finally {
    fcRapid.checking = false;
    scheduleFirstCryRapid();
  }
}

async function resolvePlace(place) {
  place = place.trim();
  if (!place) throw new Error('Enter a pincode, address, coordinates or Google Maps link');
  const m = place.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
  if (m) {
    const lat = +m[1], lon = +m[2];
    if (lat < 6 || lat > 37 || lon < 68 || lon > 98) throw new Error('Those coordinates are outside India');
    return { lat, lon, label: `${lat}, ${lon}` };
  }
  if (/maps\.app\.goo\.gl|goo\.gl\/maps/.test(place))
    throw new Error('Short Maps links have no coordinates in them. Open the link, then copy the coordinates instead.');
  const q = /^\d{6}$/.test(place) ? `postalcode=${place}` : `q=${encodeURIComponent(place)}`;
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=in&${q}`,
    { headers: { 'user-agent': 'hotwheels-watcher/1.0' } });
  if (!r.ok) throw new Error(`Address lookup failed (HTTP ${r.status})`);
  const [hit] = await r.json();
  if (!hit) throw new Error(`Couldn't find "${place}"`);
  return { lat: +(+hit.lat).toFixed(5), lon: +(+hit.lon).toFixed(5), label: hit.display_name };
}

function parseNum(t) {
  const cleaned = String(t || '').replace(/[^0-9.]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? roundMoney(n) : 0;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&trade;|&#8482;/g, '™')
    .replace(/&reg;|&#174;/g, '®')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchAmazonProductDirect(asin) {
  const url = `https://www.amazon.in/dp/${asin}`;
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
      'cache-control': 'no-cache'
    }
  });
  if (!res.ok) return null;
  const html = await res.text();
  if (/robot check|enter the characters|api-services-support@amazon\.com/i.test(html)) return null;

  const rawTitle = html.match(/id="productTitle"[^>]*>([\s\S]*?)<\/span>/i)?.[1]
    || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/:\s*Amazon\.in.*$/i, '');
  const title = decodeHtmlEntities(rawTitle);
  if (!title) return null;

  const pAmount = html.match(/"priceAmount"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i)?.[1];
  const pOffscreen = html.match(/class="a-price(?![^"]*a-text-price)[^"]*"[\s\S]{0,350}?class="a-offscreen">\s*[^0-9<]*([0-9,]+(?:\.[0-9]+)?)\s*<\/span>/i)?.[1];
  const pWhole = html.match(/class="a-price-whole">([0-9,]+)(?:<span[^>]*>\.<\/span><span class="a-price-fraction">([0-9]+)<\/span>)?/i);
  const pWholeVal = pWhole ? `${pWhole[1]}${pWhole[2] ? '.' + pWhole[2] : ''}` : null;

  const price = parseNum(pAmount || pOffscreen || pWholeVal);
  const mrpRaw = html.match(/class="a-price[^"]*a-text-price[^"]*"[\s\S]{0,350}?class="a-offscreen">\s*[^0-9<]*([0-9,]+(?:\.[0-9]+)?)\s*<\/span>/i)?.[1];
  const mrp = Math.max(price, parseNum(mrpRaw));

  const img = html.match(/"hiRes"\s*:\s*"(https:[^"]+)"/i)?.[1]
    || html.match(/data-old-hires="(https:[^"]+)"/i)?.[1]
    || html.match(/id="landingImage"[^>]*src="(https:[^"]+)"/i)?.[1]
    || '';

  const availBlock = html.match(/id="availability"[\s\S]{0,600}/i)?.[0] || '';
  const inStock = price > 0 && !/currently unavailable|out of stock|temporarily out of stock/i.test(availBlock);

  return { title, price, mrp, image: img, inStock };
}

async function resolveProductPrice(rawUrl, fallbackItem = null) {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('Product link is required');
  let parsedUrl;
  try {
    parsedUrl = new URL(url.startsWith('http') ? url : `https://${url}`);
  } catch {
    throw new Error('Please enter a valid URL');
  }
  let cleanUrl = parsedUrl.href;
  let hostname = parsedUrl.hostname.replace(/^www\./, '').toLowerCase();

  // Follow short links (e.g., amzn.in/d/...)
  if (hostname === 'amzn.in' || hostname === 'amzn.to' || hostname === 'bit.ly') {
    try {
      const r = await fetch(cleanUrl, { method: 'GET', redirect: 'follow', headers: { 'user-agent': UA } });
      if (r.url && r.url !== cleanUrl) {
        parsedUrl = new URL(r.url);
        cleanUrl = parsedUrl.href;
        hostname = parsedUrl.hostname.replace(/^www\./, '').toLowerCase();
      }
    } catch {}
  }

  // 1. Check if product already exists in scraped results
  for (const [, res] of Object.entries(results)) {
    for (const p of res?.products || []) {
      if (p.url && (sameProductUrl(p.url, cleanUrl) || cleanUrl.startsWith(p.url) || p.url.startsWith(cleanUrl))) {
        const storeObj = allSources.find(s => s.id === p.source);
        return {
          id: p.id,
          name: p.name,
          price: roundMoney(p.price),
          mrp: roundMoney(p.mrp || p.price),
          image: p.image || '',
          store: p.source,
          storeName: storeObj?.name || p.source,
          inStock: !!p.inStock,
          url: p.url
        };
      }
    }
  }

  // 2. Shopify products (/products/handle) - Playfolio, FunCorp, Crossword, etc.
  if (parsedUrl.pathname.includes('/products/')) {
    const handle = parsedUrl.pathname.split('/products/')[1]?.split('/')[0]?.split('?')[0];
    if (handle) {
      const jsonUrl = `${parsedUrl.origin}/products/${handle}.json`;
      try {
        let data = null;
        const res = await fetch(jsonUrl, {
          headers: { 'user-agent': UA, accept: 'application/json' }
        });
        if (res.ok) {
          data = await res.json();
        } else if (res.status === 429 || res.status === 403) {
          data = await exclusive(async () => {
            const mainPage = await openBrowser(false);
            const tab = await mainPage.context().newPage();
            try {
              const r = await tab.goto(jsonUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
              if (!r || !r.ok()) return null;
              return JSON.parse(await r.text());
            } finally {
              await tab.close().catch(() => {});
            }
          });
        }
        const prod = data?.product;
        if (prod) {
          const variants = prod.variants || [];
          const liveVariant = variants.find(v => v.available) || variants[0];
          const price = roundMoney(liveVariant?.price);
          const mrp = Math.max(price, roundMoney(liveVariant?.compare_at_price));
          const storeId = allSources.find(s => s.baseUrl && new URL(s.baseUrl).hostname.replace(/^www\./, '') === hostname)?.id || hostname.split('.')[0];
          const storeName = allSources.find(s => s.id === storeId)?.name || hostname;
          return {
            id: String(prod.id || handle),
            name: prod.title,
            price: price || roundMoney(fallbackItem?.currentPrice),
            mrp: mrp || price || roundMoney(fallbackItem?.usualPrice),
            image: prod.image?.src || prod.images?.[0]?.src || '',
            store: storeId,
            storeName,
            inStock: variants.some(v => v.available),
            url: `${parsedUrl.origin}/products/${handle}`
          };
        }
      } catch {}
    }
  }

  // 3. Amazon product links (amazon.in)
  const asinMatch = cleanUrl.match(/(?:\/dp\/|\/gp\/product\/|\/d\/)([A-Z0-9]{10})/i);
  if (hostname.includes('amazon') && asinMatch) {
    const asin = asinMatch[1].toUpperCase();
    const found = results.amazon?.products?.find(p => p.id.toUpperCase() === asin || p.url?.toUpperCase().includes(asin));
    if (found) {
      return {
        id: found.id,
        name: found.name,
        price: roundMoney(found.price),
        mrp: roundMoney(found.mrp || found.price),
        image: found.image,
        store: 'amazon',
        storeName: 'Amazon',
        inStock: found.inStock,
        url: `https://www.amazon.in/dp/${asin}`
      };
    }

    // 3a. Fast direct HTTP extraction (no browser collision)
    try {
      const direct = await fetchAmazonProductDirect(asin);
      if (direct && direct.title && (direct.price > 0 || fallbackItem?.currentPrice)) {
        const finalPrice = direct.price > 0 ? direct.price : roundMoney(fallbackItem.currentPrice);
        return {
          id: asin,
          name: direct.title,
          price: finalPrice,
          mrp: Math.max(finalPrice, direct.mrp || finalPrice),
          image: direct.image || fallbackItem?.image || '',
          store: 'amazon',
          storeName: 'Amazon',
          inStock: direct.price > 0 ? direct.inStock : false,
          url: `https://www.amazon.in/dp/${asin}`
        };
      }
    } catch {}

    // 3b. Serialized Playwright fallback using an isolated tab inside exclusive()
    try {
      const scraped = await exclusive(async () => {
        const mainPage = await openBrowser(false);
        const tempPage = await mainPage.context().newPage();
        try {
          await tempPage.goto(`https://www.amazon.in/dp/${asin}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
          return await tempPage.evaluate(() => {
            const num = (t) => Number(String(t || '').replace(/[^0-9.]/g, ''));
            const titleEl = document.querySelector('#productTitle') || document.querySelector('h1');
            const priceEl = document.querySelector('.a-price:not(.a-text-price) .a-offscreen')
              || document.querySelector('.priceToPay .a-offscreen')
              || document.querySelector('#priceblock_ourprice')
              || document.querySelector('#priceblock_dealprice')
              || document.querySelector('.corePrice_feature_div .a-offscreen')
              || document.querySelector('.a-price .a-offscreen');
            const mrpEl = document.querySelector('.a-price.a-text-price .a-offscreen')
              || document.querySelector('#listPrice')
              || document.querySelector('.basisPrice .a-offscreen');
            const imgEl = document.querySelector('#landingImage') || document.querySelector('#imgBlkFront') || document.querySelector('img[data-old-hires]');
            const availText = document.querySelector('#availability')?.innerText || '';
            const title = (titleEl?.textContent || '').trim();
            const price = num(priceEl?.textContent);
            const mrp = num(mrpEl?.textContent) || price;
            const inStock = price > 0 && !/currently unavailable|out of stock/i.test(availText);
            const image = imgEl?.getAttribute('data-old-hires') || imgEl?.getAttribute('src') || '';
            return { title, price, mrp, image, inStock };
          });
        } finally {
          await tempPage.close().catch(() => {});
        }
      });
      if (scraped?.title && (scraped.price > 0 || fallbackItem?.currentPrice)) {
        const finalPrice = scraped.price > 0 ? roundMoney(scraped.price) : roundMoney(fallbackItem.currentPrice);
        return {
          id: asin,
          name: scraped.title,
          price: finalPrice,
          mrp: Math.max(finalPrice, roundMoney(scraped.mrp)),
          image: scraped.image || fallbackItem?.image || '',
          store: 'amazon',
          storeName: 'Amazon',
          inStock: scraped.price > 0 ? scraped.inStock : false,
          url: `https://www.amazon.in/dp/${asin}`
        };
      }
    } catch {}
  }

  // 4. Blinkit product links (blinkit.com/prn/.../prid/12345)
  const pridMatch = cleanUrl.match(/prid\/(\d+)/i);
  if (hostname.includes('blinkit') && pridMatch) {
    const prid = pridMatch[1];
    for (const loc of db.locations) {
      const p = results[loc.id]?.products?.find(x => String(x.id) === prid);
      if (p) {
        return {
          id: p.id,
          name: p.name,
          price: roundMoney(p.price),
          mrp: roundMoney(p.mrp || p.price),
          image: p.image,
          store: 'blinkit',
          storeName: 'Blinkit',
          inStock: p.inStock,
          url: p.url
        };
      }
    }
  }

  // 5. Generic Web Page extraction (First try fast HTTP fetch, then serialized Playwright)
  try {
    const res = await fetch(cleanUrl, {
      headers: { 'user-agent': UA, 'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    });
    if (res.ok) {
      const html = await res.text();
      const ogTitle = decodeHtmlEntities(
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
        || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
        || ''
      );
      const ogImg = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
      let price = parseNum(
        html.match(/<meta[^>]+property=["'](?:og|product):price:amount["'][^>]+content=["']([^"']+)["']/i)?.[1]
      );
      if (!price) {
        const ldMatches = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
        for (const m of ldMatches) {
          try {
            const data = JSON.parse(m[1]);
            const offers = data.offers || data['@graph']?.find(x => x.offers)?.offers;
            const pVal = Array.isArray(offers) ? offers[0]?.price : (offers?.price || offers?.lowPrice);
            if (pVal) { price = parseNum(pVal); if (price) break; }
          } catch {}
        }
      }
      if (ogTitle && price > 0) {
        const storeId = allSources.find(s => hostname.includes(s.id))?.id || hostname.split('.')[0];
        const storeName = allSources.find(s => s.id === storeId)?.name || (storeId.charAt(0).toUpperCase() + storeId.slice(1));
        const inStock = !/out of stock|sold out|currently unavailable/i.test(html);
        return {
          id: squash(cleanUrl).slice(-12),
          name: ogTitle,
          price,
          mrp: price,
          image: ogImg || fallbackItem?.image || '',
          store: storeId,
          storeName,
          inStock,
          url: cleanUrl
        };
      }
    }
  } catch {}

  try {
    const meta = await exclusive(async () => {
      const mainPage = await openBrowser(false);
      const tempPage = await mainPage.context().newPage();
      try {
        await tempPage.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        return await tempPage.evaluate(() => {
          const num = (t) => Number(String(t || '').replace(/[^0-9.]/g, ''));
          const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || document.querySelector('h1')?.textContent || document.querySelector('title')?.textContent || '';
          const ogImg = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || document.querySelector('img')?.getAttribute('src') || '';
          let price = 0, mrp = 0;
          const ogPrice = document.querySelector('meta[property="og:price:amount"]')?.getAttribute('content') || document.querySelector('meta[property="product:price:amount"]')?.getAttribute('content');
          if (ogPrice) price = num(ogPrice);

          if (!price) {
            for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
              try {
                const data = JSON.parse(s.textContent);
                const offers = data.offers || data['@graph']?.find(x => x.offers)?.offers;
                const pVal = Array.isArray(offers) ? offers[0]?.price : offers?.price || offers?.lowPrice;
                if (pVal) { price = num(pVal); break; }
              } catch {}
            }
          }

          if (!price) {
            const pEl = document.querySelector('.price, .product-price, .final-price, [data-price], .current-price, .sale-price');
            if (pEl) price = num(pEl.textContent);
          }

          const inStock = !/out of stock|sold out|unavailable/i.test(document.body.innerText);
          return { title: ogTitle.trim(), price, mrp: mrp || price, image: ogImg, inStock };
        });
      } finally {
        await tempPage.close().catch(() => {});
      }
    });

    if (meta?.title && (meta.price > 0 || fallbackItem?.currentPrice)) {
      const finalPrice = meta.price > 0 ? roundMoney(meta.price) : roundMoney(fallbackItem.currentPrice);
      const storeId = allSources.find(s => hostname.includes(s.id))?.id || hostname.split('.')[0];
      const storeName = allSources.find(s => s.id === storeId)?.name || (storeId.charAt(0).toUpperCase() + storeId.slice(1));
      return {
        id: squash(cleanUrl).slice(-12),
        name: meta.title,
        price: finalPrice,
        mrp: Math.max(finalPrice, roundMoney(meta.mrp)),
        image: meta.image || fallbackItem?.image || '',
        store: storeId,
        storeName,
        inStock: meta.price > 0 ? meta.inStock : false,
        url: cleanUrl
      };
    }
  } catch {}

  throw new Error('Could not extract product price from that link. Make sure the link leads directly to a product page.');
}

async function checkPriceTrackerItem(item) {
  try {
    const fresh = await resolveProductPrice(item.url, item);
    if (fresh.price > 0) item.currentPrice = roundMoney(fresh.price);
    item.name = fresh.name || item.name;
    if (fresh.image) item.image = fresh.image;
    item.inStock = fresh.inStock;
    item.lastChecked = Date.now();
    item.store = fresh.store || item.store;
    item.storeName = fresh.storeName || item.storeName;
    delete item.lastError;

    item.history = item.history || [];
    const lastPoint = item.history[item.history.length - 1];
    if (item.currentPrice > 0 && (!lastPoint || lastPoint.price !== item.currentPrice || Date.now() - lastPoint.time > 6 * 3600 * 1000)) {
      item.history.push({ price: item.currentPrice, time: Date.now() });
      if (item.history.length > 40) item.history = item.history.slice(-40);
    }

    recomputeTrackerMetrics(item);

    if (item.hasDropped) {
      if (item.lastNotifiedPrice === undefined || item.currentPrice < item.lastNotifiedPrice) {
        item.lastNotifiedPrice = item.currentPrice;
        note(`📉 Price drop on ${item.storeName || item.store}: ${item.name} fell to ₹${item.currentPrice} (was ₹${item.usualPrice}, -${item.dropPercent}%)`);
        addAlert({
          type: 'price_drop',
          productId: item.id,
          name: item.name,
          image: item.image || '',
          url: item.url,
          store: item.store,
          storeName: item.storeName || item.store,
          currentPrice: item.currentPrice,
          previousPrice: item.usualPrice,
          dropAmount: item.dropAmount,
          dropPercent: item.dropPercent,
          targetPrice: item.targetPrice,
          targetReached: item.targetReached
        });
      }
    } else if (item.currentPrice >= item.usualPrice) {
      item.lastNotifiedPrice = undefined;
    }
    return item;
  } catch (err) {
    item.lastError = brief(err);
    item.lastChecked = Date.now();
    return item;
  }
}

async function checkAllPriceTrackers() {
  if (!db.priceTrackers || !db.priceTrackers.length) return;
  for (const item of db.priceTrackers) {
    await checkPriceTrackerItem(item);
  }
  save();
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'public')));
const api = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => res.status(400).json({ error: e.message }));

app.get('/api/state', (_, res) => {
  const sourcesArr = allSources.map(s => ({
    ...s,
    enabled: db.sources[s.id].enabled,
    intervalSec: db.sources[s.id].intervalSec,
    checking: sState[s.id].checking,
    lastRun: sState[s.id].lastRun,
    nextRun: sState[s.id].nextRun,
    error: results[s.id]?.error || null
  }));
  res.json({
    ...db, results, log, sourcesArr, headed,
    carted: [...carted.keys()],
    fcRapid: fcRapidSnapshot(),
  });
});

app.post('/api/settings', api((req, res) => {
  const { intervalSec, autoCart, query } = req.body;
  if (intervalSec !== undefined) {
    if (!(+intervalSec >= 30)) throw new Error(`Interval must be at least 30 seconds`);
    db.sources.blinkit.intervalSec = Math.round(+intervalSec);
  }
  if (autoCart !== undefined) db.settings.autoCart = !!autoCart;
  if (query !== undefined && String(query).trim()) db.settings.query = String(query).trim();
  save(); 
  if (!sState.blinkit.checking && intervalSec !== undefined) scheduleSource(allSources.find(s=>s.id==='blinkit')); 
  res.json(db.settings);
}));

app.post('/api/sources/:id/settings', api((req, res) => {
  const { enabled, intervalSec } = req.body;
  const src = db.sources[req.params.id];
  if (!src) throw new Error("Unknown source");
  if (enabled !== undefined) src.enabled = !!enabled;
  if (intervalSec !== undefined) src.intervalSec = Math.max(30, Math.round(+intervalSec));
  save();
  const srcObj = allSources.find(s => s.id === req.params.id);
  if (!sState[srcObj.id].checking) scheduleSource(srcObj);
  res.json(src);
}));

app.post('/api/sources/:id/check', api((req, res) => {
  const srcObj = allSources.find(s => s.id === req.params.id);
  if (!srcObj) throw new Error("Unknown source");
  checkSource(srcObj);
  res.json({ ok: true });
}));

app.post('/api/firstcry/rapid', api((req, res) => {
  const { enabled, intervalSec, models, productIds } = req.body || {};
  if (intervalSec !== undefined) {
    const sec = Math.round(Number(intervalSec));
    if (!Number.isFinite(sec) || sec < 10) throw new Error('Rapid poll interval must be at least 10 seconds');
    db.firstcryRapid.intervalSec = Math.min(300, sec);
  }
  if (Array.isArray(models)) {
    const clean = [...new Set(models.map(m => String(m || '').trim()).filter(Boolean))];
    db.firstcryRapid.models = clean;
    fcRapid.alertedIds.clear();
  }
  if (Array.isArray(productIds)) {
    const cleanIds = [...new Set(productIds.map(x => String(x || '').trim()).filter(Boolean))];
    db.firstcryRapid.productIds = cleanIds;
    fcRapid.alertedIds.clear();
  }
  save();

  if (enabled !== undefined) {
    const nextEnabled = !!enabled;
    if (nextEnabled && !fcRapid.enabled) {
      fcRapid.enabled = true;
      fcRapid.backoff = 1;
      fcRapid.rateLimited = false;
      fcRapid.lastError = null;
      fcRapid.alertedIds.clear();
      const selCount = db.firstcryRapid.models.length + db.firstcryRapid.productIds.length;
      note(`⚡ FirstCry Rapid Poll ENABLED (every ${db.firstcryRapid.intervalSec}s · ${selCount ? selCount + ' selected target(s)' : 'all restocks'})`);
      runFirstCryRapidPoll();
    } else if (!nextEnabled && fcRapid.enabled) {
      fcRapid.enabled = false;
      clearTimeout(fcRapid.timer);
      fcRapid.nextRun = null;
      note('⏹ FirstCry Rapid Poll disabled');
    }
  } else if (fcRapid.enabled && !fcRapid.checking) {
    scheduleFirstCryRapid();
  }

  res.json(fcRapidSnapshot());
}));

app.post('/api/firstcry/rapid/clear-hits', api((_, res) => {
  fcRapid.hits = [];
  fcRapid.alertedIds.clear();
  res.json(fcRapidSnapshot());
}));

app.post('/api/locations', api(async (req, res) => {
  const place = String(req.body.place || '');
  const p = await resolvePlace(place);
  const name = String(req.body.name || '').trim() || (/^\d{6}$/.test(place.trim()) ? place.trim() : p.label.split(',').slice(0, 2).join(','));
  db.locations.push({ id: uid(), name, lat: p.lat, lon: p.lon, label: p.label });
  save(); res.json(db.locations);
  const blinkit = allSources.find(s => s.id === 'blinkit');
  if (db.sources.blinkit.enabled) checkSource(blinkit);
}));

app.delete('/api/locations/:id', (req, res) => {
  db.locations = db.locations.filter(l => l.id !== req.params.id); delete results[req.params.id]; save(); res.json(db.locations);
});

app.post('/api/models', api((req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) throw new Error('Enter a model name');
  if (!db.models.some(m => m.text.toLowerCase() === text.toLowerCase())) db.models.push({ id: uid(), text });
  for (const r of Object.values(results)) for (const p of r.products || []) p.watched = watchedBy(p);
  save(); res.json(db.models);
}));

app.delete('/api/models/:id', (req, res) => {
  db.models = db.models.filter(m => m.id !== req.params.id);
  for (const r of Object.values(results)) for (const p of r.products || []) p.watched = watchedBy(p);
  save(); res.json(db.models);
});

app.post('/api/check', (_, res) => { checkAll(); checkAllPriceTrackers(); res.json({ ok: true }); });

app.get('/api/price-trackers', api((req, res) => {
  res.json(db.priceTrackers || []);
}));

app.post('/api/price-trackers', api(async (req, res) => {
  const { url, targetPrice, name } = req.body;
  if (!url) throw new Error('Product link is required');
  let parsedUrl;
  try {
    parsedUrl = new URL(url.trim().startsWith('http') ? url.trim() : `https://${url.trim()}`);
  } catch {
    throw new Error('Please enter a valid URL');
  }
  const cleanUrl = parsedUrl.href;

  db.priceTrackers = db.priceTrackers || [];
  let existing = db.priceTrackers.find(t => sameProductUrl(t.url, cleanUrl));
  if (existing) {
    if (targetPrice !== undefined) existing.targetPrice = targetPrice ? roundMoney(targetPrice) : null;
    if (name) existing.name = String(name).trim();
    await checkPriceTrackerItem(existing);
    save();
    return res.json(existing);
  }

  const prod = await resolveProductPrice(cleanUrl);
  const now = Date.now();
  const initialUsual = roundMoney(Math.max(prod.price, prod.mrp || prod.price));
  const newItem = recomputeTrackerMetrics({
    id: uid(),
    url: prod.url || cleanUrl,
    name: (name && String(name).trim()) || prod.name,
    image: prod.image,
    store: prod.store,
    storeName: prod.storeName,
    currentPrice: roundMoney(prod.price),
    initialPrice: initialUsual,
    lowestPrice: roundMoney(prod.price),
    usualPrice: initialUsual,
    targetPrice: targetPrice ? roundMoney(targetPrice) : null,
    inStock: prod.inStock,
    hasDropped: false,
    dropAmount: 0,
    dropPercent: 0,
    history: [{ price: roundMoney(prod.price), time: now }],
    lastChecked: now,
    createdAt: now
  });

  db.priceTrackers.unshift(newItem);
  save();
  note(`📌 Added to price tracker: ${newItem.name} (₹${newItem.currentPrice}) on ${newItem.storeName}`);
  res.json(newItem);
}));

app.patch('/api/price-trackers/:id', api((req, res) => {
  const item = (db.priceTrackers || []).find(t => t.id === req.params.id);
  if (!item) throw new Error('Tracker not found');
  if (req.body.targetPrice !== undefined) {
    const tp = Number(req.body.targetPrice);
    item.targetPrice = Number.isFinite(tp) && tp > 0 ? roundMoney(tp) : null;
  }
  if (req.body.name !== undefined && String(req.body.name).trim()) {
    item.name = String(req.body.name).trim();
  }
  recomputeTrackerMetrics(item);
  save();
  res.json(item);
}));

app.delete('/api/price-trackers/:id', api((req, res) => {
  db.priceTrackers = (db.priceTrackers || []).filter(t => t.id !== req.params.id);
  save();
  res.json({ ok: true });
}));

app.post('/api/price-trackers/:id/check', api(async (req, res) => {
  const item = (db.priceTrackers || []).find(t => t.id === req.params.id);
  if (!item) throw new Error('Tracker not found');
  await checkPriceTrackerItem(item);
  save();
  res.json(item);
}));

app.post('/api/price-trackers/check-all', api(async (req, res) => {
  await checkAllPriceTrackers();
  res.json({ ok: true, count: (db.priceTrackers || []).length });
}));

app.get('/api/alerts', api((req, res) => {
  res.json(db.alerts || []);
}));

app.post('/api/alerts/mark-read', api((req, res) => {
  const { id } = req.body || {};
  if (id) {
    const a = (db.alerts || []).find(x => x.id === id);
    if (a) a.read = true;
  } else {
    for (const a of db.alerts || []) a.read = true;
  }
  save();
  res.json({ ok: true, alerts: db.alerts || [] });
}));

app.delete('/api/alerts/:id', api((req, res) => {
  db.alerts = (db.alerts || []).filter(a => a.id !== req.params.id);
  save();
  res.json({ ok: true });
}));

app.delete('/api/alerts', api((req, res) => {
  db.alerts = [];
  save();
  res.json({ ok: true });
}));

app.post('/api/cart', api(async (req, res) => {
  const loc = db.locations.find(l => l.id === req.body.locationId);
  const pr = results[req.body.locationId]?.products?.find(p => p.id === req.body.productId);
  if (!loc || !pr) throw new Error('Unknown product or location (auto-cart is only for Blinkit)');
  await exclusive(() => addToCart(loc, pr));
  carted.set(`${loc.id}:${pr.id}`, Date.now());
  res.json({ ok: true });
}));

app.post('/api/browser/show', api(async (_, res) => {
  await exclusive(async () => { const p = await openBrowser(true); await p.bringToFront(); });
  res.json({ ok: true });
}));
app.post('/api/browser/cart', api(async (_, res) => {
  await exclusive(async () => { const p = await openBrowser(true); await p.goto('https://blinkit.com/'); await p.bringToFront();
    await p.getByText(/my cart|\d+ items?/i).first().click({ timeout: 5000 }).catch(() => {}); });
  res.json({ ok: true });
}));
app.post('/api/browser/hide', api(async (_, res) => { await exclusive(() => openBrowser(false)); res.json({ ok: true }); }));

const server = app.listen(PORT, () => {
  console.log(`Dashboard: http://localhost:${PORT}`);
  checkAll();
  setTimeout(checkAllPriceTrackers, 5000);
  setInterval(checkAllPriceTrackers, 20 * 60 * 1000);
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy — is the watcher already running?` : e); process.exit(1); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await closeBrowser(); process.exit(0); });
