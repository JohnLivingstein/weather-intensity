import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeImpact, computeAnomaly } from '../js/scoring.js';
import { explainImpactFactor, explainAnomalyFactor, sumLine, num, fixed, shownScore, MINUS } from '../js/explain.js';
import { SCENARIOS } from './scenarios.mjs';

const step = (x, label) => x.steps.find((s) => s.label.startsWith(label));

test('every Impact factor in every scenario shows working that lands on its real s and points', () => {
  for (const [name, sc] of Object.entries(SCENARIOS)) {
    for (const f of computeImpact(sc.conditions).factors) {
      if (f.combo || f.extra) continue; // bonuses and storm reports have their own tests
      const x = explainImpactFactor(f);
      if (f.missing) { assert.equal(x.status, 'missing'); continue; }
      const sLine = step(x, 'Share of the way').text;
      assert.ok(sLine.endsWith(f.s > 0 ? fixed(f.s, 3) : 'so s = 0') || sLine.endsWith(fixed(f.s, 3)), `${name}/${f.key}: ${sLine}`);
      assert.ok(step(x, 'Points').text.endsWith(`= ${fixed(f.points, 2)}`), `${name}/${f.key}`);
      assert.ok(step(x, 'Points').text.includes(`${f.weight} × ${fixed(f.s, 3)}`));
    }
  }
});

test('the worked numbers multiply out to the points shown (within rounding)', () => {
  for (const sc of Object.values(SCENARIOS)) {
    for (const f of computeImpact(sc.conditions).factors) {
      if (f.missing || f.combo || f.extra) continue;
      const shownS = Number(fixed(f.s, 3).replace(MINUS, '-'));
      assert.ok(Math.abs(f.weight * shownS - f.points) <= 0.0005 * f.weight + 1e-9);
    }
  }
});

test('visibility (lower is worse) is written so both parts stay positive', () => {
  const f = computeImpact(SCENARIOS.blizzard.conditions).factors.find((x) => x.key === 'visibility');
  const line = step(explainImpactFactor(f), 'Share of the way').text;
  assert.match(line, /^\(5 − 0\.1\) ÷ \(5 − 0\.25\) = 4\.9 ÷ 4\.75 = 1\.032$/);
});

test('a factor below its onset says why it adds 0', () => {
  const f = computeImpact({ ...SCENARIOS.mildSunny.conditions, gustMph: 8 }).factors.find((x) => x.key === 'gust');
  const x = explainImpactFactor(f);
  assert.equal(x.status, 'zero');
  assert.match(step(x, 'Share of the way').text, /\(8 − 10\) ÷ \(58 − 10\) = −2 ÷ 48 = −0\.042, below where it starts, so s = 0/);
  assert.match(x.verdict, /adds 0 points/);
});

test('feels-like working shows the real feels-like temperature and the right side of 65°F', () => {
  const c = SCENARIOS.blizzard.conditions;
  const f = computeImpact(c).factors.find((x) => x.key === 'thermal');
  const x = explainImpactFactor(f);
  assert.ok(step(x, 'Now').text.startsWith(`${num(c.feelsLikeF, 1)}°F feels-like`));
  assert.match(step(x, 'Now').text, /below 65°F/);
  assert.match(step(x, 'Severe').text, /−25°F, NWS Extreme Cold Warning/);
  const hot = computeImpact(SCENARIOS.muggyThunder.conditions).factors.find((y) => y.key === 'thermal');
  assert.match(step(explainImpactFactor(hot), 'Severe').text, /105°F, NWS Extreme Heat Warning/);
});

test('precipitation working shows the type multiplier', () => {
  const f = computeImpact(SCENARIOS.blizzard.conditions).factors.find((x) => x.key === 'precip');
  assert.equal(step(explainImpactFactor(f), 'Now').text, '0.08 in/hr of snow × 6 (snow multiplier) = 0.48 in/hr rain-equivalent');
});

test('hail working squares the stone size', () => {
  const f = computeImpact(SCENARIOS.severeHail.conditions).factors.find((x) => x.key === 'hail');
  const x = explainImpactFactor(f);
  assert.equal(step(x, 'Now').text, '2 in stones, scored on size²: 2 × 2 = 4');
  assert.equal(step(x, 'Share of the way').text, '(4 − 0.25) ÷ (1 − 0.25) = 3.75 ÷ 0.75 = 5.000');
  assert.equal(step(x, 'Points').text, 'weight × s = 10 × 5.000 = 50.00');
});

test('a missing factor explains itself and has no fake working', () => {
  const f = computeImpact({ ...SCENARIOS.mildSunny.conditions, aqi: null }).factors.find((x) => x.key === 'airQuality');
  const x = explainImpactFactor(f);
  assert.equal(x.status, 'missing');
  assert.equal(x.steps.length, 0);
});

const CLIMO = {
  feelsLikeF: { mean: 26, std: 11.5, n: 1350 }, dewPointF: { mean: 24, std: 10, n: 1350 },
  windMph: { mean: 11, std: 5, n: 1350 }, gustMph: { mean: 21, std: 8, n: 1350 },
  precip12hIn: { mean: 0.04, std: 0.1, n: 1350 }, snow12hIn: { mean: 0.02, std: 0.05, n: 1350 },
  skyPct: { mean: 79, std: 32, n: 1350 }, pressureChange3hMb: { mean: -1.3, std: 1.9, n: 1350 },
};
const NOW = { feelsLikeF: 41, dewPointF: 34, windMph: 6, gustMph: 12, precip12hIn: 0, snow12hIn: 0, skyPct: 84, pressureChange3hMb: -2.3 };

test('Anomaly working: z and points land on the real values', () => {
  const an = computeAnomaly(NOW, CLIMO);
  for (const r of an.factors) {
    const x = explainAnomalyFactor(r, an.weightCoverage);
    assert.ok(step(x, 'Points').text.endsWith(`= ${fixed(r.points, 2)}`));
    assert.ok(step(x, 'z').text.endsWith(r.z >= 0 ? `+${num(r.z, 3)}` : num(r.z, 3)));
  }
  const total = an.factors.reduce((s, r) => s + r.points, 0);
  assert.ok(Math.abs(total - an.score) < 1e-9);
});

test('Anomaly working shows the σ minimum when the record barely varies', () => {
  const an = computeAnomaly({ ...NOW, snow12hIn: 3 }, CLIMO);
  const snow = an.factors.find((r) => r.key === 'snow12hIn');
  const x = explainAnomalyFactor(snow, an.weightCoverage);
  assert.match(step(x, 'σ used').text, /^0\.2: the minimum/);
  assert.match(step(x, 'z').text, /÷ 0\.2 = \+14\.9$/);
});

test('Anomaly working shows rescaled weights when a factor is missing', () => {
  const an = computeAnomaly({ ...NOW, precip12hIn: null }, CLIMO);
  const fl = an.factors.find((r) => r.key === 'feelsLikeF');
  assert.equal(step(explainAnomalyFactor(fl, an.weightCoverage), 'Weight').text, '0.35 ÷ 0.85 (only the factors with data count) = 0.412');
});

test('sum line and shown score', () => {
  assert.equal(sumLine([0.52, 3.75, 0, 2.04], 6.31), '3.75 + 2.04 + 0.52 = 6.31');
  assert.equal(sumLine([5], 5), '5.00');
  assert.equal(sumLine([0, 0], 0), '0 = 0.00');
  assert.equal(shownScore(19.9999999999), 20);
  assert.equal(shownScore(19.99), 19);
});

test('hail working keeps enough places that each step follows from the one before', () => {
  const f = computeImpact({ ...SCENARIOS.severeHail.conditions, hailIn: 1.75 }).factors.find((x) => x.key === 'hail');
  const x = explainImpactFactor(f);
  assert.equal(step(x, 'Now').text, '1.75 in stones, scored on size²: 1.75 × 1.75 = 3.0625');
  assert.equal(step(x, 'Share of the way').text, '(3.0625 − 0.25) ÷ (1 − 0.25) = 2.8125 ÷ 0.75 = 3.750');
});

test('worse-together bonuses show both scales multiplied', () => {
  const f = computeImpact(SCENARIOS.blizzard.conditions).factors.find((x) => x.key === 'blowingSnow');
  const x = explainImpactFactor(f);
  assert.equal(step(x, 'Bonus').text, `weight × gusts × snow = 10 × ${fixed(f.a, 3)} × ${fixed(f.b, 3)} = ${fixed(f.points, 2)}`);
  assert.match(x.verdict, /only when both/);
});

test('storm reports nearby show units × closeness for each report', async () => {
  const { stormReportsRow } = await import('../js/scoring.js');
  const row = stormReportsRow([{ kind: 'hail', magnitude: 2, distanceMi: 2, dir: 'E' }, { kind: 'windDamage', distanceMi: 3, dir: 'N' }]);
  const x = explainImpactFactor(row);
  assert.equal(x.steps.length, 3);
  assert.equal(x.steps[0].text, '2 units × closeness (1 − 2 ÷ 5 = 0.6) = 1.2');
  assert.equal(x.steps[1].text, '1 units × closeness (1 − 3 ÷ 15 = 0.8) = 0.8');
  assert.equal(step(x, 'Points').text, `20 × ${num(row.s, 3)} units = ${fixed(row.points, 2)}`);
});

test('wind past the warning level is worked on speed², against the squared benchmarks', () => {
  const f = computeImpact({ ...SCENARIOS.mildSunny.conditions, gustMph: 231 }).factors.find((x) => x.key === 'gust');
  const x = explainImpactFactor(f);
  assert.equal(step(x, 'Now').text, '231 mph, scored on speed² (wind force): 231 × 231 = 53361');
  assert.equal(step(x, 'Starts counting at').text, '15 mph: speed² = 225 (the force scale\'s zero; below 58 mph wind counts from 10 mph)');
  assert.equal(step(x, 'Severe').text, '58 mph (NWS High Wind Warning): speed² = 3364');
  assert.equal(step(x, 'Share of the way').text, '(53361 − 225) ÷ (3364 − 225) = 53136 ÷ 3139 = 16.928');
  assert.deepEqual([x.scale.start, x.scale.severe], ['15 mph', '58 mph']);
  // a station wind converted from knots keeps enough places to check by hand
  const kt = computeImpact({ ...SCENARIOS.mildSunny.conditions, windMph: 45 * 1.1507794 }).factors.find((y) => y.key === 'wind');
  assert.equal(step(explainImpactFactor(kt), 'Now').text, '51.79 mph, scored on speed² (wind force): 51.79 × 51.79 = 2681.7');
});

test('wind below the warning level is worked on plain mph (since v37)', () => {
  const f = computeImpact({ ...SCENARIOS.mildSunny.conditions, gustMph: 29 }).factors.find((x) => x.key === 'gust');
  const x = explainImpactFactor(f);
  assert.equal(step(x, 'Now').text, '29 mph, counted by its speed up to 58 mph (past it, by speed², its force)');
  assert.equal(step(x, 'Starts counting at').text, '10 mph');
  assert.equal(step(x, 'Severe').text, '58 mph (NWS High Wind Warning)');
  assert.equal(step(x, 'Share of the way').text, '(29 − 10) ÷ (58 − 10) = 19 ÷ 48 = 0.396');
});

test('a wind row saved before version 31 is explained in plain mph, as it was scored', () => {
  const x = explainImpactFactor({ key: 'gust', label: 'Wind gusts', weight: 8, points: 3.72, s: 0.465, display: '35 mph',
    value: 35, onset: 15, reference: 58, scaleNote: 'onset 15 → severe 58 mph' });
  assert.equal(step(x, 'Now').text, '35 mph, counted by its speed up to 58 mph (past it, by speed², its force)');
  // above the benchmark such a row was plain mph too, and says nothing about speed²
  const old = explainImpactFactor({ key: 'gust', label: 'Wind gusts', weight: 8, points: 12.8, s: 1.6, display: '84 mph',
    value: 84, onset: 15, reference: 58, scaleNote: 'onset 15 → severe 58 mph' });
  assert.equal(step(old, 'Now').text, '84 mph');
  assert.equal(step(x, 'Share of the way').text, '(35 − 15) ÷ (58 − 15) = 20 ÷ 43 = 0.465');
});

test('a day saved before the step-by-step view still explains itself without fake working', () => {
  const x = explainImpactFactor({ key: 'gust', label: 'Wind gusts', weight: 9, points: 4.2, s: 0.47, display: '35 mph', scaleNote: 'onset 15 → severe 58 mph' });
  assert.equal(x.steps.length, 0);
  assert.match(x.verdict, /only its points were kept/);
});

test('a capped gauge hour explains its snow and rain split', () => {
  const f = computeImpact({ ...SCENARIOS.blizzard.conditions, tempF: 33.8, precipRateIn: 0.46, precipTypes: ['snow'], precipFrozenCapIn: 0.1 })
    .factors.find((x) => x.key === 'precip');
  assert.equal(step(explainImpactFactor(f), 'Now').text,
    "0.46 in/hr in the station's gauge. The snow it reported can hold at most 0.1 in/hr of water, so 0.1 × 6 (snow multiplier) + 0.36 as rain × 1 = 0.96 in/hr rain-equivalent");
});

test('the wind-driven rain bonus shows how wet and how cold, and that cold rain stops at 1', () => {
  const r = computeImpact({ ...SCENARIOS.mildSunny.conditions, tempF: 48, feelsLikeF: 42, gustMph: 29, precipRateIn: 0.03, precipTypes: ['rain'] });
  const x = explainImpactFactor(r.factors.find((f) => f.key === 'windRain'));
  assert.equal(x.status, 'scoring');
  assert.match(step(x, 'Cold rain').text, /^0\.750: how wet 0\.750 .* × how cold 1\.000/);
  assert.equal(step(x, 'Bonus').text, 'weight × gusts × cold rain = 40 × 0.396 × 0.750 = 11.88');
  assert.match(x.verdict, /Cold rain stops at 1 \(soaked is soaked\)/);
});
