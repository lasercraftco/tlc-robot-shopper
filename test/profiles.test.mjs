import test from 'node:test';
import assert from 'node:assert/strict';
import { devices } from 'playwright';
import { DEVICE_PROFILES, ROTATION, hitTestPoints, judge, parseDevices, parseMode, productSubset, rectsOverlap, rotatePhone } from '../profiles.mjs';

test('phone and laptop are exactly what the robot used before', () => {
  assert.deepEqual(DEVICE_PROFILES.phone, { engine: 'webkit', contextOptions: { ...devices['iPhone 13'] }, isPhone: true });
  assert.deepEqual(DEVICE_PROFILES.laptop, { engine: 'chromium', contextOptions: { viewport: { width: 1366, height: 768 } }, isPhone: false });
});

test('the new profiles', () => {
  assert.equal(DEVICE_PROFILES.android.engine, 'chromium');
  assert.deepEqual(DEVICE_PROFILES.inapp.contextOptions.viewport, { width: 393, height: 590 });
  assert.match(DEVICE_PROFILES.inapp.contextOptions.userAgent, /iPhone.* Instagram /);
  const s = DEVICE_PROFILES.small.contextOptions;
  assert.deepEqual([s.viewport, s.deviceScaleFactor, s.hasTouch, s.isMobile], [{ width: 320, height: 640 }, 2, true, true]);
});

test('rotation covers every phone profile with every scenario', () => {
  const seen = new Set(Array.from({ length: 24 }, (_, r) => `${rotatePhone(r)}:${r % 8}`));
  assert.equal(seen.size, 24);
  for (let r = 0; r < 48; r += 3) assert.deepEqual(new Set([0, 1, 2].map((k) => rotatePhone(r + k))), new Set(ROTATION));
  assert.ok(!ROTATION.includes('phone'), 'the iPhone profile runs every time, never rotated');
});

test('ROBOT_DEVICES parsing', () => {
  assert.deepEqual(parseDevices('phone,laptop,rotate', 1), [{ name: 'phone', limit: null }, { name: 'laptop', limit: null }, { name: 'inapp', limit: null }]);
  assert.deepEqual(parseDevices('phone, inapp:4', 0), [{ name: 'phone', limit: null }, { name: 'inapp', limit: 4 }]);
  assert.throws(() => parseDevices('tablet', 0), /unknown device/);
  assert.throws(() => parseDevices('small:0', 0), /bad product limit/);
});

test('a limited profile covers the whole catalog over a week', () => {
  const all = new Set();
  for (let day = 0; day < 7; day++) productSubset(28, 4, day).forEach((i) => all.add(i));
  assert.equal(all.size, 28);
  assert.equal(productSubset(10, 4, 0).size, 4);
  assert.equal(productSubset(3, 4, 5).size, 3);
});

test('mode parsing defaults to report-only', () => {
  assert.equal(parseMode(undefined), 'warn');
  assert.equal(parseMode(''), 'warn');
  assert.equal(parseMode(' Enforce '), 'enforce');
  assert.equal(parseMode('off'), 'off');
  assert.equal(parseMode('enforced'), 'warn');
});

test('hit-test points are centre plus 4 points inside the box', () => {
  const box = { x: 10, y: 700, width: 200, height: 44 };
  const pts = hitTestPoints(box);
  assert.deepEqual(pts, [[110, 722], [22, 710], [198, 710], [22, 734], [198, 734]]);
  for (const [x, y] of hitTestPoints({ x: 0, y: 0, width: 8, height: 8 })) assert.ok(x > 0 && x < 8 && y > 0 && y < 8);
});

test('touching rects do not overlap', () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(rectsOverlap(a, { x: 10, y: 0, width: 5, height: 5 }), false);
  assert.equal(rectsOverlap(a, { x: 9, y: 9, width: 5, height: 5 }), true);
});

const run = (results, { last = [], pending = last, down = [] } = {}) => judge({ results, last, pending, down });
const r = (device, ok, product = 'pins') => ({ product, device, ok });
const ids = (j) => j.confirmed.map((f) => `${f.product}/${f.device}`);

test('one failure is watched, not alerted', () => {
  const j = run([r('android', false)]);
  assert.deepEqual([j.confirmed, j.waiting], [[], ['pins/android']]);
});
test('a product failing on phones two runs running alerts despite rotation', () => {
  assert.deepEqual(ids(run([r('inapp', false)], { last: ['pins/android'] })), ['pins/inapp']);
  assert.deepEqual(ids(run([r('inapp', false)], { last: ['pins/laptop'] })), []);
  assert.deepEqual(ids(run([r('laptop', false)], { last: ['pins/android'] })), []);
});
test('a device-only failure is remembered until that device comes round again', () => {
  const mid = run([r('inapp', true), r('laptop', true)], { last: ['pins/android'] });
  assert.deepEqual(mid.waiting, ['pins/android']);
  assert.deepEqual(ids(run([r('android', false)], { last: [], pending: mid.waiting })), ['pins/android']);
});
test('a laptop failure that is not rechecked is dropped, as before', () => {
  assert.deepEqual(run([r('phone', true)], { last: ['pins/laptop'] }).waiting, []);
});
test('down entries clear one device at a time', () => {
  const down = ['pins/android', 'pins/inapp'];
  assert.deepEqual(run([r('android', true)], { down }).stillDown, ['pins/inapp']);
  assert.deepEqual(run([r('inapp', true)], { down: ['pins/inapp'] }).stillDown, []);
});
