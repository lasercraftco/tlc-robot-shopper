// Phone-only storefront assertions (2026-12 mobile build). Each returns a
// one-line detail when it passes, returns { skip } when it does not apply,
// and throws with the measured numbers when it fails. They run after the
// price/checkout assertions, so they can never hide those.
import { hitTestPoints, rectsOverlap } from './profiles.mjs';

const STORE = 'https://www.thelasercraft.co';
const px = (n) => Math.round(n * 10) / 10;

// Runs every check even after one fails; never throws itself.
export async function runChecks(device, checks, budgetMs = 120000) {
  const out = [];
  const end = Date.now() + budgetMs;
  for (const [id, fn] of checks) {
    let timer;
    try {
      const left = end - Date.now();
      if (left <= 0) throw new Error(`not run: the ${budgetMs / 1000}s budget for phone checks ran out`);
      const r = await Promise.race([fn(), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${Math.round(left / 1000)}s`)), left); })]);
      out.push(r?.skip ? { id, ok: true, skipped: true, detail: `${device}: ${r.skip}` } : { id, ok: true, detail: `${device}: ${r}` });
    } catch (e) {
      out.push({ id, ok: false, detail: `${device}: ${String(e.message || e).split('\n')[0].slice(0, 260)}` });
    } finally { clearTimeout(timer); }
  }
  return out;
}

// a. Nothing on the cart sticks out past the right edge.
export async function cartWidth(page) {
  const r = await page.evaluate(() => {
    const main = document.querySelector('main');
    if (!main) return null;
    // A phone browser can widen innerWidth to fit the overflow; clientWidth does not.
    const width = Math.min(window.innerWidth, document.documentElement.clientWidth);
    let worst = null;
    for (const el of main.querySelectorAll('*')) {
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height || b.right <= width + 0.5 || getComputedStyle(el).visibility === 'hidden') continue;
      // Content inside a sideways scroller is meant to run off the edge.
      let scroller = false;
      for (let p = el.parentElement; p && p !== main; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowX)) scroller = true;
      if (!scroller && (!worst || b.right > worst.right)) worst = { right: b.right, el: `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') || '').split(' ')[0]}` };
    }
    return { width, worst };
  });
  if (!r) throw new Error('cart has no <main>');
  if (r.worst) throw new Error(`cart overflows: ${r.worst.el} right=${px(r.worst.right)} > width ${r.width}`);
  return `nothing past ${r.width}px`;
}

// b. Fields under 16px make iOS zoom the page on focus.
export async function fieldSize(page) {
  const r = await page.evaluate(() => [...document.querySelectorAll('input,select,textarea')]
    .filter((el) => !['checkbox', 'radio', 'range', 'file', 'hidden', 'button', 'submit', 'reset', 'image'].includes(el.type)
      && !el.disabled && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
    .map((el) => ({ name: el.getAttribute('aria-label') || el.name || el.placeholder || el.tagName.toLowerCase(), size: parseFloat(getComputedStyle(el).fontSize) })));
  const small = r.filter((f) => f.size < 16);
  if (small.length) throw new Error(`fields under 16px: ${small.map((f) => `${f.name}=${px(f.size)}px`).join(', ')}`);
  return `${r.length} field(s) >= 16px`;
}

// c. The two controls a phone shopper uses to check and fix a design.
export async function tapTargets(page) {
  const view = page.getByRole('button', { name: /^view larger$/i }).first();
  const edit = page.getByTestId('cart-edit-design').first();
  const boxes = {};
  for (const [name, loc] of [['View larger', view], ['Edit design', edit]]) {
    await loc.waitFor({ state: 'visible', timeout: 10000 }).catch(() => { throw new Error(`"${name}" not on the cart`); });
    boxes[name] = await loc.boundingBox();
  }
  const a = boxes['View larger'], b = boxes['Edit design'];
  const sizes = `View larger ${px(a.height)}px, Edit design ${px(b.height)}px tall`;
  if (a.height < 44 || b.height < 44) throw new Error(`tap targets under 44px: ${sizes}`);
  if (rectsOverlap(a, b)) throw new Error(`View larger and Edit design overlap (${sizes})`);
  return sizes;
}

const qtyField = (page) => page.getByRole('textbox', { name: 'Quantity', exact: true }).first();

async function settledQty(page) {
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  const end = Date.now() + 25000;
  let last = null, since = Date.now();
  while (Date.now() < end) {
    const v = await qtyField(page).inputValue({ timeout: 5000 });
    if (v !== last) { last = v; since = Date.now(); }
    else if (Date.now() - since >= 1500) return Number(v);
    await page.waitForTimeout(250);
  }
  throw new Error(`quantity never settled (last ${last})`);
}

// Like a thumb: fixed rhythm, at the button's own spot on the glass, and no
// waiting for a busy button to come back. A tap that lands on a disabled button
// is lost, exactly as for a shopper. The button is brought to the middle of the
// screen first (a shopper taps what they can see); if something else is on top
// of it there, that is the finding, and the error names it.
async function tapRepeatedly(page, button, times) {
  // 'instant': the site scrolls smoothly, and a tap aimed mid-glide misses.
  await button.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
  // Wait until the button has stopped moving and is on screen (up to 3 s).
  let last = null;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(250);
    const y = await button.evaluate((el) => { const r = el.getBoundingClientRect(); return Math.round(r.top + r.height / 2) + (r.top > 0 && r.bottom < innerHeight ? 0 : 100000); }).catch(() => null);
    if (y !== null && y === last && y < 100000) break;
    last = y;
  }
  const start = Date.now();
  for (let i = 0; i < times; i++) {
    await page.waitForTimeout(Math.max(0, start + i * 280 - Date.now()));
    const at = await button.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      const covered = top && top !== el && !el.contains(top)
        ? `${top.tagName.toLowerCase()}${top.getAttribute('data-testid') ? `[${top.getAttribute('data-testid')}]` : ''} "${(top.textContent || '').trim().slice(0, 30)}"`
        : null;
      return { x, y, covered, inView: y > 0 && y < innerHeight };
    }, null, { timeout: 5000 }).catch((e) => { throw new Error(`the quantity button went away mid-taps (now on ${page.url().slice(0, 80)}): ${String(e.message).split('\n')[0]}`); });
    if (!at.inView) throw new Error('the quantity button is off screen after scrolling to it');
    if (at.covered) throw new Error(`the quantity button is covered by ${at.covered}`);
    await page.touchscreen.tap(at.x, at.y);
  }
}

// d-e. Five quick taps on "+" must add five; "−" must take them back.
export async function quantityTaps(page) {
  const plus = page.getByRole('button', { name: 'Increase quantity' }).first();
  const minus = page.getByRole('button', { name: 'Decrease quantity' }).first();
  const locked = page.getByRole('button', { name: /^quantity locked/i }).first();
  await qtyField(page).waitFor({ state: 'visible', timeout: 10000 });
  if (await locked.isVisible().catch(() => false)) return { skip: 'quantity is locked on this line' };
  const start = await settledQty(page);
  if (!(await plus.isEnabled())) return { skip: `"+" is disabled at ${start}` };
  await tapRepeatedly(page, plus, 5);
  const up = await settledQty(page);
  const cap = (await page.locator('main').innerText()).match(/capped at (\d+)/i);
  const want = cap ? Math.min(start + 5, Number(cap[1])) : start + 5;
  if (up > start) await tapRepeatedly(page, minus, up - start);
  const down = await settledQty(page);
  // Still not back: restore one confirmed tap at a time so later checks see
  // the original line. The failure below is reported either way.
  for (let i = 0; i < 12; i++) {
    const q = await settledQty(page);
    if (q === start) break;
    await (q > start ? minus : plus).tap({ timeout: 10000 });
  }
  if (up !== want) throw new Error(`5 quick "+" taps from ${start} gave ${up}, expected ${want}`);
  if (down !== start) throw new Error(`${up - start} quick "−" taps from ${up} gave ${down}, expected ${start}`);
  return `${start} → ${up} → ${down}`;
}

// f. "Edit design" reopens a finished design, and the way back is the cart.
export async function editRoundTrip(page, { answerRequiredChoices }) {
  const before = await qtyField(page).inputValue({ timeout: 10000 });
  await page.getByTestId('cart-edit-design').first().click({ timeout: 10000 });
  await page.waitForURL((u) => u.hostname === 'design.thelasercraft.co', { timeout: 45000 });
  const cta = page.getByRole('button', { name: /(add (order )?to cart|approve|update cart)/i }).first();
  const upload = page.getByRole('button', { name: /upload (your )?photo/i }).first();
  await cta.or(upload).first().waitFor({ state: 'visible', timeout: 45000 });
  // The saved photo loads after the button first paints.
  await answerRequiredChoices(page, cta, 30000).catch(async () => {
    const label = (await upload.isVisible().catch(() => false)) ? await upload.innerText() : await cta.innerText().catch(() => '?');
    throw new Error(`editor reopened without a usable buy button (shows "${label.trim().slice(0, 60)}")`);
  });
  page.once('dialog', (d) => d.accept().catch(() => {}));
  await page.getByRole('link', { name: /^back( to (cart|store))?$/i }).first().click({ timeout: 10000 });
  await page.waitForURL((u) => u.hostname !== 'design.thelasercraft.co', { timeout: 30000 });
  const landed = new URL(page.url());
  if (landed.origin !== STORE || landed.pathname !== '/cart') throw new Error(`editor's back link went to ${landed.origin}${landed.pathname}, not ${STORE}/cart`);
  await qtyField(page).waitFor({ state: 'visible', timeout: 30000 }).catch(() => { throw new Error('back on the cart, the line is gone'); });
  const after = await qtyField(page).inputValue();
  if (after !== before) throw new Error(`back on the cart, quantity ${after} != ${before}`);
  return `reopened and returned to the cart, quantity ${after}`;
}

// d. A California/EU shopper's first visit: the cookie banner must not sit on
// the sticky design bar, and both must be tappable. Read-only.
export async function consentCheckout(page, path) {
  const r = await page.goto(STORE + path, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (!r || r.status() >= 400) throw new Error(`${path} HTTP ${r?.status()}`);
  const banner = page.getByRole('dialog', { name: 'Cookie consent' });
  await banner.waitFor({ state: 'visible', timeout: 20000 }).catch(() => { throw new Error(`cookie banner did not appear on ${path}`); });
  // Scroll more than once: the bar's scroll listener may attach after the
  // banner has already rendered, and it only reacts to a scroll event.
  for (const y of [1200, 1199, 1200]) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(1500); // the bar slides in
  }
  // The bar's button, found by geometry so a bar lifted above the banner still counts.
  const found = await page.evaluate(() => {
    const dialog = document.querySelector('[role=dialog][aria-label="Cookie consent"]');
    let best = null;
    for (const el of document.querySelectorAll('a,button')) {
      const b = el.getBoundingClientRect();
      if (dialog.contains(el) || !b.width || b.top + b.height / 2 < innerHeight / 2 || b.top >= innerHeight) continue;
      let fixed = null;
      for (let p = el; p && p !== document.body; p = p.parentElement) if (/(fixed|sticky)/.test(getComputedStyle(p).position)) fixed = p;
      if (!fixed || fixed.getBoundingClientRect().width < innerWidth * 0.9) continue;
      if (!best || b.width * b.height > best.area) {
        let box = fixed;
        if (box.contains(dialog)) for (box = el; box.parentElement && !box.parentElement.contains(dialog);) box = box.parentElement;
        best = { area: b.width * b.height, el, box };
      }
    }
    if (!best) return false;
    best.el.setAttribute('data-robot-bar-button', '');
    best.box.setAttribute('data-robot-bar', '');
    return true;
  });
  if (!found) throw new Error(`no sticky design bar on ${path} after scrolling 1200px`);
  const bar = await page.locator('[data-robot-bar]').boundingBox();
  const sheet = await banner.boundingBox();
  const problems = [];
  if (rectsOverlap(bar, sheet)) problems.push(`banner (top ${px(sheet.y)}) overlaps design bar (top ${px(bar.y)}, bottom ${px(bar.y + bar.height)})`);
  for (const [name, loc] of [
    ['design bar button', page.locator('[data-robot-bar-button]')],
    ['Necessary only', banner.getByRole('button', { name: 'Necessary only' })],
    ['Accept all', banner.getByRole('button', { name: 'Accept all' })],
  ]) {
    const box = await loc.boundingBox({ timeout: 5000 });
    const hits = await loc.evaluate((el, points) => points.filter(([x, y]) => el.contains(document.elementFromPoint(x, y))).length, hitTestPoints(box));
    if (hits < 5) problems.push(`${name} tappable at only ${hits}/5 points`);
  }
  if (problems.length) throw new Error(problems.join('; '));
  return `banner and design bar both tappable on ${path}`;
}
