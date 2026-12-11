import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carSummary, carSentence, drivingAlert, worthAnnouncing } from '../js/car.js';
import { computeImpact, bandFor } from '../js/scoring.js';
import { SCENARIOS } from './scenarios.mjs';

const H = 3600e3;
const now = Date.parse('2026-12-14T18:20:00Z');
const timeText = (t) => new Date(t).toISOString().slice(11, 16); // "19:00" in tests

function report(scenario, { hourly = [], alerts = [] } = {}) {
  const impact = computeImpact({ ...SCENARIOS[scenario].conditions, alerts: [] });
  return { impact, alerts, hourly, location: { timeZone: 'UTC', label: 'Test' } };
}
const hours = (scores) => scores.map((s, i) => ({ t: Math.floor(now / H) * H + (i + 1) * H, score: s, band: bandFor(s).key }));

test('car mode shows the score, its band, the next hours and their peak', () => {
  const s = carSummary(report('heavySnow', { hourly: hours([70, 85, 92, 60, 40, 30, 20, 10]) }), { now });
  assert.equal(s.band.label, 'Severe');
  assert.equal(s.next.length, 6, 'six hours');
  assert.equal(s.peak.score, 92);
  assert.deepEqual(s.mostly, ['Precipitation', 'Blowing snow (gusts × snow)']);
});

test('the warning shown is the one in effect with the highest minimum; alerts that do not count are skipped', () => {
  const alerts = [
    { event: 'Frost Advisory', activeNow: true, ends: '2026-12-14T23:00:00Z' },
    { event: 'Winter Storm Warning', activeNow: true, ends: '2026-12-15T06:00:00Z' },
    { event: 'Tornado Warning', activeNow: false, ends: '2026-12-14T21:00:00Z' },
    { event: 'Wind Advisory', activeNow: true },
  ];
  const a = drivingAlert(alerts);
  assert.equal(a.event, 'Winter Storm Warning');
  assert.equal(a.floor, 75);
  assert.equal(a.band, 'severe');
  assert.equal(drivingAlert([{ event: 'Frost Advisory', activeNow: true }]), null);
});

test('what it says out loud', () => {
  const calm = carSummary(report('mildSunny', { hourly: hours([2, 2, 3, 3, 2, 2]) }), { now });
  assert.equal(carSentence(calm, timeText), 'Weather intensity 1, Calm.');

  const rising = carSummary(report('muggyThunder', {
    hourly: hours([45, 60, 80, 70, 50, 40]),
    alerts: [{ event: 'Severe Thunderstorm Warning', activeNow: true, ends: '2026-12-14T19:15:00Z' }],
  }), { now });
  assert.equal(carSentence(rising, timeText),
    'Weather intensity 44, Rough. Severe Thunderstorm Warning until 19:15. Rising to 80, Severe, by 21:00.');

  const steady = carSummary(report('blizzard', { hourly: hours([88, 87, 85, 80, 79, 75]) }), { now });
  assert.equal(carSentence(steady, timeText), 'Weather intensity 89, Severe. Mostly precipitation.');
});

test('it speaks up only when the band changes or a new warning takes effect', () => {
  const a = carSummary(report('mildSunny'), { now });
  const b = carSummary(report('heavySnow'), { now });
  assert.equal(worthAnnouncing(null, a), false, 'opening car mode reads its own summary');
  assert.equal(worthAnnouncing(a, a), false);
  assert.equal(worthAnnouncing(a, b), true, 'Calm → Severe');
  const warned = { ...b, alert: { event: 'Blizzard Warning' } };
  assert.equal(worthAnnouncing(b, warned), true, 'a new warning');
  assert.equal(worthAnnouncing(warned, warned), false);
});
