import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeImpact, computeAnomaly, IMPACT_FACTORS, ANOMALY_FACTORS, ALERT_FLOORS,
  linearScale, bandFor, bandRange, BANDS, feelsLikeF, windChillF, heatIndexF, alertFloor, alertExclusion, COMBINATIONS,
  stormReportsRow, stormReportKind,
} from '../js/scoring.js';
import { SCENARIOS } from './scenarios.mjs';

const impact = (name, opts) => computeImpact(SCENARIOS[name].conditions, opts);
const pts = (result, key) => result.factors.find((f) => f.key === key).points;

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
  assert.ok(blizzard78.score >= 115, `1978 blizzard scored ${blizzard78.score}`);
  assert.ok(blizzard78.score >= 100 && bandFor(blizzard78.score).min >= 100, 'in a tier above Severe');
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

test('a Warning lifts the score to its floor (75) and a floor never caps', () => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const warning = { event: 'Winter Storm Warning', severity: 'Severe', onset: '2026-12-10T12:00:00Z', ends: '2026-12-11T12:00:00Z' };
  const calm = computeImpact({ ...SCENARIOS.mildSunny.conditions, alerts: [warning] }, { at: now });
  assert.equal(calm.score, ALERT_FLOORS.warning);
  assert.ok(calm.floorApplied);
  assert.ok(calm.raw < 20, 'raw weather score is still shown separately');

  const historic = computeImpact({ ...SCENARIOS.historicBlizzard.conditions, alerts: [warning] }, { at: now });
  assert.equal(historic.score, historic.raw, 'scores above the floor are untouched');
  assert.ok(historic.score > 100);
});

test('alert floors: Advisory 40, Watch 55, Warning 75, Extreme/Emergency 90; statements and non-weather alerts 0', () => {
  assert.equal(alertFloor({ event: 'Winter Weather Advisory', severity: 'Moderate' }).floor, 40);
  assert.equal(alertFloor({ event: 'Winter Storm Watch', severity: 'Moderate' }).floor, 55);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Severe' }).floor, 75);
  assert.equal(alertFloor({ event: 'Tornado Warning', severity: 'Extreme' }).floor, 90);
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
  assert.equal(later.score, 75);
});

/* ---------------- Linearity: doubling the excess doubles the points ---------------- */

// For each factor: a baseline with every input calm, then the factor's input set
// to onset + e and onset + 2e (onset − e / − 2e for visibility, where lower is worse).
const CALM = {
  tempF: 65, feelsLikeF: 65, windMph: 0, gustMph: 0, precipRateIn: 0, precipTypes: [],
  visibilityMi: 10, thunderPct: 0, ice12hIn: 0, snow12hIn: 0, aqi: 0, dewPointF: 40,
  uvIndex: 0, skyPct: 0, pressureChange3hMb: 0, alerts: [],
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
  assert.ok(Math.abs(at3x - 3 * 9) < 1e-9, 'gust at 3× reference excess = 3× weight');
  const at10x = pts(computeImpact({ ...CALM, precipRateIn: 3.0, precipTypes: ['rain'] }), 'precip');
  assert.ok(Math.abs(at10x - 200) < 1e-9, '3 in/hr of rain = 10 × 20 points');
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
  assert.equal(impact('historicBlizzard').band.label, 'Violent');   // ~197 with the blowing-snow bonus
  assert.equal(impact('hurricane').band.label, 'Destructive');      // ~253
});

/* ---------------- Combination bonuses ("worse together") ---------------- */

const combo = (r, key) => r.factors.find((f) => f.key === key);
const singlesTotal = (r) => r.factors.filter((f) => !f.combo).reduce((t, f) => t + f.points, 0);

test('combination bonuses: none when only one of the two hazards is present', () => {
  const windOnly = computeImpact({ ...CALM, gustMph: 50, windMph: 35 });
  const snowOnly = computeImpact({ ...CALM, precipRateIn: 0.08, precipTypes: ['snow'], snow12hIn: 8 });
  for (const r of [windOnly, snowOnly]) {
    for (const k of COMBINATIONS) assert.equal(combo(r, k.key).points, 0, k.key);
    assert.ok(Math.abs(r.score - singlesTotal(r)) < 1e-9);
  }
});

test('combination bonuses: wind and snow together score more than wind + snow apart', () => {
  const wind = { gustMph: 40, windMph: 30 };
  const snow = { precipRateIn: 0.08, precipTypes: ['snow'], snow12hIn: 10 };
  const apart = computeImpact({ ...CALM, ...wind }).score + computeImpact({ ...CALM, ...snow }).score;
  const together = computeImpact({ ...CALM, ...wind, ...snow });
  const bonus = combo(together, 'blowingSnow');
  assert.ok(bonus.points > 0);
  assert.ok(Math.abs(together.score - (apart + bonus.points)) < 1e-9, 'together = apart + the bonus');
  // bonus = weight × s_gust × (s_snowfall + s_new_snow)
  const sGust = (40 - 15) / (58 - 15), sSnow = (0.08 * 6) / 0.30 + 10 / 6;
  assert.ok(Math.abs(bonus.points - 10 * sGust * sSnow) < 1e-9);
});

test('combination bonuses stay linear in each hazard when the other is held fixed', () => {
  const base = { ...CALM, precipRateIn: 0.05, precipTypes: ['snow'] };
  const g = (excess) => combo(computeImpact({ ...base, gustMph: 15 + excess }), 'blowingSnow').points;
  assert.ok(Math.abs(g(20) - 2 * g(10)) < 1e-9, 'double the gust excess, double the bonus');
  const r = (rate) => combo(computeImpact({ ...CALM, gustMph: 45, precipRateIn: rate, precipTypes: ['snow'] }), 'blowingSnow').points;
  assert.ok(Math.abs(r(0.1) - 2 * r(0.05)) < 1e-9, 'double the snowfall rate, double the bonus');
  // and no cap: far past both benchmarks it keeps growing
  assert.ok(g(43 * 5) > 10 * 5, 'gusts 5× past severe with steady snow: bonus well past its weight');
});

test('combination bonuses: each pair is wired to the right hazards', () => {
  const ice = computeImpact({ ...CALM, gustMph: 58, ice12hIn: 0.25 });
  assert.ok(Math.abs(combo(ice, 'iceWind').points - 6) < 1e-9, 'gusts and ice both at severe = weight 6');
  const storm = computeImpact({ ...CALM, gustMph: 58, thunderPct: 75 });
  assert.ok(Math.abs(combo(storm, 'stormWind').points - 6) < 1e-9);
  const flood = computeImpact({ ...CALM, precipRateIn: 0.30, precipTypes: ['rain'], thunderPct: 75 });
  assert.ok(Math.abs(combo(flood, 'flashFlood').points - 4) < 1e-9);
  // a rain/snow mix counts its snow for blowing snow and its rain (not ×6) for flooding
  const mix = computeImpact({ ...CALM, gustMph: 58, precipRateIn: 0.30, precipTypes: ['rain', 'snow'], thunderPct: 75 });
  assert.ok(Math.abs(combo(mix, 'blowingSnow').points - 10 * 6) < 1e-9);
  assert.ok(Math.abs(combo(mix, 'flashFlood').points - 4) < 1e-9);
});

test('combination bonuses: a missing input skips the bonus without flagging extra missing factors', () => {
  const r = computeImpact({ ...SCENARIOS.blizzard.conditions, gustMph: null, windMph: null });
  assert.ok(combo(r, 'blowingSnow').missing);
  assert.deepEqual(r.missing.sort(), ['gust', 'wind']);
});

test('only alerts about the weather you are in set a floor', () => {
  const floor = (event, severity = 'Moderate') => alertFloor({ event, severity }).floor;
  // count: storms, flash floods, wind, winter, cold/heat, fog/smoke/dust, tropical
  for (const [event, expected] of [
    ['Tornado Warning', 75], ['Severe Thunderstorm Watch', 55], ['Flash Flood Warning', 75], ['Flood Watch', 55],
    ['High Wind Warning', 75], ['Wind Advisory', 40], ['Winter Storm Warning', 75], ['Blizzard Warning', 75],
    ['Ice Storm Warning', 75], ['Winter Weather Advisory', 40], ['Lake Effect Snow Warning', 75], ['Snow Squall Warning', 75],
    ['Freezing Rain Advisory', 40], ['Freezing Fog Advisory', 40], ['Cold Weather Advisory', 40], ['Extreme Cold Warning', 75],
    ['Heat Advisory', 40], ['Extreme Heat Warning', 75], ['Dense Fog Advisory', 40], ['Dense Smoke Advisory', 40],
    ['Dust Storm Warning', 75], ['Tropical Storm Warning', 75], ['Hurricane Warning', 75],
  ]) assert.equal(floor(event), expected, event);
  // don't count: crops, fire danger, water levels, shore, boats, stagnation
  for (const event of [
    'Frost Advisory', 'Freeze Warning', 'Freeze Watch', 'Hard Freeze Warning', 'Red Flag Warning', 'Fire Weather Watch',
    'Air Stagnation Advisory', 'Flood Warning', 'Flood Advisory', 'Coastal Flood Warning', 'Lakeshore Flood Advisory',
    'Rip Current Statement', 'Beach Hazards Statement', 'High Surf Advisory', 'Small Craft Advisory', 'Gale Warning',
    'Storm Warning', 'Hazardous Seas Warning', 'Special Marine Warning', 'Heavy Freezing Spray Warning',
    'Hurricane Force Wind Warning', 'Tsunami Warning', 'Low Water Advisory',
  ]) {
    assert.equal(floor(event, 'Extreme'), 0, event);
    assert.ok(alertExclusion({ event }), `${event} has a reason`);
  }
  assert.equal(alertExclusion({ event: 'Tornado Warning' }), null);
});

/* ---------------- Reported storms nearby (what actually happened) ---------------- */

const report = (kind, distanceMi, extra = {}) => ({ kind, distanceMi, typetext: kind, ...extra });

test('storm reports: a tornado touching down nearby raises the score a lot', () => {
  const calm = computeImpact({ ...CALM, stormReports: [] });
  const tornado = computeImpact({ ...CALM, stormReports: [report('tornado', 3, { ef: 1 })] });
  // 20 points × closeness (1 − 3/15 = 0.8) × (4 + EF1) = 80
  assert.ok(Math.abs(tornado.score - calm.score - 80) < 1e-9, `${tornado.score - calm.score}`);
  assert.equal(tornado.missing.length, 0, 'not a missing factor');
});

test('storm reports: linear in size and in closeness, no cap', () => {
  const pts = (reports) => stormReportsRow(reports).points;
  assert.ok(Math.abs(pts([report('hail', 5, { magnitude: 2 })]) - 2 * pts([report('hail', 5, { magnitude: 1 })])) < 1e-9, 'twice the hail size, twice the points');
  // closeness 1 − d/15: 0 mi → 1, 7.5 mi → 0.5
  assert.ok(Math.abs(pts([report('windDamage', 0)]) - 2 * pts([report('windDamage', 7.5)])) < 1e-9, 'half as close, half the points');
  assert.ok(Math.abs(pts([report('windGust', 0, { magnitude: 94 })]) - 3 * 20) < 1e-9, '94 mph gust = (94 − 40)/18 = 3 units');
  assert.equal(pts([report('tornado', 15.5)]), 0, 'beyond 15 miles');
  assert.ok(pts([report('tornado', 0, { ef: 5 })]) === 180, 'EF5 at your location: 9 units, no cap');
});

test('storm reports: the strongest report of each kind counts once; different kinds add up', () => {
  const one = stormReportsRow([report('tornado', 2, { ef: 0 })]).points;
  const twice = stormReportsRow([report('tornado', 2, { ef: 0 }), report('tornado', 4, { ef: 0 })]).points;
  assert.equal(twice, one, 'two reports of the same tornado are not counted twice');
  const plusHail = stormReportsRow([report('tornado', 2, { ef: 0 }), report('hail', 2, { magnitude: 1.5 })]).points;
  assert.ok(plusHail > one);
  assert.equal(stormReportsRow(undefined), null, 'hours without a report lookup get no row');
});

test('storm report types: marine, funnel clouds and fog are left out', () => {
  assert.equal(stormReportKind('TORNADO'), 'tornado');
  assert.equal(stormReportKind('TSTM WND DMG'), 'windDamage');
  assert.equal(stormReportKind('NON-TSTM WND GST'), 'windGust');
  assert.equal(stormReportKind('FLASH FLOOD'), 'flashFlood');
  assert.equal(stormReportKind('HEAVY SNOW'), 'snow');
  assert.equal(stormReportKind('MARINE TSTM WIND'), null);
  assert.equal(stormReportKind('FUNNEL CLOUD'), null);
  assert.equal(stormReportKind('FOG'), null);
});
