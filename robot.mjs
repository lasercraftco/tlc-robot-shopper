// Robot shopper — walks real products from the storefront page through the
// Design Center to the cart and into Shopify checkout (never pays), on a
// laptop (Chromium) and a phone (WebKit = Safari's engine by default; see
// profiles.mjs for the other phone profiles). Checks price
// agreement at every hop. Scenario rotation covers file types, entry paths
// and 2-sided designs across runs without making any single run longer.
import { chromium, webkit } from 'playwright';
import fs from 'node:fs';
import { DEVICE_PROFILES, parseDevices, parseMode, productSubset } from './profiles.mjs';
import { cartWidth, consentCheckout, editRoundTrip, fieldSize, quantityTaps, runChecks, tapTargets } from './mobile-checks.mjs';

// Point at a Vercel preview build to test a change BEFORE it reaches
// customers (ROBOT_DC_BASE + ROBOT_BYPASS, set by design-center's CI).
const DC = (process.env.ROBOT_DC_BASE || 'https://design.thelasercraft.co').replace(/\/$/, '');
const BYPASS = process.env.ROBOT_BYPASS || '';
const STORE = 'https://www.thelasercraft.co';
const TOKEN = process.env.ROBOT_TOKEN || '';
console.log(`robot cookie: ${TOKEN ? 'set (' + TOKEN.length + ' chars)' : 'MISSING — designs will not be tagged or cleaned up'}`);
// Without the cookie every design this run saves lands in production as a
// real customer design and is never cleaned up. Refuse rather than pollute.
// ROBOT_DRY=1 writes nothing (no upload, design or cart), so needs no cookie.
const DRY = process.env.ROBOT_DRY === '1';
const MOBILE = parseMode(process.env.ROBOT_MOBILE_CHECKS);   // off | warn | enforce
if (!TOKEN && !DRY && process.env.ROBOT_ALLOW_UNTAGGED !== '1') {
  console.error('ROBOT_TOKEN is not set; refusing to run (set ROBOT_ALLOW_UNTAGGED=1 to override).');
  process.exit(2);
}
const SET = process.env.ROBOT_SET || 'core';           // core | full
const ONLY = process.env.ROBOT_ONLY ? process.env.ROBOT_ONLY.split(',') : null;
const OUT = process.env.ROBOT_OUT || 'out';
const CHECKOUT = process.env.ROBOT_CHECKOUT !== '0';
const RUN_INDEX = Number(process.env.ROBOT_RUN_INDEX ?? Math.floor(Date.now() / (30 * 60 * 1000)));
const DEVICES = parseDevices(process.env.ROBOT_DEVICES || 'phone,laptop', RUN_INDEX);
const here = (f) => new URL(`./${f}`, import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });

const catalog = JSON.parse(fs.readFileSync(here('products.json')));
const products = catalog
  .filter((p) => (ONLY ? ONLY.includes(p.type) : SET === 'full' || p.core));

// Rotation: each run, each product+device gets a different scenario. Over
// 8 runs (4 hours) every product sees every scenario on both devices. (With
// rotating phone profiles each device+scenario pair takes 32 runs.)
const SCENARIOS = [
  { entry: 'page',   file: 'art.png' },
  { entry: 'direct', file: 'art.jpg' },
  { entry: 'page',   file: 'art.heic' },
  { entry: 'direct', file: 'art.pdf' },
  { entry: 'page',   file: 'art.jpg', sides: 2 },
  { entry: 'direct', file: 'art.png', sides: 2 },
  { entry: 'page',   file: 'art.pdf' },
  { entry: 'direct', file: 'art.heic' },
];
const pickScenario = (pi, dev) => {
  const { isPhone } = DEVICE_PROFILES[dev];
  const sc = process.env.ROBOT_SCENARIO ? SCENARIOS[Number(process.env.ROBOT_SCENARIO)]
    : SCENARIOS[(RUN_INDEX + pi * 3 + (isPhone ? 1 : 0)) % SCENARIOS.length];
  // 2-sided runs on the laptop only: on the phone the sides toggle sits in a
  // collapsible sheet the robot can't drive reliably, and a half-done 2-sided
  // setup reads as a false outage.
  return isPhone && sc.sides === 2 ? { ...sc, sides: 1 } : sc;
};

// Only our own sites + what they need to render. Every ad/analytics pixel,
// session replay and error reporter is blocked so the robot never counts as a
// shopper anywhere; first-party tracking endpoints are blocked by path.
const ALLOW_HOSTS = [/(^|\.)thelasercraft\.co$/, /\.supabase\.co$/, /(^|\.)shopify\.com$/, /\.myshopify\.com$/,
  /(^|\.)shopifycdn\.com$/, /(^|\.)shopifycloud\.com$/, /fonts\.(googleapis|gstatic)\.com$/, /(^|\.)vercel\.(app|com)$/,
  /cdn\.jsdelivr\.net$/, /unpkg\.com$/, /cdnjs\.cloudflare\.com$/, /challenges\.cloudflare\.com$/, /(^|\.)shop\.app$/];
const BLOCK_PATHS = /\/api\/(funnel|meta-capi|analytics|track|events|clientlog)|\/_vercel\/(insights|speed-insights)|\/monitoring|\/ingest|\/monorail|\/web-pixels|\/\.well-known\/shopify\/monorail|\/api\/collect|\/v1\/produce/;

const money = (s) => { const m = String(s).replace(/,/g, '').match(/\$\s?(\d+(?:\.\d{2})?)/); return m ? Math.round(parseFloat(m[1]) * 100) : null; };
const allMoney = (s) => [...String(s).replace(/,/g, '').matchAll(/\$\s?(\d+\.\d{2})/g)].map((m) => Math.round(parseFloat(m[1]) * 100));

// Uploads can raise REQUIRED choices that lock the buy button until answered —
// shoppers must answer them too. Contour products: how to cut a solid-background
// photo. Engraved products (DC #493): engrave just the artwork or the whole
// rectangle. The robot always picks "keep as-is". Detection is async, so poll
// until the button unlocks instead of a one-shot wait.
const REQUIRED_CHOICES = ['contour-bg-keep', 'engrave-bg-keep'];
async function answerRequiredChoices(page, cta, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const id of REQUIRED_CHOICES) {
      const b = page.locator(`[data-testid=${id}]`).first();
      if (await b.isVisible().catch(() => false)) await b.click({ timeout: 5000 }).catch(() => {});
    }
    if (await cta.isEnabled().catch(() => false)) return;
    await page.waitForTimeout(500);
  }
  const pending = [];
  for (const id of ['contour-bg-decision', 'engrave-bg-decision']) if (await page.locator(`[data-testid=${id}]`).first().isVisible().catch(() => false)) pending.push(id);
  throw new Error(`buy button still locked after ${timeout / 1000}s${pending.length ? ` (unanswered: ${pending.join(', ')})` : ''}`);
}

function dcUrl(p) {
  const q = new URLSearchParams({ source: 'shopify', variant: p.style, lock: '1', variantId: p.vid, qty: String(p.qty),
    returnUrl: `${STORE}/cart/design-return` });
  if (p.color) q.set('color', p.color);
  return `${DC}/design/${p.type}?${q}`;
}

async function enterFromPage(page, p) {
  const r = await page.goto(STORE + p.page, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (!r || r.status() >= 400) throw new Error(`storefront page HTTP ${r?.status()}`);
  await page.waitForTimeout(2500);
  const re = new RegExp(p.cta || '^\\s*(start designing|design (your|yours|now)|start your design|customize|personalize)', 'i');
  const cands = page.locator('a,button').filter({ hasText: re });
  const n = await cands.count();
  for (let i = n - 1; i >= 0; i--) {
    const c = cands.nth(i);
    if (!(await c.isVisible().catch(() => false))) continue;
    // A link that merely starts with "Personalize…" (a blog post, a guide) is
    // not the design button: clicking it leaves the page and hides the real one.
    const href = await c.getAttribute('href').catch(() => null);
    if (href && !/design\.thelasercraft\.co|\/design\/|dc-handoff|^#/.test(href)) continue;
    await c.scrollIntoViewIfNeeded().catch(() => {});
    await Promise.all([page.waitForURL(/design\.thelasercraft\.co/, { timeout: 10000 }), c.click()]).catch(() => {});
    if (page.url().includes('design.thelasercraft.co')) return;
  }
  throw new Error(`no working "design" button on ${p.page}`);
}

// A Shopify checkout page, not an error page or a bounce back to the cart.
const CHECKOUT_ERROR = /something went wrong|there was a problem|out of stock|no longer available|this (invoice|checkout) (is|has) (expired|no longer)|page not found/i;
async function assertCheckoutPage(page) {
  if (!/\/checkouts?\//.test(new URL(page.url()).pathname)) throw new Error(`not a checkout URL: ${page.url().replace(/[?#].*/, '').slice(0, 120)}`);
  const text = await page.locator('body').innerText().catch(() => '');
  const err = text.match(CHECKOUT_ERROR);
  if (err) throw new Error(`checkout error: ${text.slice(err.index, err.index + 120).split('\n')[0]}`);
  if (!/(contact|delivery|shipping|payment|pay now|order summary|express checkout)/i.test(text)) {
    throw new Error('checkout URL loaded but the page has no checkout form');
  }
}

// Daily (nightly full run, or ROBOT_BULK_QUOTE=1): the internal test bulk
// quote BQ-ROBOTPAY. POST its /pay link exactly as the customer's "Check out
// now" button does — for that quote the server re-runs the catalogue rebuild
// + Shopify draftOrderUpdate every time, which fails if any variant id has
// gone stale (Sep 18: ~29 failed pays) — then load the Shopify invoice
// checkout it redirects to. Never pays. The quote has no email on it, so
// nothing about this check can reach a customer.
const BQ_TOKEN = process.env.ROBOT_BULK_QUOTE_TOKEN || '';
const BULK_QUOTE = !!BQ_TOKEN && (process.env.ROBOT_BULK_QUOTE === '1' || (SET === 'full' && !ONLY));
async function bulkQuotePayOnce(browsers) {
  const res = { product: 'bulk-quote-pay', device: 'laptop', scenario: { entry: 'pay', file: 'BQ-ROBOTPAY' }, ok: false, step: '', detail: '', ms: 0, prices: {}, daily: true };
  const t0 = Date.now();
  let step = 'POST /pay';
  const ctx = await browsers.chromium.newContext({ viewport: { width: 1366, height: 768 } });
  try {
    const r = await fetch(`${STORE}/api/bulk-quote/${encodeURIComponent(BQ_TOKEN)}/pay`, {
      method: 'POST', redirect: 'manual', headers: { 'user-agent': 'tlc-robot-shopper/1.0 (bot; synthetic monitor)' },
    });
    const loc = r.headers.get('location') || '';
    if (r.status !== 303 || !loc) throw new Error(`pay returned HTTP ${r.status}${loc ? ` → ${loc.slice(0, 120)}` : ''}`);
    if (/payError=([^&]+)/.test(loc)) throw new Error(`pay refused: payError=${loc.match(/payError=([^&]+)/)[1]} (stale variant ids / Shopify draft error — see Vercel logs for bulk-quote-convert)`);
    if (/\/bulk-orders\?/.test(loc)) throw new Error(`pay bounced to the quote page: ${loc.replace(/quote=[^&]+/, 'quote=…').slice(0, 120)}`);
    step = 'invoice → Shopify checkout loads';
    await ctx.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
      if (!ALLOW_HOSTS.some((re) => re.test(u.hostname)) || BLOCK_PATHS.test(u.pathname)) return route.abort();
      return route.continue();
    });
    const page = await ctx.newPage();
    const resp = await page.goto(loc, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (!resp || resp.status() !== 200) throw new Error(`invoice checkout HTTP ${resp?.status()}`);
    await page.waitForTimeout(3000);
    await assertCheckoutPage(page);
    const amounts = allMoney(await page.locator('body').innerText());
    res.prices.checkout = amounts.length ? Math.max(...amounts) : null;
    if (res.prices.checkout === 0) throw new Error('invoice checkout total is $0.00');
    res.ok = true;
  } catch (e) {
    res.step = step;
    res.detail = String(e.message || e).split('\n')[0].slice(0, 300);
    const pages = ctx.pages();
    if (pages.length) await pages[0].screenshot({ path: `${OUT}/bulk-quote-pay.png` }).catch(() => {});
  }
  res.ms = Date.now() - t0;
  await ctx.close();
  return res;
}
async function bulkQuotePay(browsers) {
  const first = await bulkQuotePayOnce(browsers);
  if (first.ok) return first;
  const second = await bulkQuotePayOnce(browsers);
  if (second.ok) return { ...second, flaky: `${first.step}: ${first.detail}` };
  return second;
}

// Every context the robot shops in: device profile, the robot cookie, and the
// analytics block.
async function newShopperContext(browsers, profile) {
  const ctx = await browsers[profile.engine].newContext(profile.contextOptions);
  const dcHost = new URL(DC).hostname;
  // The cookie must go to whichever Design Center this run is shopping. It was
  // pinned to design.thelasercraft.co, so preview runs (ROBOT_DC_BASE = a
  // vercel.app URL) never sent it: their designs were saved untagged, skipped
  // by robot-cleanup, and counted as real customer designs (~2,800 rows
  // Sep 18 - Oct 13, which broke the admin design-volume alarm).
  if (TOKEN) await ctx.addCookies([{ name: 'tlc_robot', value: TOKEN, domain: dcHost, path: '/', secure: true, sameSite: 'Lax' }]);
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
    if (!ALLOW_HOSTS.some((re) => re.test(u.hostname)) || BLOCK_PATHS.test(u.pathname)) return route.abort();
    // Vercel preview builds sit behind login; this header is the official way past it.
    if (BYPASS && u.hostname === dcHost) {
      return route.continue({ headers: { ...route.request().headers(), 'x-vercel-protection-bypass': BYPASS, 'x-vercel-set-bypass-cookie': 'true' } });
    }
    return route.continue();
  });
  return ctx;
}

// Phone-only cart assertions (mobile-checks.mjs). Never throws; the caller
// decides from ROBOT_MOBILE_CHECKS whether a failure fails the run.
async function runMobileCartChecks(page, p, dev) {
  try {
    if (new URL(page.url()).pathname !== '/cart') await page.goto(`${STORE}/cart`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.getByRole('textbox', { name: 'Quantity', exact: true }).first().waitFor({ state: 'visible', timeout: 45000 });
  } catch (e) {
    return [{ id: 'open cart', ok: false, detail: `${dev}: could not reopen the cart: ${String(e.message || e).split('\n')[0].slice(0, 200)}` }];
  }
  const checks = [['cart width', () => cartWidth(page)], ['field size', () => fieldSize(page)], ['tap targets', () => tapTargets(page)], ['quantity taps', () => quantityTaps(page)]];
  // Framed photo ornaments only (or a products.json entry marked editRoundTrip).
  // Last: it leaves the cart. Preview runs skip it: the cart's edit link always
  // opens the production Design Center, which never got the robot cookie.
  if ((p.type === 'photo-ornaments' || p.editRoundTrip) && new URL(DC).hostname === 'design.thelasercraft.co') {
    checks.push(['edit round trip', () => editRoundTrip(page, { answerRequiredChoices })]);
  }
  return runChecks(dev, checks);
}

// Cookie banner vs sticky design bar, once per phone profile per run, in its
// own fresh context. Reads only: anything but GET/HEAD is aborted.
async function consentBarOnce(browsers, dev) {
  const res = { product: 'consent-bar', device: dev, scenario: { entry: 'page', file: 'no upload' }, ok: true, step: '', detail: '', ms: 0, prices: {} };
  const t0 = Date.now();
  const ctx = await newShopperContext(browsers, DEVICE_PROFILES[dev]);
  try {
    await ctx.route('**/*', (route) => (['GET', 'HEAD'].includes(route.request().method()) ? route.fallback() : route.abort()));
    await ctx.addCookies([{ name: '_tlc_gcr', value: '1', domain: '.thelasercraft.co', path: '/', secure: true, sameSite: 'Lax' }]);
    const page = await ctx.newPage();
    // Collections with their own sticky design bar; the first still listed wins.
    const paths = catalog.map((p) => p.page);
    const path = ['/collections/custom-journals', '/collections/engraved-luggage-tags', '/collections/poker-chips'].find((x) => paths.includes(x));
    res.mobile = await runChecks(dev, [['consent vs design bar', () => consentCheckout(page, path)]], 60000);
    const broken = res.mobile.filter((c) => !c.ok);
    if (broken.length) await page.screenshot({ path: `${OUT}/consent-bar-${dev}.png` }).catch(() => {});
    if (MOBILE === 'enforce' && broken.length) Object.assign(res, { ok: false, step: 'phone check: consent vs design bar', detail: broken[0].detail });
  } catch (e) {
    res.mobile = [{ id: 'consent vs design bar', ok: false, detail: `${dev}: ${String(e.message || e).split('\n')[0].slice(0, 260)}` }];
    if (MOBILE === 'enforce') Object.assign(res, { ok: false, step: 'phone check: consent vs design bar', detail: res.mobile[0].detail });
  }
  res.ms = Date.now() - t0;
  await ctx.close();
  return res;
}
async function consentBar(browsers, dev) {
  const first = await consentBarOnce(browsers, dev);
  if (first.ok) return first;
  const second = await consentBarOnce(browsers, dev);
  if (second.ok) return { ...second, flaky: `${first.step}: ${first.detail}` };
  return second;
}

async function runOne(browsers, p, pi, dev) {
  const sc = pickScenario(pi, dev);
  const t0 = Date.now();
  const res = { product: p.type, device: dev, scenario: sc, ok: false, step: '', detail: '', ms: 0, prices: {} };
  const profile = DEVICE_PROFILES[dev];
  const ctx = await newShopperContext(browsers, profile);
  const page = await ctx.newPage();
  const errors = [], bad = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  page.on('response', (r) => { try { const u = new URL(r.url()); if (r.status() >= 400 && /thelasercraft\.co|shopify/.test(u.hostname) && !BLOCK_PATHS.test(u.pathname) && !/private_access_tokens/.test(u.pathname)) bad.push(`${r.status()} ${r.request().method()} ${u.hostname}${u.pathname.slice(0, 70)}`); } catch {} });
  let step = 'open';
  try {
    if (sc.entry === 'page' && p.page && !BYPASS) { step = 'storefront page → design button'; await enterFromPage(page, p); }
    else { step = 'open design center'; const r = await page.goto(dcUrl(p), { waitUntil: 'domcontentloaded', timeout: 45000 }); if (!r || r.status() >= 400) throw new Error(`HTTP ${r?.status()}`); }
    res.entry = page.url().replace(/[?#].*/, '');
    step = 'load editor';
    const fileInput = page.locator('input[type=file]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 45000 });
    step = `upload ${sc.file}`;
    await fileInput.setInputFiles(here(sc.file));
    const cta = page.getByRole('button', { name: /(add (order )?to cart|approve|update cart)/i }).first();
    await cta.waitFor({ state: 'visible', timeout: 45000 });
    await answerRequiredChoices(page, cta);

    if (sc.sides === 2) {
      // Laptop: a failure here is a real failure. Phone: the sides toggle sits
      // in a collapsible sheet the robot can't always drive; if it can't, it
      // finishes the order 1-sided (the blank-side gate is then exercised).
      try {
        const two = page.getByRole('button', { name: /^2 sides?$/i }).first();
        // On the phone the sides toggle lives in the Setup sheet — open it only if needed.
        // The Setup rail button toggles the sheet, and the sheet may be open
        // but collapsed — try until the toggle is actually tappable.
        const tappable = async () => (await two.isVisible().catch(() => false)) && (await two.click({ trial: true, timeout: 1500 }).then(() => true).catch(() => false));
        if (profile.isPhone) {
          const setup = page.getByRole('button', { name: /^setup$/i }).first();
          for (let k = 0; k < 3 && !(await tappable()); k++) {
            const header = page.getByRole('button', { name: /^set(up|…|\.\.\.)?$/i }).filter({ hasNotText: /^setup$/i }).first();
            if (k === 1 && await header.count()) await header.click().catch(() => {});
            else if (await setup.count()) await setup.click().catch(() => {});
            await page.waitForTimeout(800);
          }
        }
        if (await tappable()) {
          step = '2-sided: switch to 2 sides';
          await two.click({ timeout: 15000 });
          const back = page.getByRole('button', { name: /^(side 2|back)$/i }).or(page.getByRole('tab', { name: /^(side 2|back)$/i })).first();
          await back.waitFor({ state: 'visible', timeout: 10000 });
          await back.click({ timeout: 10000 });
          step = '2-sided: upload back';
          await page.locator('input[type=file]').first().setInputFiles(here(sc.file));
          await page.waitForTimeout(2500);
          await answerRequiredChoices(page, cta);
          res.twoSided = true;
        } else res.twoSided = 'n/a';

      } catch (e) {
        if (!profile.isPhone) throw e;
        res.twoSided = 'skipped (phone sheet)';
      }
    }
    // The order-summary chip ("1 unit · 5 pieces · $129.85") is on every layout.
    const buyText = (await page.locator('body').innerText()).replace(/,/g, '');
    const chip = buyText.match(/\d+\s+units?\s*·[^$\n]*\$\s?(\d+\.\d{2})/i);
    res.prices.dc = chip ? Math.round(parseFloat(chip[1]) * 100) : null;

    step = 'add to cart';
    for (let attempt = 0; attempt < 3; attempt++) {
      // A required question can appear AFTER the button first unlocks: the
      // engrave question waits for the upload to decode, and on the iPhone
      // profile that lands a moment later (run 52063239042: the robot saw the
      // button live, moved on, and then sat 30s in front of "Pick what you
      // want engraved"). A shopper would see the question and answer it, so
      // give it a moment to show and answer again before every click.
      await page.waitForTimeout(1500);
      await answerRequiredChoices(page, cta);
      const tClick = Date.now();
      await cta.click();
      const outcome = await Promise.race([
        page.waitForURL((u) => u.hostname === 'www.thelasercraft.co', { timeout: 90000 }).then(() => 'left'),
        page.locator('[data-testid=editor-notice]').first().waitFor({ state: 'visible', timeout: 90000 }).then(() => 'notice'),
        page.locator('[data-testid=oob-confirm]').waitFor({ state: 'visible', timeout: 90000 }).then(() => 'oob'),
        page.locator('[data-testid=blank-side-confirm]').waitFor({ state: 'visible', timeout: 90000 }).then(() => 'blank'),
      ]).catch(() => 'timeout');
      if (outcome === 'left') { res.submitMs = Date.now() - tClick; break; }
      // DC blank-side gate (2 sides chosen, side 2 empty): answer it like a buyer would —
      // print 1 side when offered, else put the same design on both sides.
      if (outcome === 'blank') {
        const one = page.locator('[data-testid=blank-side-one]');
        const hasOne = (await one.count()) > 0;
        if (hasOne) await one.click(); else await page.locator('[data-testid=blank-side-mirror]').click();
        res.blankSide = hasOne ? 'answered: 1 side' : 'answered: mirror';
        continue;
      }
      // The designer's button reads "Add to cart anyway"; "Submit anyway" was its old name.
      if (outcome === 'oob') { await page.locator('[data-testid=oob-confirm]').getByRole('button', { name: /(submit|add to cart|update cart) anyway/i }).click(); continue; }
      if (outcome === 'notice') {
        const msg = (await page.locator('[data-testid=editor-notice]').first().innerText()).trim();
        if (/side 2 is blank/i.test(msg) && await page.getByRole('button', { name: /^1 side$/i }).count()) {
          await page.getByRole('button', { name: /^1 side$/i }).first().click(); continue;
        }
        throw new Error(`cart refused: ${msg.replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      throw new Error('tapped Add to cart, still on "Submitting" after 90s');
    }

    step = 'storefront cart';
    await page.waitForURL(/\/cart(\?|$|\/?$)/, { timeout: 60000 }).catch(() => {});
    const checkout = page.getByRole('button', { name: /check ?out/i }).or(page.getByRole('link', { name: /check ?out/i })).first();
    await checkout.waitFor({ state: 'visible', timeout: 45000 });
    const cartText = await page.locator('body').innerText();
    if (/your cart is empty/i.test(cartText)) throw new Error('landed on an empty cart');
    const sub = cartText.replace(/,/g, '').match(/subtotal[^$]{0,40}\$\s?(\d+\.\d{2})/i);
    res.prices.cart = sub ? Math.round(parseFloat(sub[1]) * 100) : null;
    step = 'price check (design center vs cart)';
    if (res.prices.dc != null && res.prices.cart != null && Math.abs(res.prices.dc - res.prices.cart) > 1) {
      throw new Error(`price mismatch: design center showed $${(res.prices.dc / 100).toFixed(2)}, cart subtotal $${(res.prices.cart / 100).toFixed(2)}`);
    }
    if (res.prices.cart === 0) throw new Error('cart subtotal is $0.00');

    if (CHECKOUT) {
      step = 'Shopify checkout loads';
      // The checkout document itself must answer 200 (redirect hops skipped),
      // not merely change the URL — a 4xx/5xx checkout page is still a URL.
      const coDoc = page.waitForResponse((r) => r.request().isNavigationRequest() && r.frame() === page.mainFrame()
        && /\/checkouts?\//.test(new URL(r.url()).pathname) && (r.status() < 300 || r.status() >= 400), { timeout: 45000 }).catch(() => null);
      await Promise.all([page.waitForURL(/checkouts?\//, { timeout: 45000 }), checkout.click()]);
      const coResp = await coDoc;
      if (!coResp) throw new Error('checkout URL reached but the checkout document never answered');
      if (coResp.status() !== 200) throw new Error(`checkout page HTTP ${coResp.status()}`);
      await page.waitForLoadState('domcontentloaded');
      await page.waitForTimeout(3000);
      await assertCheckoutPage(page);
      res.checkout = 'loaded';
      // Phones collapse the order summary and show only a total. Open it, then
      // WAIT for the "Subtotal" row: reading too early (or clicking the toggle
      // when the summary is already open, which closes it) left only the total
      // (subtotal + shipping), which the old check then misreported as a price
      // mismatch (e.g. cart $25.49, checkout total $33.76 = 25.49 + 8.27 ship).
      const subRe = /subtotal[^$]{0,40}\$\s?(\d+\.\d{2})/i;
      let co = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        co = await page.locator('body').innerText();
        if (subRe.test(co.replace(/,/g, ''))) break;
        const toggle = page.getByRole('button', { name: /order summary/i }).first();
        if (await toggle.isVisible().catch(() => false)) { await toggle.click().catch(() => {}); }
        await page.waitForTimeout(2000);
        co = await page.locator('body').innerText();
        if (subRe.test(co.replace(/,/g, ''))) break;
      }
      if (/something went wrong|there was a problem|out of stock|no longer available/i.test(co)) throw new Error(`checkout error: ${co.match(/(something went wrong|there was a problem|out of stock|no longer available)[^\n]*/i)?.[0]}`);
      const coSub = co.replace(/,/g, '').match(subRe);
      const checkoutSubtotal = coSub ? Math.round(parseFloat(coSub[1]) * 100) : null;
      const coAmounts = allMoney(co);
      step = 'price check (cart vs checkout)';
      // When the Subtotal row is readable it must equal the cart subtotal
      // exactly. Only if the summary never opened do we fall back to the
      // total, which may exceed the subtotal by tax (NV <= 8.4%) plus a
      // shipping line (checkout can show a shipping estimate before address).
      if (res.prices.cart != null && checkoutSubtotal != null) {
        if (checkoutSubtotal !== res.prices.cart) {
          throw new Error(`checkout subtotal $${(checkoutSubtotal / 100).toFixed(2)} != cart subtotal $${(res.prices.cart / 100).toFixed(2)}`);
        }
      } else if (res.prices.cart != null && coAmounts.length) {
        const ship = co.replace(/,/g, '').match(/shipping[^$\n]{0,40}\$\s?(\d+\.\d{2})/i);
        const shipC = ship ? Math.round(parseFloat(ship[1]) * 100) : 0;
        const ok = coAmounts.includes(res.prices.cart)
          || coAmounts.some((a) => a >= res.prices.cart && a <= Math.round(res.prices.cart * 1.1) + shipC);
        if (!ok) {
          throw new Error(`checkout doesn't show the cart subtotal $${(res.prices.cart / 100).toFixed(2)} (saw ${coAmounts.slice(0, 5).map((c) => '$' + (c / 100).toFixed(2)).join(', ')})`);
        }
      }
      res.prices.checkout = coAmounts.length ? Math.max(...coAmounts) : null;
    }

    if (profile.isPhone && MOBILE !== 'off') {
      step = 'phone checks: open cart';
      res.mobile = await runMobileCartChecks(page, p, dev);
      const broken = res.mobile.filter((c) => !c.ok);
      if (MOBILE === 'enforce' && broken.length) {
        step = `phone check: ${broken.map((c) => c.id).join(', ')}`;
        throw new Error(broken.map((c) => c.detail).join(' ; '));
      }
    }
    res.ok = true;
  } catch (e) {
    res.step = step;
    res.detail = String(e.message || e).split('\n')[0].slice(0, 300);
    if (errors.length) res.detail += ` | page errors: ${errors.slice(0, 2).join(' ; ')}`;
    if (bad.length) res.detail += ` | bad responses: ${[...new Set(bad)].slice(0, 3).join(' ; ')}`;
    await page.screenshot({ path: `${OUT}/${p.type}-${dev}.png` }).catch(() => {});
  }
  res.ms = Date.now() - t0;
  await ctx.close();
  return res;
}

const browsers = { chromium: await chromium.launch(), webkit: DEVICES.some((d) => DEVICE_PROFILES[d.name].engine === 'webkit') ? await webkit.launch() : null };
const day = Math.floor(RUN_INDEX / 48);
const limited = DEVICES.filter((d) => d.limit !== null);
const subsets = new Map(DEVICES.map((d) => [d.name, productSubset(products.length, d.limit, day, limited.indexOf(d) * Math.floor(products.length / 2))]));
const jobs = [];
if (!DRY) products.forEach((p, pi) => DEVICES.forEach((d) => { if (subsets.get(d.name).has(pi)) jobs.push([p, pi, d.name]); }));
console.log(`devices: ${DEVICES.map((d) => d.name + (d.limit ? `:${d.limit}` : '')).join(',')} | phone checks: ${MOBILE}${DRY ? ' | DRY (read-only checks only)' : ''}`);
const results = [];
const CONC = Number(process.env.ROBOT_CONCURRENCY || 2);
let i = 0;
const warnings = (r) => (r.mobile || []).filter((c) => !c.ok || c.skipped).map((c) => `\n  ${c.ok ? 'SKIP' : MOBILE === 'enforce' ? 'FAIL' : 'WARN'} [${c.id}] ${c.detail}`).join('');
const fmt = (r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.product} ${r.device} [${r.scenario.entry} ${r.scenario.file}${r.scenario.sides === 2 ? ' 2-sided' : ''}] ${(r.ms / 1000).toFixed(1)}s ${r.prices.dc != null ? `$${(r.prices.dc / 100).toFixed(2)}` : ''}${r.submitMs > 30000 ? ` SLOW-SUBMIT ${(r.submitMs / 1000).toFixed(0)}s` : ''}${r.ok ? '' : ` — ${r.step}: ${r.detail}`}${warnings(r)}`;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (i < jobs.length) { const [p, pi, d] = jobs[i++]; const r = await runOne(browsers, p, pi, d); results.push(r); console.log(fmt(r)); }
}));
// Retry each failure once, alone, same scenario. Hiccups under a burst are
// not an outage; two failures in a row on the same product+device are.
for (const f of results.filter((r) => !r.ok)) {
  const pi = products.findIndex((x) => x.type === f.product);
  const r2 = await runOne(browsers, products[pi], pi, f.device);
  f.mobile = r2.mobile;
  if (r2.ok) { f.ok = true; f.flaky = `${f.step}: ${f.detail}`; console.log(`RETRY-PASS ${f.product} ${f.device}`); }
  else { Object.assign(f, { step: r2.step, detail: r2.detail }); console.log(`RETRY-FAIL ${f.product} ${f.device} — ${r2.step}: ${r2.detail}`); }
}
// After the product retries on purpose: these two do their own retry.
if (MOBILE !== 'off') {
  for (const d of DEVICES.filter((x) => DEVICE_PROFILES[x.name].isPhone)) { const r = await consentBar(browsers, d.name); results.push(r); console.log(fmt(r)); }
}
if (DRY) console.log('dry run: no products shopped, no bulk-quote check');
else if (BULK_QUOTE) { const r = await bulkQuotePay(browsers); results.push(r); console.log(fmt(r)); }
else if (SET === 'full' && !BQ_TOKEN) console.log('bulk-quote pay check skipped: ROBOT_BULK_QUOTE_TOKEN not set');
await browsers.chromium.close(); await browsers.webkit?.close();
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
