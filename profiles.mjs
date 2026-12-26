// Pure helpers (no browser, no network) so they can be unit-tested with
// `node --test`: device profiles, rotation, check modes, hit-test points and
// the alert bookkeeping.
import { devices } from 'playwright';

const iphone = devices['iPhone 13'];

// `inapp` APPROXIMATES the Instagram in-app browser (2026-12: most social
// traffic arrives there): the same WebKit engine, the shorter viewport left
// between Instagram's own bars, and an Instagram token on the user agent. It
// is NOT the real WKWebView: no in-app chrome, no storage or popup limits.
const INSTAGRAM_UA = ' Instagram 336.0.0.25.90 (iPhone14,5; iOS 17_5; en_US; en; scale=3.00; 1170x2532; 615000000)';

export const DEVICE_PROFILES = {
  phone: { engine: 'webkit', contextOptions: { ...iphone }, isPhone: true },
  laptop: { engine: 'chromium', contextOptions: { viewport: { width: 1366, height: 768 } }, isPhone: false },
  android: { engine: 'chromium', contextOptions: { ...devices['Pixel 7'] }, isPhone: true },
  inapp: { engine: 'webkit', contextOptions: { ...iphone, viewport: { width: 393, height: 590 }, userAgent: iphone.userAgent + INSTAGRAM_UA }, isPhone: true },
  small: {
    engine: 'chromium',
    contextOptions: { userAgent: devices['Pixel 7'].userAgent, viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
    isPhone: true,
  },
};

// The iPhone profile (`phone`) is NOT in the rotation: it runs every time, as it
// always has, so an iPhone-only break is still confirmed within two runs.
export const ROTATION = ['android', 'inapp', 'small'];

// One phone profile per run. The shift every 8 runs matters: the scenario is
// picked from runIndex % 8, so a plain runIndex % 4 would pin each profile to
// the same few scenarios forever.
// 3 profiles against 8 scenarios (coprime): every pairing comes round in 24 runs.
export const rotatePhone = (runIndex) => ROTATION[runIndex % ROTATION.length];

// ROBOT_DEVICES: comma list of profile names. `rotate` = this run's phone
// profile. `name:N` = that profile on only N products (see productSubset).
export function parseDevices(spec, runIndex) {
  const out = [];
  for (const raw of String(spec).split(',').map((s) => s.trim()).filter(Boolean)) {
    const [word, n] = raw.split(':');
    const name = word === 'rotate' ? rotatePhone(runIndex) : word;
    if (!DEVICE_PROFILES[name]) throw new Error(`unknown device "${word}" in ROBOT_DEVICES`);
    const limit = n === undefined ? null : Number(n);
    if (limit !== null && !(Number.isInteger(limit) && limit > 0)) throw new Error(`bad product limit in "${raw}"`);
    if (!out.some((d) => d.name === name)) out.push({ name, limit });
  }
  return out;
}

// Which product indexes a limited profile shops today: a window that moves
// by its own size each day, so the whole catalog is covered within a week.
// `shift` keeps two limited profiles off the same products.
export function productSubset(total, limit, day, shift = 0) {
  if (limit === null || limit >= total) return new Set(Array.from({ length: total }, (_, i) => i));
  return new Set(Array.from({ length: limit }, (_, k) => (day * limit + shift + k) % total));
}

export function parseMode(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return 'warn';
  // A typo must not silently turn checks off or start paging people.
  return ['off', 'warn', 'enforce'].includes(v) ? v : 'warn';
}

// Centre plus 4 corner points pulled inside the box (far enough in to clear
// rounded corners, which browsers exclude from hit testing).
export function hitTestPoints({ x, y, width, height }) {
  const dx = Math.min(12, width / 4), dy = Math.min(10, height / 4);
  return [
    [x + width / 2, y + height / 2],
    [x + dx, y + dy], [x + width - dx, y + dy],
    [x + dx, y + height - dy], [x + width - dx, y + height - dy],
  ];
}

export const rectsOverlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const isRotating = (id) => ROTATION.includes(id.split('/')[1]);
const isPhoneId = (id) => DEVICE_PROFILES[id.split('/')[1]]?.isPhone === true;

// What alert.mjs should conclude from this run.
//   last    = ids that failed in the immediately previous run
//   pending = ids that failed the last time they were checked
// The rule is unchanged: two failures in a row. But phone profiles rotate, so
// "the previous run" never contains the same phone device. A phone failure is
// therefore confirmed by (a) the same device failing the next time it is
// checked, or (b) the same product failing on a phone in two consecutive runs.
export function judge({ results, last, pending, down }) {
  const id = (r) => `${r.product}/${r.device}`;
  const failed = results.filter((r) => !r.ok);
  const now = failed.map(id);
  const checked = new Set(results.map(id));
  const confirmed = failed.filter((f) => f.daily || last.includes(id(f)) || pending.includes(id(f))
    || (isPhoneId(id(f)) && last.some((s) => isPhoneId(s) && s.split('/')[0] === f.product)));
  const waiting = [...new Set([...now, ...pending.filter((s) => isRotating(s) && !checked.has(s))])];
  // A confirmed failure this run did not recheck is still an outage.
  const carried = down.filter((s) => !checked.has(s));
  const stillDown = down.filter((s) => !checked.has(s) || now.includes(s));
  return { now, waiting, confirmed, carried, stillDown };
}
