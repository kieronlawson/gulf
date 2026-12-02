// Recording a trip: the 10-second summary of motion and GPS, on made-up samples. The phone can sit at any angle,
// so each motion check runs again with every vector turned to another angle, and with the gravity reading's sign
// flipped, as iOS and Android disagree on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from './engine.mjs';

const G = Engine.MOTION.g;
const HZ = 60;

// A rotation matrix from three angles in degrees, and a vector turned by it.
function rotation(ax, ay, az) {
  const r = (d) => d * Math.PI / 180, [cx, sx, cy, sy, cz, sz] = [Math.cos(r(ax)), Math.sin(r(ax)), Math.cos(r(ay)), Math.sin(r(ay)), Math.cos(r(az)), Math.sin(r(az))];
  return [
    [cy * cz, sx * sy * cz - cx * sz, cx * sy * cz + sx * sz],
    [cy * sz, sx * sy * sz + cx * cz, cx * sy * sz - sx * cz],
    [-sy, sx * cy, cx * cy],
  ];
}
const turn = (R, v) => v && R.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

// Ten seconds of samples at 60 a second, with the phone face up: gravity along z. vert(t) is the vertical
// acceleration in g, rate(t) the rate of turn about the phone's axes in degrees a second.
function samples(vert, rate, seconds = 10) {
  const out = [];
  for (let k = 0; k < seconds * HZ; k++) {
    const t = k * 1000 / HZ, a = [0, 0, vert(t / 1000) * G];
    out.push({ t, a, ag: [0, 0, G + a[2]], r: rate ? rate(t / 1000) : null });
  }
  return out;
}
// The same samples seen by a phone at another angle, and with the sign of the gravity reading flipped.
const turned = (list, R) => list.map((s) => ({ t: s.t, a: turn(R, s.a), ag: turn(R, s.ag), r: turn(R, s.r) }));
const flipped = (list) => list.map((s) => ({ ...s, ag: s.ag.map((x) => -x) }));

function summary(list) {
  const m = Engine.motionMeter();
  list.forEach((s) => m.add(s));
  return m.take();
}
const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

test('a vertical sine of 0.3 g gives vpeak 0.30 and vrms 0.21', () => {
  const s = summary(samples((t) => 0.3 * Math.sin(2 * Math.PI * t), null));
  assert.equal(s.n, 600);
  assert.equal(s.vpeak.toFixed(2), '0.30');
  assert.equal(s.vrms.toFixed(2), '0.21');
  close(s.vrms, 0.3 / Math.SQRT2, 1e-9, 'vrms');
  assert.equal(s.hits, 0);
  assert.equal(s.tilt, null);
  assert.equal(s.tiltPeriod, null);
});

test('the vertical force is the same with the phone at another angle, and with the gravity sign flipped', () => {
  const base = samples((t) => 0.3 * Math.sin(2 * Math.PI * t), null), want = summary(base);
  for (const R of [rotation(30, 0, 0), rotation(70, -40, 120), rotation(180, 0, 0), rotation(-90, 15, 45)]) {
    for (const list of [turned(base, R), flipped(turned(base, R))]) {
      const s = summary(list);
      close(s.vrms, want.vrms, 1e-9, 'vrms');
      close(s.vpeak, want.vpeak, 1e-9, 'vpeak');
      assert.equal(s.hits, want.hits);
    }
  }
});

test('hits count each peak of vertical force over 0.5 g once', () => {
  // A swell of 0.1 g with three slams of 0.8 g, each three samples long.
  const slams = [2, 5, 8.5];
  const vert = (t) => (slams.some((c) => t >= c && t < c + 3 / HZ) ? 0.8 : 0.1 * Math.sin(2 * Math.PI * t / 3));
  assert.equal(summary(samples(vert, null)).hits, 3);
  assert.equal(summary(turned(samples(vert, null), rotation(50, 20, -70))).hits, 3);
  // A force that wavers just above and below 0.5 g is one hit until it falls under 0.25 g.
  const waver = (t) => (t < 1 ? 0.48 + 0.04 * Math.sign(Math.sin(2 * Math.PI * t * 20)) : t < 2 ? 0.1 : t < 3 ? 0.6 : 0);
  assert.equal(summary(samples(waver, null)).hits, 2);
});

test('a hit that starts in one window does not count again in the next', () => {
  const m = Engine.motionMeter(), list = samples((t) => (t >= 9.9 ? 0.9 : 0), null, 10.2);
  list.slice(0, 600).forEach((s) => m.add(s));
  assert.equal(m.take().hits, 1);
  list.slice(600).forEach((s) => m.add(s));
  assert.equal(m.take().hits, 0);
});

test('a roll of 10 degrees a second every 4 s gives a tilt of 7.07 and a period of 4 s', () => {
  // The roll turns the phone about its x axis. The boat also turns at 20 degrees a second about the vertical,
  // which is not tilt and must not count.
  const roll = (t) => [10 * Math.sin(2 * Math.PI * t / 4), 0, 20];
  const base = samples(() => 0, roll);
  for (const list of [base, turned(base, rotation(60, -25, 140)), flipped(turned(base, rotation(-30, 80, 10)))]) {
    const s = summary(list);
    close(s.tilt, 10 / Math.SQRT2, 1e-6, 'tilt');
    close(s.tiltPeriod, 4, 0.05, 'tiltPeriod');
  }
});

test('the period follows the main axis of the tilt, whatever axis of the phone it is', () => {
  // A roll about the phone's y axis with a period of 3 s, and a smaller pitch about x with a period of 7 s.
  const rate = (t) => [3 * Math.sin(2 * Math.PI * t / 7), 12 * Math.sin(2 * Math.PI * t / 3), 0];
  const s = summary(turned(samples(() => 0, rate), rotation(15, 35, -60)));
  close(s.tiltPeriod, 3, 0.15, 'tiltPeriod');
});

test('a boat that only turns has no tilt and no period', () => {
  const s = summary(turned(samples(() => 0, () => [0, 0, 25]), rotation(40, 10, 0)));
  close(s.tilt, 0, 1e-9, 'tilt');
  assert.equal(s.tiltPeriod, null);
});

test('take starts a new window, and samples without readings count only in n', () => {
  const m = Engine.motionMeter();
  samples((t) => 0.2 * Math.sin(2 * Math.PI * t), null, 2).forEach((s) => m.add(s));
  assert.equal(m.take().n, 120);
  for (let k = 0; k < 5; k++) m.add({ t: 3000 + k * 16, a: null, ag: null, r: null });
  const s = m.take();
  assert.equal(s.n, 5);
  assert.equal(s.vrms, null);
  assert.equal(s.vpeak, null);
  assert.equal(s.hits, null);
});

test('GPS: the speed over ground is the mean of the fixes, in knots, and the course their mean heading', () => {
  const s = Engine.fixSummary([
    { t: 0, lat: -36.8, lon: 174.8, acc: 8, speed: 5, heading: 350 },
    { t: 5000, lat: -36.7999, lon: 174.8, acc: 6, speed: 5, heading: 10 },
  ]);
  close(s.sog, 5 / (1852 / 3600), 1e-9, 'sog');
  close(((s.cog + 180) % 360) - 180, 0, 1e-6, 'cog');
  assert.deepEqual([s.lat, s.lon, s.acc], [-36.7999, 174.8, 6]);
});

test('GPS: without speeds, the first and last fixes give the speed and course', () => {
  // 0.001 degrees of latitude is 0.06 nautical miles; in 10 s that is 21.6 kn, heading north.
  const s = Engine.fixSummary([
    { t: 0, lat: -36.801, lon: 174.8, acc: 5, speed: null, heading: null },
    { t: 10000, lat: -36.800, lon: 174.8, acc: 5, speed: null, heading: null },
  ]);
  close(s.sog, 21.6, 1e-6, 'sog');
  close(s.cog, 0, 1e-6, 'cog');
  // Fixes less than 5 s apart give no speed, and no fix gives no summary.
  assert.equal(Engine.fixSummary([{ t: 0, lat: -36.8, lon: 174.8, acc: 5 }, { t: 3000, lat: -36.799, lon: 174.8, acc: 5 }]).sog, null);
  assert.equal(Engine.fixSummary([]), null);
});

test('the boat is underway at 4 kn and over, otherwise at rest', () => {
  assert.equal(Engine.tripMode(3.99), 'rest');
  assert.equal(Engine.tripMode(4), 'underway');
  assert.equal(Engine.tripMode(18), 'underway');
  assert.equal(Engine.tripMode(null), null);
});

test('the trip record scores a forecast with the route rule: worked examples from the route design', () => {
  // h 0.6 m from dead ahead at a cruise of 22 kn is Rough at 15.6 kn; on the beam it is Bumpy.
  const head = Engine.scoreCond(90, { h: 0.6, from: 90 }, 22);
  assert.equal(head.score.toFixed(2), '0.60');
  assert.equal(Engine.COMFORT.names[head.level], 'Rough');
  assert.equal(head.v.toFixed(1), '15.6');
  assert.equal(Engine.COMFORT.names[Engine.scoreCond(0, { h: 0.6, from: 90 }, 22).level], 'Bumpy');
  // Breaking water is Very rough at the lowest comfortable speed.
  const br = Engine.scoreCond(0, { h: 0.1, from: 0, breaking: true }, 22);
  assert.equal(Engine.COMFORT.names[br.level], 'Very rough');
  assert.equal(br.v, Engine.COMFORT.minKn);
});

test('distance between positions in nautical miles', () => {
  close(Engine.fixNm({ lat: -36.8, lon: 174.8 }, { lat: -36.7, lon: 174.8 }), 6, 1e-9, 'north');
  close(Engine.fixNm({ lat: -36.8, lon: 174.8 }, { lat: -36.8, lon: 174.9 }), 6 * Math.cos(36.8 * Math.PI / 180), 1e-9, 'east');
});
