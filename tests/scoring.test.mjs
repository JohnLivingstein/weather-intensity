import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeImpact, computeAnomaly, IMPACT_FACTORS, ANOMALY_FACTORS, ALERT_FLOORS, TORNADO_FLOORS, WEATHER_ON_TOP,
  linearScale, bandFor, bandRange, BANDS, feelsLikeF, windChillF, heatIndexF, alertFloor, alertExclusion, COMBINATIONS,
  stormReportsRow, stormReportKind,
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
  assert.ok(r.raw >= 70, `the weather alone scores ${r.raw}`);
  assert.equal(r.floor?.alert?.fromWeather, true, 'no issued alert: any minimum comes from the weather itself');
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
  assert.equal(ice.floor.alert.event, 'Ice Storm Warning–level ice', '¼ in of ice meets the Ice Storm Warning criterion, issued or not');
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
  assert.equal(alertFloor({ event: 'Flash Flood Warning', severity: 'Severe', damageThreat: 'CATASTROPHIC' }).floor, 150, 'a Flash Flood Emergency');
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

test('an hourly score counts a warning that falls between the hour marks', () => {
  const warn = { event: 'Tornado Warning', severity: 'Extreme', onset: '2026-05-17T22:07:00Z', ends: '2026-05-17T22:45:00Z', maxHailSizeIn: 1.75 };
  const hour = Date.parse('2026-05-17T22:00:00Z');
  const c = { ...SCENARIOS.mildSunny.conditions, alerts: [warn] };
  assert.equal(computeImpact(c, { at: hour }).floor, null, 'not in effect at 6:00 exactly');
  const r = computeImpact(c, { at: hour, span: 3600e3 });
  assert.equal(r.floor.floor, 100, 'in effect during the 6 PM hour');
  assert.equal(computeImpact(c, { at: hour + 3600e3, span: 3600e3 }).floor, null, 'over before the 7 PM hour');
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
    // and the weather total moves by exactly the same amount (nothing else reacts)
    assert.ok(Math.abs((two.raw - one.raw) - p1) < 1e-9);
  });
}

test('wind counts by speed up to the warning level and by speed² past it', () => {
  for (const [key, field, onset, light, ref] of [['gust', 'gustMph', 15, 10, 58], ['wind', 'windMph', 10, 5, 40]]) {
    const at = (mph) => computeImpact({ ...CALM, [field]: mph });
    // below the benchmark: plain mph from the light onset, so double the excess speed, double the points
    const half = (light + ref) / 2, quarter = light + (ref - light) / 4;
    assert.ok(Math.abs(pts(at(half), key) - 2 * pts(at(quarter), key)) < 1e-9, `${key} linear in mph below ${ref}`);
    assert.ok(Math.abs(pts(at(half), key) - weight(key) / 2) < 1e-9, `${key} halfway in mph = half the weight`);
    // past it: speed², so double the excess of speed² over onset², double the points
    const speed = (excess) => Math.sqrt(onset ** 2 + excess);
    const base = ref ** 2 - onset ** 2;
    const p1 = pts(at(speed(1.5 * base)), key), p2 = pts(at(speed(3 * base)), key);
    assert.ok(Math.abs(p2 - 2 * p1) < 1e-9, `${key}: ${p1} → ${p2}`);
    // the benchmarks: at onset 0, at the NWS criterion exactly the full weight, from either side
    assert.equal(pts(at(light), key), 0);
    assert.ok(pts(at(onset), key) > 0, `${key} already counts at ${onset} mph (since v38)`);
    assert.ok(Math.abs(pts(at(ref), key) - weight(key)) < 1e-9, `${key} at ${ref} mph = full weight`);
    assert.ok(Math.abs(pts(at(ref + 1e-9), key) - weight(key)) < 1e-6, `${key} has no jump at ${ref} mph`);
  }
  // force grows with speed²: a 231 mph gust is (231² − 15²) ÷ (58² − 15²) ≈ 16.9 times severe, not 5
  const record = computeImpact({ ...CALM, gustMph: 231 }).factors.find((f) => f.key === 'gust');
  assert.ok(Math.abs(record.s - (231 ** 2 - 225) / (58 ** 2 - 225)) < 1e-12);
  assert.equal(record.speedMph, 231);
  assert.equal(record.display, '231 mph');
  // below the benchmark it counts as plain mph, above it more
  assert.ok(Math.abs(pts(computeImpact({ ...CALM, gustMph: 40 }), 'gust') - 8 * (40 - 10) / 48) < 1e-9);
  assert.ok(pts(computeImpact({ ...CALM, gustMph: 80 }), 'gust') > 8 * (80 - 15) / 43);
});

test('linear: precipitation doubles for every type, including freezing rain', () => {
  for (const [type, lo] of [['rain', 0.03], ['snow', 0.03], ['sleet', 0.01], ['freezingRain', 0.005]]) {
    const a = pts(computeImpact({ ...CALM, precipRateIn: lo, precipTypes: [type] }), 'precip');
    const b = pts(computeImpact({ ...CALM, precipRateIn: 2 * lo, precipTypes: [type] }), 'precip');
    assert.ok(Math.abs(b - 2 * a) < 1e-9, type);
  }
});

test('freezing rain and sleet count at their multiplier up to their severe rate, then like snow (× 6)', () => {
  const at = (type, rate) => computeImpact({ ...CALM, precipRateIn: rate, precipTypes: [type] }).factors.find((f) => f.key === 'precip');
  assert.ok(Math.abs(at('freezingRain', 0.012).value - 0.012 * 25) < 1e-12, 'at its severe rate: × 25');
  assert.ok(Math.abs(at('freezingRain', 0.10).value - (0.012 * 25 + 0.088 * 6)) < 1e-12);
  assert.ok(Math.abs(at('sleet', 0.10).value - (0.025 * 12 + 0.075 * 6)) < 1e-12);
  // still a straight line beyond it: each extra 0.1 in/hr adds the same
  const d1 = at('freezingRain', 0.2).value - at('freezingRain', 0.1).value, d2 = at('freezingRain', 0.3).value - at('freezingRain', 0.2).value;
  assert.ok(Math.abs(d1 - d2) < 1e-12 && Math.abs(d1 - 0.6) < 1e-12);
  // 0.25 in/hr of freezing rain no longer outscores an EF5 tornado report (180 points on its own)
  assert.ok(at('freezingRain', 0.25).points < 180);
  assert.equal(at('freezingRain', 0.10).display, '0.10 in/hr: 0.012 as freezing rain × 25 + 0.088 more × 6 = 0.83');
});

test('no cap: factors keep climbing far past their severe reference', () => {
  const at3x = pts(computeImpact({ ...CALM, gustMph: Math.sqrt(15 ** 2 + 3 * (58 ** 2 - 15 ** 2)) }), 'gust');
  assert.ok(Math.abs(at3x - 3 * weight('gust')) < 1e-9, 'gust at 3× the reference excess of speed² = 3× weight');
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

test('bands: Calm, Noticeable, Rough, Severe, then Violent, Destructive, Extreme, Catastrophic and an open-ended Apocalyptic', () => {
  const cases = [
    [0, 'Calm'], [19.99, 'Calm'], [20, 'Noticeable'], [40, 'Rough'], [70, 'Severe'],
    [100, 'Violent'], [149.99, 'Violent'], [150, 'Destructive'], [200, 'Extreme'], [299.99, 'Extreme'],
    [300, 'Catastrophic'], [500, 'Apocalyptic'], [5000, 'Apocalyptic'], [1e9, 'Apocalyptic'],
  ];
  for (const [score, label] of cases) assert.equal(bandFor(score).label, label, `score ${score}`);
  assert.equal(bandRange(BANDS.length - 1), '500+', 'top band has no upper edge');
  assert.equal(bandRange(4), '100–150');
  // each band starts where the previous one ends, in increasing order
  for (let i = 1; i < BANDS.length; i++) assert.ok(BANDS[i].min > BANDS[i - 1].min);
  // the ids saved days store (and colours use) never move, even though v32 renamed the bands
  assert.deepEqual(BANDS.map((b) => b.key), ['calm', 'noticeable', 'rough', 'severe', 'extreme', 'violent', 'destructive', 'catastrophic', 'apocalyptic']);
  assert.equal(BANDS.find((b) => b.key === 'extreme').label, 'Violent', 'a day saved at 120 as "extreme" now reads Violent');
});

test('the sample storms land in the new upper tiers', () => {
  assert.equal(impact('historicBlizzard').band.label, 'Destructive'); // ~160 with the blowing-snow bonus
  assert.equal(impact('hurricane').band.label, 'Catastrophic');     // ~306: 140 mph gusts scored on speed²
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
  assert.ok(snow.score >= 70 && snow.score < 100, `snow ${snow.score} (9 in in 12 h: Winter Storm Warning level)`);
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

/* ---------------- Combination bonuses ("worse together") ---------------- */

const combo = (r, key) => r.factors.find((f) => f.key === key);
const singlesTotal = (r) => r.factors.filter((f) => !f.combo).reduce((t, f) => t + f.points, 0);

test('combination bonuses: none when only one of the two hazards is present', () => {
  const windOnly = computeImpact({ ...CALM, gustMph: 50, windMph: 35 });
  const snowOnly = computeImpact({ ...CALM, precipRateIn: 0.08, precipTypes: ['snow'], snow12hIn: 8 });
  for (const r of [windOnly, snowOnly]) {
    for (const k of COMBINATIONS) assert.equal(combo(r, k.key).points, 0, k.key);
    assert.ok(Math.abs(r.raw - singlesTotal(r)) < 1e-9);
  }
});

test('combination bonuses: wind and snow together score more than wind + snow apart', () => {
  const wind = { gustMph: 40, windMph: 30 };
  const snow = { precipRateIn: 0.08, precipTypes: ['snow'], snow12hIn: 10 };
  const apart = computeImpact({ ...CALM, ...wind }).raw + computeImpact({ ...CALM, ...snow }).raw;
  const together = computeImpact({ ...CALM, ...wind, ...snow });
  const bonus = combo(together, 'blowingSnow');
  assert.ok(bonus.points > 0);
  assert.ok(Math.abs(together.raw - (apart + bonus.points)) < 1e-9, 'together = apart + the bonus');
  // bonus = weight × s_gust × the larger of s_snowfall and s_new_snow (adding both counted the same snow twice)
  const sGust = (40 - 10) / (58 - 10), sSnow = Math.max((0.08 * 6) / 0.30, 10 / 6);
  assert.ok(Math.abs(bonus.points - 10 * sGust * sSnow) < 1e-9);
});

test('combination bonuses stay linear in each hazard when the other is held fixed', () => {
  const base = { ...CALM, precipRateIn: 0.05, precipTypes: ['snow'] };
  // below 58 mph gusts count by speed, so the bonus is a straight line in the excess over 10 mph
  const g = (mph) => combo(computeImpact({ ...base, gustMph: mph }), 'blowingSnow').points;
  assert.ok(Math.abs(g(50) - 2 * g(30)) < 1e-9, 'double the gust excess, double the bonus');
  // past 58 mph, on speed²: a straight line in the excess of speed² over 15²
  const g2 = (excess) => g(Math.sqrt(15 ** 2 + excess));
  assert.ok(Math.abs(g2(8000) - 2 * g2(4000)) < 1e-9, 'past severe: double the speed² excess, double the bonus');
  const r = (rate) => combo(computeImpact({ ...CALM, gustMph: 45, precipRateIn: rate, precipTypes: ['snow'] }), 'blowingSnow').points;
  assert.ok(Math.abs(r(0.1) - 2 * r(0.05)) < 1e-9, 'double the snowfall rate, double the bonus');
  // and no cap: far past both benchmarks it keeps growing
  assert.ok(g2((58 ** 2 - 15 ** 2) * 5) > 10 * 5, 'gusts 5× past severe with steady snow: bonus well past its weight');
});

test('combination bonuses: each pair is wired to the right hazards', () => {
  const ice = computeImpact({ ...CALM, gustMph: 58, ice12hIn: 0.25 });
  assert.ok(Math.abs(combo(ice, 'iceWind').points - 6) < 1e-9, 'gusts and ice both at severe = weight 6');
  const storm = computeImpact({ ...CALM, gustMph: 58, thunderPct: 75 });
  assert.ok(Math.abs(combo(storm, 'stormWind').points - 6) < 1e-9);
  const flood = computeImpact({ ...CALM, precipRateIn: 0.30, precipTypes: ['rain'], thunderPct: 75 });
  assert.ok(Math.abs(combo(flood, 'flashFlood').points - 4) < 1e-9);
  // a rain/snow mix is split by temperature (34.5 °F: half and half): its snow half counts for
  // blowing snow, its rain half (not ×6) for flooding, and no water counts as both
  const mix = computeImpact({ ...CALM, tempF: 34.5, gustMph: 58, precipRateIn: 0.30, precipTypes: ['rain', 'snow'], thunderPct: 75 });
  assert.ok(Math.abs(combo(mix, 'blowingSnow').points - 10 * 3) < 1e-9);
  assert.ok(Math.abs(combo(mix, 'flashFlood').points - 4 * 0.5) < 1e-9);
});

test('a rain/snow mix is split by temperature: all rain at 37 °F, all snow at 32 °F, never both', async () => {
  const { mixSnowShare, precipParts } = await import('../js/scoring.js');
  assert.equal(mixSnowShare(['rain', 'snow'], 40), 0);
  assert.equal(mixSnowShare(['rain', 'snow'], 37), 0);
  assert.equal(mixSnowShare(['rain', 'snow'], 34.5), 0.5);
  assert.equal(mixSnowShare(['rain', 'snow'], 32), 1);
  assert.equal(mixSnowShare(['rain', 'snow'], null), 0.5);
  assert.equal(mixSnowShare(['snow'], 40), null);
  assert.equal(mixSnowShare(['rain', 'snow', 'sleet'], 33), null, 'icy mixes keep their worst type');
  const mix = (tempF) => ({ ...CALM, tempF, feelsLikeF: tempF - 9, gustMph: 35.7, windMph: 20, precipRateIn: 0.079, precipTypes: ['rain', 'snow'] });
  // Dec 23, 2026 forecast: a 40 °F mix. Before v41: 0.079 × 6 as snow (28.4 points), blowing snow, and the full wind-driven rain bonus too.
  const warm = computeImpact(mix(40));
  const p = warm.factors.find((f) => f.key === 'precip');
  assert.equal(p.precipType, 'rain');
  assert.ok(Math.abs(p.value - 0.079) < 1e-9);
  assert.equal(combo(warm, 'blowingSnow').points, 0);
  assert.ok(combo(warm, 'windRain').points > 0);
  // 34.5 °F: half as snow × 6, half as rain
  const half = precipParts(mix(34.5));
  assert.ok(Math.abs(half.value - (0.0395 * 6 + 0.0395)) < 1e-9);
  assert.ok(Math.abs(half.typed + half.asRain - 0.079) < 1e-12, 'every drop counted once');
  // 30 °F: all snow, and no rain left for the wind-driven rain bonus
  const cold = computeImpact(mix(30));
  assert.equal(cold.factors.find((f) => f.key === 'precip').precipType, 'snow');
  assert.equal(combo(cold, 'windRain').points, 0);
  assert.ok(warm.score < cold.score, 'the colder mix is the rougher one');
});

test('wind-driven rain: gusts × cold rain, where cold rain = how wet × how cold', () => {
  const raw = { ...CALM, tempF: 48, gustMph: 29, precipRateIn: 0.03, precipTypes: ['rain'] };
  const at = (o) => combo(computeImpact({ ...raw, ...o }), 'windRain');
  const sGust = (29 - 10) / (58 - 10);
  // Dec 12, 2026, 9 PM at Caro: 48 °F, gusts 29 mph, light rain
  assert.ok(Math.abs(at({}).points - 40 * sGust * (0.03 / 0.04) * 1) < 1e-9);
  assert.equal(at({}).b, 0.75);
  // how wet stops at 1 from 0.04 in/hr: soaked is soaked (the Precipitation factor still counts the rest)
  assert.ok(Math.abs(at({ precipRateIn: 0.04 }).points - at({ precipRateIn: 0.5 }).points) < 1e-9);
  assert.ok(Math.abs(at({ precipRateIn: 0.04 }).points - 40 * sGust) < 1e-9);
  // how cold: full at 50 °F or below, half at 55 °F, none from 60 °F
  assert.equal(at({ tempF: 35 }).b, at({ tempF: 50 }).b);
  assert.ok(Math.abs(at({ tempF: 55 }).b - 0.75 * 0.5) < 1e-9);
  assert.equal(at({ tempF: 60 }).points, 0);
  assert.equal(at({ tempF: 78 }).points, 0, 'a warm thunderstorm gets the storm bonuses instead');
  // it needs both: no wind past onset, or nothing falling, or only snow, adds nothing
  assert.equal(at({ gustMph: 9, windMph: 4 }).points, 0);
  assert.equal(at({ precipRateIn: 0, precipTypes: [] }).points, 0);
  assert.equal(at({ tempF: 30, precipTypes: ['snow'] }).points, 0, 'snow and wind is blowing snow');
  // steady cold rain with 58 mph gusts adds its full weight; stronger wind keeps adding
  assert.ok(Math.abs(at({ gustMph: 58, precipRateIn: 0.1 }).points - 40) < 1e-9);
  assert.ok(at({ gustMph: 70, precipRateIn: 0.1 }).points > 40);
  // the breakdown says how wet and how cold
  assert.match(at({}).bDetail, /how wet 0\.750 \(0\.030 in\/hr of rain ÷ 0\.04, at most 1\) × how cold 1\.000 \(48°F/);
  // no temperature at all: the bonus is skipped, nothing else is flagged
  const r = computeImpact({ ...raw, tempF: null, feelsLikeF: null });
  assert.ok(combo(r, 'windRain').missing);
  assert.ok(!r.missing.includes('windRain'));
});

test('a raw night (48 °F, gusts 29 mph, light rain) is Noticeable; a cold windy downpour is Rough', () => {
  const raw = computeImpact({ ...CALM, tempF: 48, feelsLikeF: 41.8, dewPointF: 39, windMph: 16, gustMph: 29, precipRateIn: 0.03, precipTypes: ['rain'], skyPct: 100 });
  assert.equal(raw.band.label, 'Noticeable');
  assert.ok(raw.score > 20 && raw.score < 25, String(raw.score));
  const pour = computeImpact({ ...CALM, tempF: 40, feelsLikeF: 29.4, dewPointF: 38, windMph: 25, gustMph: 40, precipRateIn: 0.3, precipTypes: ['rain'], skyPct: 100, visibilityMi: 2 });
  assert.equal(pour.band.label, 'Rough');
});

test('combination bonuses: a missing input skips the bonus without flagging extra missing factors', () => {
  const r = computeImpact({ ...SCENARIOS.blizzard.conditions, gustMph: null, windMph: null });
  assert.ok(combo(r, 'blowingSnow').missing);
  assert.deepEqual(r.missing.sort(), ['gust', 'wind']);
});

test('only alerts about the weather you are in set a minimum', () => {
  const floor = (event, severity = 'Moderate') => alertFloor({ event, severity }).floor;
  // count: storms, flash floods, wind, winter, cold/heat, fog/smoke/dust, tropical
  for (const [event, expected] of [
    ['Tornado Warning', 100], ['Severe Thunderstorm Watch', 55], ['Flash Flood Warning', 75], ['Flood Watch', 55],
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
  // 20 points × closeness (1 − 3/5 = 0.4: tornado tracks are narrow, so 5 mi, not 15) × (4 + EF1) = 40
  assert.ok(Math.abs(tornado.raw - calm.raw - 40) < 1e-9, `${tornado.raw - calm.raw}`);
  assert.equal(tornado.missing.length, 0, 'not a missing factor');
});

test('storm reports: linear in size and in closeness, no cap', () => {
  const pts = (reports) => stormReportsRow(reports).points;
  assert.ok(pts([report('hail', 2, { magnitude: 1 })]) > 0);
  assert.ok(Math.abs(pts([report('hail', 2, { magnitude: 2 })]) - 2 * pts([report('hail', 2, { magnitude: 1 })])) < 1e-9, 'twice the hail size, twice the points');
  // closeness 1 − d/15: 0 mi → 1, 7.5 mi → 0.5
  assert.ok(Math.abs(pts([report('windDamage', 0)]) - 2 * pts([report('windDamage', 7.5)])) < 1e-9, 'half as close, half the points');
  assert.ok(Math.abs(pts([report('windGust', 0, { magnitude: 94 })]) - 3 * 20) < 1e-9, '94 mph gust = (94 − 40)/18 = 3 units');
  assert.equal(pts([report('windDamage', 15.5)]), 0, 'beyond 15 miles');
  assert.equal(pts([report('tornado', 5.5)]), 0, 'tornadoes and hail: beyond 5 miles');
  assert.equal(pts([report('hail', 5.5, { magnitude: 2 })]), 0);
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

/* ---------------- Station gauge totals and snow ---------------- */

test('a gauge total counts as snow only up to what the reported intensity can hold; the rest is rain', async () => {
  const { precipParts, FROZEN_CAP_IN_HR } = await import('../js/scoring.js');
  assert.deepEqual(FROZEN_CAP_IN_HR, { light: 0.10, moderate: 0.20, heavy: 0.40 });
  const snow = (rate, cap) => precipParts({ tempF: 30, precipRateIn: rate, precipTypes: ['snow'], precipFrozenCapIn: cap });
  assert.equal(snow(0.08, 0.10).value, 0.08 * 6, 'under the cap: all snow');
  assert.ok(Math.abs(snow(0.50, 0.10).value - (0.10 * 6 + 0.40)) < 1e-12, 'over: 0.10 as snow, 0.40 as rain');
  assert.equal(snow(0.50, undefined).value, 0.50 * 6, 'forecasts and models are not capped');
  // still a straight line above the cap: each extra inch adds 1 (rain), never 6
  assert.ok(Math.abs((snow(0.9, 0.2).value - snow(0.5, 0.2).value) - 0.4) < 1e-12);
  // rain and freezing rain are measured as liquid: never capped
  assert.equal(precipParts({ tempF: 40, precipRateIn: 1.2, precipTypes: ['rain'], precipFrozenCapIn: 0.1 }).value, 1.2);
  assert.ok(Math.abs(precipParts({ tempF: 31, precipRateIn: 0.3, precipTypes: ['freezingRain'], precipFrozenCapIn: 0.1 }).value - (0.012 * 25 + 0.288 * 6)) < 1e-12, 'not capped by the gauge rule');
  // a type guessed from the temperature is capped too
  assert.ok(Math.abs(precipParts({ tempF: 33, precipRateIn: 0.6, precipTypes: [], precipFrozenCapIn: 0.2 }).value - (0.2 * 6 + 0.4)) < 1e-12);
});

test('the blowing-snow bonus only counts the water that could be snow', () => {
  const c = { ...SCENARIOS.blizzard.conditions, precipRateIn: 0.5, precipTypes: ['snow'] };
  const uncapped = computeImpact(c).factors.find((f) => f.key === 'blowingSnow').points;
  const capped = computeImpact({ ...c, precipFrozenCapIn: 0.1 }).factors.find((f) => f.key === 'blowingSnow').points;
  assert.ok(capped < uncapped);
});

/* ---------------- Weather at NWS alert criteria ---------------- */

test('weather that meets an NWS warning criterion counts as that warning, issued or not', async () => {
  const { weatherFloor } = await import('../js/scoring.js');
  const at = (x) => computeImpact({ ...CALM, ...x });
  const cases = [
    [{ gustMph: 58, windMph: 40 }, 'High Wind Warning–level wind', 75],
    [{ feelsLikeF: -25 }, 'Extreme Cold Warning–level wind chill', 75],
    [{ feelsLikeF: 105 }, 'Extreme Heat Warning–level heat', 75],
    [{ snow12hIn: 6 }, 'Winter Storm Warning–level snow', 75],
    [{ ice12hIn: 0.25 }, 'Ice Storm Warning–level ice', 75],
    [{ hailIn: 1 }, 'Severe Thunderstorm Warning–level storm', 75],
    [{ thunderPct: 100, gustMph: 58 }, 'High Wind Warning–level wind', 75],
    [{ precipRateIn: 0.05, precipTypes: ['snow'], visibilityMi: 0.25, gustMph: 35 }, 'Blizzard Warning–level snow and wind', 75],
    [{ gustMph: 46 }, 'Wind Advisory–level wind', 40],
    [{ feelsLikeF: -15 }, 'Cold Weather Advisory–level wind chill', 40],
    [{ feelsLikeF: 100 }, 'Heat Advisory–level heat', 40],
    [{ visibilityMi: 0.25 }, 'Dense Fog Advisory–level visibility', 40],
    [{ snow12hIn: 3 }, 'Winter Weather Advisory–level snow or ice', 40],
    [{ precipRateIn: 0.01, precipTypes: ['freezingRain'] }, 'Winter Weather Advisory–level snow or ice', 40],
  ];
  for (const [x, event, floor] of cases) {
    const r = at(x);
    assert.equal(weatherFloor({ ...CALM, ...x }).event, event, JSON.stringify(x));
    assert.equal(r.floor.floor, floor, event);
    assert.ok(Math.abs(r.score - Math.max(r.raw, floor + r.raw / 4)) < 1e-9, event);
  }
  // just below the criteria: nothing
  assert.equal(at({ gustMph: 45, windMph: 30, feelsLikeF: -14, visibilityMi: 0.3, snow12hIn: 2.9 }).floor, null);
});

test('a warning-level hazard alone now lands in Severe, as an issued warning would', () => {
  const highWind = computeImpact({ ...CALM, gustMph: 58, windMph: 40 });
  assert.ok(highWind.raw < 20, `the weather points alone: ${highWind.raw}`);
  assert.ok(highWind.score >= 75 && highWind.score < 100);
  // an issued alert with a higher minimum still wins, and the weather adds the same quarter on top
  const tornado = computeImpact({ ...CALM, gustMph: 58, windMph: 40, alerts: [{ event: 'Tornado Warning', severity: 'Extreme' }] });
  assert.equal(tornado.floor.floor, 100);
  assert.ok(Math.abs(tornado.score - (100 + tornado.raw / 4)) < 1e-9);
});

/* ---------------- Storm reports ---------------- */

test('rain, snow and ice totals are listed but not scored: the accumulation factors measure them', () => {
  const totals = stormReportsRow([{ kind: 'snow', magnitude: 14, distanceMi: 2 }, { kind: 'rain', magnitude: 5, distanceMi: 3 }, { kind: 'ice', magnitude: 0.5, distanceMi: 1 }]);
  assert.equal(totals.points, 0);
  const events = stormReportsRow([{ kind: 'tornado', ef: 1, distanceMi: 3 }, { kind: 'snow', magnitude: 14, distanceMi: 2 }]);
  assert.ok(Math.abs(events.points - 20 * (1 - 3 / 5) * 5) < 1e-9, 'the tornado counts; the snow total does not');
});

test('hail counts once: a hail report only adds what goes beyond the Hail factor', () => {
  const rep = [{ kind: 'hail', magnitude: 2, distanceMi: 1 }];          // 20 × 0.8 × 2 = 32 points on its own
  const alone = computeImpact({ ...CALM, stormReports: rep });
  assert.ok(Math.abs(alone.factors.find((f) => f.key === 'stormReports').points - 32) < 1e-9);
  // the warning expected 1.75 in: Hail size gives 10 × (1.75² − 0.25) / 0.75 = 37.5, more than the report
  const both = computeImpact({ ...CALM, hailIn: 1.75, stormReports: rep });
  const hailPts = both.factors.find((f) => f.key === 'hail').points;
  assert.ok(Math.abs(hailPts - 37.5) < 1e-9);
  assert.equal(both.factors.find((f) => f.key === 'stormReports').points, 0, 'the report adds nothing on top');
  assert.ok(Math.abs(both.raw - alone.raw - (37.5 - 32)) < 1e-9, 'total hail = the larger of the two');
  // a bigger report than the warning expected adds only the difference
  const big = computeImpact({ ...CALM, hailIn: 1, stormReports: [{ kind: 'hail', magnitude: 3, distanceMi: 0 }] });
  assert.ok(Math.abs(big.factors.find((f) => f.key === 'stormReports').points - (60 - 10)) < 1e-9);
});

test('damage-threat tags raise Severe Thunderstorm and Flash Flood Warnings; weather at those levels counts too', async () => {
  const { DAMAGE_FLOORS, weatherFloor } = await import('../js/scoring.js');
  assert.equal(alertFloor({ event: 'Severe Thunderstorm Warning', severity: 'Severe', damageThreat: 'CONSIDERABLE' }).floor, DAMAGE_FLOORS.considerable);
  assert.equal(alertFloor({ event: 'Severe Thunderstorm Warning', severity: 'Severe', damageThreat: 'DESTRUCTIVE' }).floor, 100);
  assert.equal(alertFloor({ event: 'Flash Flood Warning', severity: 'Severe', damageThreat: 'CONSIDERABLE' }).floor, 85);
  assert.equal(alertFloor({ event: 'Flash Flood Emergency', severity: 'Extreme' }).floor, 150);
  assert.equal(alertFloor({ event: 'Severe Thunderstorm Warning', severity: 'Severe' }).floor, 75);
  assert.equal(weatherFloor({ ...CALM, hailIn: 2.75 }).floor, 100);
  assert.equal(weatherFloor({ ...CALM, thunderPct: 100, gustMph: 72 }).floor, 85);
  assert.equal(weatherFloor({ ...CALM, hailIn: 1.75 }).event, 'Severe Thunderstorm Warning–level storm (considerable damage)');
});

/* ---------------- Anomaly: rain and snow totals by rarity ---------------- */

test('rain and snow totals are scored by rarity, not by an average and spread', async () => {
  const { inverseNormal, rarityZ, RARITY_P } = await import('../js/scoring.js');
  const { rarityTable } = await import('../js/climate.js');
  assert.ok(Math.abs(inverseNormal(0.975) - 1.959964) < 1e-5);
  assert.ok(Math.abs(inverseNormal(0.5)) < 1e-12);
  // a lopsided record: 60% dry, the rest spread up to 1 in
  const xs = [];
  for (let i = 0; i < 600; i++) xs.push(0);
  for (let i = 1; i <= 400; i++) xs.push(i / 400);
  const q = rarityTable(xs);
  assert.equal(q.length, RARITY_P.length + 2);
  assert.equal(q[0], 0.6, 'share dry');
  assert.equal(q[q.length - 1], 1, 'most on record');
  const st = { n: xs.length, q, mean: 0.2, std: 0.3 };
  // dry when dry is usual: right at normal
  assert.equal(rarityZ(0, st, 0.02).z, 0);
  // inside the record: the bell-curve point for the share that was drier
  const mid = rarityZ(0.5, st, 0.02);
  assert.ok(Math.abs(mid.p - 0.8) < 0.01, `p ${mid.p}`);
  assert.ok(Math.abs(mid.z - inverseNormal(mid.p)) < 1e-12);
  // past the record: a straight line, no cap
  const a = rarityZ(1.5, st, 0.02).z, b = rarityZ(2.0, st, 0.02).z, c = rarityZ(2.5, st, 0.02).z;
  assert.ok(rarityZ(1.5, st, 0.02).beyondRecord);
  assert.ok(Math.abs((b - a) - (c - b)) < 1e-9 && b > a);
  assert.ok(rarityZ(50, st, 0.02).z > 50, 'keeps climbing');
  // dry when dry is unusual (10% of the record): below normal
  const wetClimate = { n: 1000, q: [0.1, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8], mean: 0.2, std: 0.2 };
  assert.ok(Math.abs(rarityZ(0, wetClimate, 0.02).z - inverseNormal(0.1)) < 1e-12);
});

test('the Anomaly uses rarity for rain and snow when the normals have it, else the old average and spread', () => {
  const base = Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, { mean: 10, std: 10, n: 400 }]));
  const now = Object.fromEntries(ANOMALY_FACTORS.map((f) => [f.key, 10]));
  const q = [0.62, 0, 0, 0.02, 0.096, 0.204, 0.324, 0.518, 0.704, 0.901];
  const climo = { ...base, precip12hIn: { mean: 0.04, std: 0.1, n: 1350, q } };
  const r = computeAnomaly({ ...now, precip12hIn: 0.6 }, climo).factors.find((f) => f.key === 'precip12hIn');
  assert.ok(r.rarity && r.z > 2.3 && r.z < 2.6, `0.6 in is about 2.4σ by rarity (was 5.6σ): ${r.z}`);
  const old = computeAnomaly({ ...now, precip12hIn: 0.6 }, { ...base, precip12hIn: { mean: 0.04, std: 0.1, n: 1350 } }).factors.find((f) => f.key === 'precip12hIn');
  assert.ok(!old.rarity && Math.abs(old.z - 5.6) < 1e-9, 'normals cached before version 27 still work');
});

test('wildfire smoke: air quality at the EPA\'s Unhealthy categories counts like an alert', async () => {
  const { weatherFloor } = await import('../js/scoring.js');
  assert.equal(weatherFloor({ ...CALM, aqi: 150 }).floor, 0);
  assert.equal(weatherFloor({ ...CALM, aqi: 151 }).event, 'EPA Unhealthy–level air quality');
  assert.equal(weatherFloor({ ...CALM, aqi: 151 }).floor, 40);
  assert.equal(weatherFloor({ ...CALM, aqi: 201 }).floor, 75);
  assert.equal(weatherFloor({ ...CALM, aqi: 301 }).floor, 90);
  const smoke = computeImpact({ ...CALM, aqi: 165, visibilityMi: 0.75 });
  assert.ok(smoke.raw < 15 && smoke.score >= 40, `smoke day: ${smoke.raw} weather → ${smoke.score}`);
});
