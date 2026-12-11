import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeImpact, computeAnomaly, IMPACT_FACTORS, ANOMALY_FACTORS, ALERT_FLOORS, TORNADO_FLOORS, WEATHER_ON_TOP,
  linearScale, bandFor, bandRange, BANDS, feelsLikeF, windChillF, heatIndexF, alertFloor,
} from '../js/scoring.js';
import { parseHailSize, hailSizeFromMetar } from '../js/data.js';
import { SCENARIOS } from './scenarios.mjs';

const impact = (name, opts) => computeImpact(SCENARIOS[name].conditions, opts);
const pts = (result, key) => result.factors.find((f) => f.key === key).points;
const weight = (key) => IMPACT_FACTORS.find((f) => f.key === key).weight;

test('weights: Impact weights sum to 100, Anomaly weights sum to 1', () => {
  assert.equal(IMPACT_FACTORS.reduce((s, f) => s + f.weight, 0), 100);
  assert.ok(Math.abs(ANOMALY_FACTORS.reduce((s, f) => s + f.weight, 0) - 1) < 1e-12);
});

test('a mild sunny day scores low (Calm, under 20)', () => {
  const r = impact('mildSunny');
  assert.ok(r.score < 20, `mild day scored ${r.score}`);
  assert.equal(r.band.label, 'Calm');
});

test('a 10°F blizzard with 40 mph gusts scores high (Severe, 70+) with no alert', () => {
  const r = impact('blizzard');
  assert.ok(r.score >= 70, `blizzard scored ${r.score}`);
  assert.equal(r.floor, null, 'no alert floor involved');
  assert.ok(r.score > 10 * impact('mildSunny').score);
});

test('a historic storm scores well above 100', () => {
  const blizzard78 = impact('historicBlizzard');
  assert.ok(blizzard78.score >= 105, `1978 blizzard scored ${blizzard78.score}`);
  assert.equal(blizzard78.band.label, 'Extreme');
  const hurricane = impact('hurricane');
  assert.ok(hurricane.score >= 200, `hurricane scored ${hurricane.score}`);
});

test('freezing rain with otherwise calm conditions still scores high (Severe, 70+)', () => {
  const ice = impact('freezingRainCalm');
  const rain = impact('coldRainTwin');
  assert.ok(ice.score >= 70, `freezing rain scored ${ice.score}`);
  assert.equal(ice.floor, null, 'no alert floor involved');
  // the calm factors really are calm
  for (const k of ['wind', 'gust', 'thunder', 'airQuality', 'humidity', 'uv', 'pressure']) {
    assert.equal(pts(ice, k), 0, `${k} should be 0`);
  }
  // same water falling as plain rain is far less intense
  assert.ok(ice.score > 4 * rain.score, `ice ${ice.score} vs rain ${rain.score}`);
});

test('a Warning sets a minimum of 75, the weather adds a quarter on top, and it never caps', () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const warning = { event: 'Winter Storm Warning', severity: 'Severe', onset: '2026-12-10T12:00:00Z', ends: '2026-12-11T12:00:00Z' };
  const calm = computeImpact({ ...SCENARIOS.mildSunny.conditions, alerts: [warning] }, { at: now });
  assert.ok(Math.abs(calm.score - (ALERT_FLOORS.warning + WEATHER_ON_TOP * calm.raw)) < 1e-9);
  assert.ok(calm.floorApplied);
  assert.ok(calm.raw < 20, 'raw weather score is still shown separately');

  const historic = computeImpact({ ...SCENARIOS.historicBlizzard.conditions, alerts: [warning] }, { at: now });
  assert.equal(historic.score, historic.raw, 'scores above the floor are untouched');
  assert.ok(historic.score > 100);
});

test('alert minimums: Advisory 40, Watch 55, Warning 75, Extreme/Emergency 90; statements and non-weather alerts 0', () => {
  assert.equal(alertFloor({ event: 'Winter Weather Advisory', severity: 'Moderate' }).floor, 40);
  assert.equal(alertFloor({ event: 'Winter Storm Watch', severity: 'Moderate' }).floor, 55);
  assert.equal(alertFloor({ event: 'Tornado Watch', severity: 'Severe' }).floor, 55);
  assert.equal(alertFloor({ event: 'Severe Thunderstorm Warning', severity: 'Severe' }).floor, 75);
  assert.equal(alertFloor({ event: 'Extreme Wind Warning', severity: 'Extreme' }).floor, 90);
  assert.equal(alertFloor({ event: 'Flash Flood Warning', severity: 'Severe', damageThreat: 'CATASTROPHIC' }).floor, 90);
  assert.equal(alertFloor({ event: 'Special Weather Statement', severity: 'Moderate' }).floor, 0);
  assert.equal(alertFloor({ event: 'Child Abduction Emergency', severity: 'Severe' }).floor, 0);
});

test('an alert whose hazard has not started yet does not floor the current score', () => {
  const tomorrow = { event: 'Winter Storm Warning', severity: 'Severe', onset: '2026-12-11T12:00:00Z', ends: '2026-12-12T12:00:00Z' };
  const r = computeImpact({ ...SCENARIOS.mildSunny.conditions, alerts: [tomorrow] }, { at: Date.parse('2026-12-10T18:00:00Z') });
  assert.equal(r.floor, null);
  assert.ok(r.score < 20);
  const later = computeImpact({ ...SCENARIOS.mildSunny.conditions, alerts: [tomorrow] }, { at: Date.parse('2026-12-11T13:00:00Z') });
  assert.ok(Math.abs(later.score - (75 + later.raw / 4)) < 1e-9);
});

test('Tornado Warnings: minimum 100, 125 when confirmed, 150 considerable, 200 for a Tornado Emergency', () => {
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Severe' }).floor, TORNADO_FLOORS.warning);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Extreme' }).floor, 100);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Extreme', tornadoDetection: 'OBSERVED' }).floor, 125);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Extreme', tornadoDetection: 'OBSERVED', tornadoDamageThreat: 'CONSIDERABLE' }).floor, 150);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Extreme', tornadoDamageThreat: 'CATASTROPHIC' }).floor, 200);
});

test('two Tornado Warnings in different weather no longer read the same', () => {
  const warn = { event: 'Tornado Warning', severity: 'Extreme' };
  const a = computeImpact({ ...SCENARIOS.muggyThunder.conditions, alerts: [warn] });
  const b = computeImpact({ ...SCENARIOS.severeHail.conditions, hailIn: 0, alerts: [warn] });
  assert.ok(a.score >= 100 && b.score >= 100);
  assert.ok(b.score - a.score > 3, `${a.score} vs ${b.score}`);
  assert.ok(Math.abs((b.score - a.score) - (b.raw - a.raw) / 4) < 1e-9, 'they differ by a quarter of their weather difference');
});

test('when the weather alone beats minimum + a quarter, the weather is the score', () => {
  const r = computeImpact({ ...SCENARIOS.historicBlizzard.conditions, alerts: [{ event: 'Blizzard Warning', severity: 'Severe' }] });
  assert.equal(r.score, r.raw);
  assert.equal(r.floorApplied, false);
});

/* ---------------- Linearity: doubling the excess doubles the points ---------------- */

// For each factor: a baseline with every input calm, then the factor's input set
// to onset + e and onset + 2e (onset − e / − 2e for visibility, where lower is worse).
const CALM = {
  tempF: 65, feelsLikeF: 65, windMph: 0, gustMph: 0, precipRateIn: 0, precipTypes: [],
  visibilityMi: 10, thunderPct: 0, ice12hIn: 0, snow12hIn: 0, aqi: 0, dewPointF: 40,
  uvIndex: 0, skyPct: 0, pressureChange3hMb: 0, hailIn: 0, alerts: [],
};
const LINEAR_CASES = [
  // [factor key, input field, onset, excess e, direction]
  ['thermal', 'feelsLikeF', 55, 7, -1],   // cold side
  ['thermal', 'feelsLikeF', 75, 6, +1],   // heat side
  ['precip', 'precipRateIn', 0, 0.07, +1],
  ['gust', 'gustMph', 15, 11, +1],
  ['wind', 'windMph', 10, 8, +1],
  ['visibility', 'visibilityMi', 5, 1.5, -1],
  ['thunder', 'thunderPct', 15, 20, +1],
  ['ice', 'ice12hIn', 0, 0.1, +1],
  ['snow', 'snow12hIn', 0, 2.5, +1],
  ['airQuality', 'aqi', 50, 35, +1],
  ['humidity', 'dewPointF', 60, 4, +1],
  ['uv', 'uvIndex', 2, 2.5, +1],
  ['sky', 'skyPct', 50, 20, +1],
  ['pressure', 'pressureChange3hMb', 1, 1.5, +1],
];

for (const [key, field, onset, e, dir] of LINEAR_CASES) {
  test(`linear: doubling the excess over onset doubles ${key} points (${field})`, () => {
    const one = computeImpact({ ...CALM, [field]: onset + dir * e, ...(key === 'precip' ? { precipTypes: ['rain'] } : {}) });
    const two = computeImpact({ ...CALM, [field]: onset + dir * 2 * e, ...(key === 'precip' ? { precipTypes: ['rain'] } : {}) });
    const p1 = pts(one, key), p2 = pts(two, key);
    assert.ok(p1 > 0, `${key} should score above onset`);
    assert.ok(Math.abs(p2 - 2 * p1) < 1e-9, `${key}: ${p1} → ${p2}`);
    // and the total moves by exactly the same amount (nothing else reacts)
    assert.ok(Math.abs((two.score - one.score) - p1) < 1e-9);
  });
}

test('linear: precipitation doubles for every type, including freezing rain', () => {
  for (const type of ['rain', 'snow', 'sleet', 'freezingRain']) {
    const a = pts(computeImpact({ ...CALM, precipRateIn: 0.03, precipTypes: [type] }), 'precip');
    const b = pts(computeImpact({ ...CALM, precipRateIn: 0.06, precipTypes: [type] }), 'precip');
    assert.ok(Math.abs(b - 2 * a) < 1e-9, type);
  }
});

test('no cap: factors keep climbing far past their severe reference', () => {
  const at3x = pts(computeImpact({ ...CALM, gustMph: 15 + 3 * (58 - 15) }), 'gust');
  assert.ok(Math.abs(at3x - 3 * weight('gust')) < 1e-9, 'gust at 3× reference excess = 3× weight');
  const at10x = pts(computeImpact({ ...CALM, precipRateIn: 3.0, precipTypes: ['rain'] }), 'precip');
  assert.ok(Math.abs(at10x - 10 * weight('precip')) < 1e-9, '3 in/hr of rain = 10 × the precipitation weight');
  assert.equal(linearScale(1000, 0, 1), 1000);
});

test('linear: Anomaly points double when |z| doubles', () => {
  // σ = 10 is above every factor's σ floor, so z = (value − 10) / 10 exactly
  const climo = Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, { mean: 10, std: 10, n: 400 }]));
  const base = Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, 10]));
  const a = computeAnomaly({ ...base, feelsLikeF: 10 + 10 * 1.5 }, climo);
  const b = computeAnomaly({ ...base, feelsLikeF: 10 + 10 * 3 }, climo);
  assert.ok(Math.abs(b.score - 2 * a.score) < 1e-9);
  // 3σ on every factor = 100; 6σ = 200 (no cap)
  const all3 = computeAnomaly(Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, 10 + 30])), climo);
  assert.ok(Math.abs(all3.score - 100) < 1e-9);
  const all6 = computeAnomaly(Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, 10 - 60])), climo);
  assert.ok(Math.abs(all6.score - 200) < 1e-9);
});

test('missing data: unavailable factors are flagged and the rest still score', () => {
  const c = { ...SCENARIOS.blizzard.conditions, aqi: null, uvIndex: null, thunderPct: undefined };
  const r = computeImpact(c);
  assert.deepEqual(r.missing.sort(), ['airQuality', 'thunder', 'uv']);
  assert.ok(Math.abs(r.score - impact('blizzard').score) < 1e-9, 'those factors were 0 in this scenario anyway');

  const climo = Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, { mean: 0, std: 1, n: 400 }]));
  const an = computeAnomaly({ feelsLikeF: 3 }, climo); // only one factor available
  assert.equal(an.factors.filter((f) => !f.missing).length, 1);
  assert.ok(Math.abs(an.score - 100) < 1e-9, 'weights renormalise over what loaded');
});

test('feels-like formulas match NWS reference values', () => {
  assert.equal(Math.round(windChillF(0, 15)), -19);   // NWS chart
  assert.equal(Math.round(windChillF(10, 30)), -12);
  assert.equal(Math.round(heatIndexF(96, 65)), 121);   // NWS chart
  assert.equal(Math.round(heatIndexF(90, 50)), 95);
  assert.equal(feelsLikeF(60, 50, 20), 60);            // mild: air temperature
});

test('bands: Calm, Noticeable, Rough, Severe, Extreme, then Violent, Destructive, Catastrophic and an open-ended Apocalyptic', () => {
  const cases = [
    [0, 'Calm'], [19.99, 'Calm'], [20, 'Noticeable'], [40, 'Rough'], [70, 'Severe'],
    [100, 'Extreme'], [149.99, 'Extreme'], [150, 'Violent'], [200, 'Destructive'],
    [300, 'Catastrophic'], [500, 'Apocalyptic'], [5000, 'Apocalyptic'], [1e9, 'Apocalyptic'],
  ];
  for (const [score, label] of cases) assert.equal(bandFor(score).label, label, `score ${score}`);
  assert.equal(bandRange(BANDS.length - 1), '500+', 'top band has no upper edge');
  assert.equal(bandRange(4), '100–150');
  // each band starts where the previous one ends, in increasing order
  for (let i = 1; i < BANDS.length; i++) assert.ok(BANDS[i].min > BANDS[i - 1].min);
});

test('the sample storms land in the new upper tiers', () => {
  assert.equal(impact('historicBlizzard').band.label, 'Extreme');   // ~112
  assert.equal(impact('hurricane').band.label, 'Destructive');      // ~227
});

/* ---------------- Hail ---------------- */

test('hail is scored on size²: ½ in starts it, 1 in is severe, 2 in is 5× severe', () => {
  const at = (d) => computeImpact({ ...CALM, hailIn: d }).factors.find((f) => f.key === 'hail');
  assert.equal(at(0.5).points, 0);
  assert.equal(at(0.25).points, 0);
  assert.ok(Math.abs(at(1).s - 1) < 1e-12);
  assert.ok(Math.abs(at(2).s - 5) < 1e-12);
  assert.ok(Math.abs(at(2).points - 5 * weight('hail')) < 1e-9);
  // linear in size²: doubling the excess of size² over the onset doubles the points
  const one = at(Math.sqrt(0.25 + 1)).points, two = at(Math.sqrt(0.25 + 2)).points;
  assert.ok(Math.abs(two - 2 * one) < 1e-9);
  assert.equal(computeImpact({ ...CALM, hailIn: null }).missing.includes('hail'), true);
});

test('2 in hail scores well above a heavy snowstorm, and bigger hail keeps climbing', () => {
  const snow = impact('heavySnow');
  const hail = impact('severeHail');
  assert.ok(snow.score >= 55 && snow.score < 70, `snow ${snow.score}`);
  assert.ok(hail.score >= 100, `2 in hail ${hail.score}`);
  assert.ok(hail.score > snow.score + 30);
  const sizes = [1, 1.75, 2, 2.75, 4].map((d) => computeImpact({ ...SCENARIOS.severeHail.conditions, hailIn: d }).score);
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] > sizes[i - 1]);
  assert.ok(sizes[4] < impact('hurricane').score * 1.3, 'softball hail stays in the same league as a hurricane eyewall');
});

test('hail size is read from NWS warnings and station remarks', () => {
  assert.equal(parseHailSize('2.00'), 2);
  assert.equal(parseHailSize('Up to 1.75'), 1.75);
  assert.equal(parseHailSize(null), null);
  assert.equal(hailSizeFromMetar('KXYZ 101853Z 27025G45KT 1SM +TSGR BR OVC010 RMK AO2 GR 1 3/4'), 1.75);
  assert.equal(hailSizeFromMetar('KXYZ 101853Z 1SM TSGR RMK AO2 GR 3/4'), 0.75);
  assert.equal(hailSizeFromMetar('KXYZ 101853Z 1SM TSGR RMK AO2 GR 2'), 2);
  assert.equal(hailSizeFromMetar('KXYZ 101853Z 1SM TSGR RMK AO2 PK WND 27050/1850'), null);
});
