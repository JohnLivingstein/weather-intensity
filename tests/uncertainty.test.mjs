import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, likelyRange, dewPointFromRh } from '../js/uncertainty.js';
import { rhFromDewPoint } from '../js/scoring.js';

test('percentile interpolates between ranks and ignores non-numbers', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([0, 10], 10), 1);
  assert.equal(percentile([5, NaN, 1, null, 3], 0), 1);
  assert.equal(percentile([], 50), null);
});

test('likely range is laid around our score and keeps the ensemble\'s lopsidedness', () => {
  // members mostly ~20 with a tail up to 60: "maybe a lot worse, not much better"
  const members = [16, 18, 19, 20, 20, 20, 21, 22, 25, 40, 60];
  const r = likelyRange(30, members);
  const p10 = percentile(members, 10), p50 = percentile(members, 50), p90 = percentile(members, 90);
  assert.ok(Math.abs(r.lo - (30 - (p50 - p10))) < 1e-9);
  assert.ok(Math.abs(r.hi - (30 + (p90 - p50))) < 1e-9);
  assert.ok(r.lo <= 30 && r.hi >= 30, 'always contains the score shown');
  assert.ok(r.hi - 30 > 30 - r.lo, 'wider on the high side here');
  assert.ok(Math.abs(r.plusMinus - ((p50 - p10) + (p90 - p50)) / 2) < 1e-9);
});

test('likely range: no cap on the high side, never below 0, needs enough members', () => {
  assert.equal(likelyRange(400, [100, 300, 500, 700, 900, 1100]).hi, 800, '400 + (p90 1000 − p50 600)');
  assert.equal(likelyRange(2, [0, 0, 0, 30, 30, 30]).lo, 0);
  assert.equal(likelyRange(10, [1, 2, 3]), null);
  const sure = likelyRange(12, Array(31).fill(12));
  assert.equal(sure.plusMinus, 0, 'members that agree → ±0');
});

test('dew point from humidity inverts the app\'s humidity formula', () => {
  for (const [t, td] of [[70, 55], [32, 20], [90, 74], [-5, -15]]) {
    assert.ok(Math.abs(dewPointFromRh(t, rhFromDewPoint(t, td)) - td) < 1e-6);
  }
});

test('weighted percentile: each model counts equally, however many runs it has', async () => {
  const { weightedPercentile } = await import('../js/uncertainty.js');
  // model A: 50 runs all saying 10; model B: 5 runs all saying 50
  const values = [...Array(50).fill(10), ...Array(5).fill(50)];
  const equalModels = [...Array(50).fill(1 / 50), ...Array(5).fill(1 / 5)];
  assert.equal(percentile(values, 50), 10, 'unweighted, the big model outvotes the small one');
  assert.equal(weightedPercentile(values, equalModels, 10), 10);
  assert.equal(weightedPercentile(values, equalModels, 90), 50);
  const mid = weightedPercentile(values, equalModels, 50);
  assert.ok(mid > 10 && mid < 50, `weighted median sits between the two models (${mid})`);
  // equal weights behave like an ordinary percentile at the ends and middle
  assert.equal(weightedPercentile([1, 2, 3, 4, 5], null, 50), 3);
  assert.equal(weightedPercentile([5], null, 90), 5);
  assert.equal(weightedPercentile([], null, 50), null);
});

test('likely range uses the model weights when given', () => {
  const values = [...Array(50).fill(10), ...Array(5).fill(50)];
  const weights = [...Array(50).fill(1 / 50), ...Array(5).fill(1 / 5)];
  const plain = likelyRange(20, values);
  const weighted = likelyRange(20, values, weights);
  assert.equal(plain.hi, 20, 'unweighted: the 5 high runs are outvoted, no upside');
  assert.ok(weighted.hi > 20, 'weighted: the second model\'s higher view widens the range');
});

test('finer-grid models count more: weight = 25 km ÷ grid spacing, shared by that model\'s runs', async () => {
  const { modelWeight, prepareEnsemble, ENSEMBLE_MODELS } = await import('../js/data.js');
  assert.equal(modelWeight(25), 1);
  assert.equal(modelWeight(12.5), 2, 'twice as fine counts twice as much');
  assert.ok(Math.abs(modelWeight(13) - 25 / 13) < 1e-12);
  assert.equal(modelWeight(undefined), 1);
  assert.deepEqual(ENSEMBLE_MODELS.map((m) => [m.label, m.km]), [['GFS', 25], ['ECMWF', 25], ['ICON', 13], ['GEM', 25], ['UKMO', 20]]);

  // ECMWF-like model: 51 runs, 25 km. ICON-like: 40 runs, 13 km (km comes from the model list for older caches).
  const run = () => ({ t: [50] });
  const ens = prepareEnsemble({ models: [
    { key: 'ecmwf_ifs025', label: 'ECMWF', times: [0], members: Array.from({ length: 51 }, run) },
    { key: 'icon_seamless', label: 'ICON', times: [0], members: Array.from({ length: 40 }, run) },
  ] });
  const total = (key) => ens.members.filter((m) => m.model === key).reduce((t, m) => t + m.weight, 0);
  assert.ok(Math.abs(total('ecmwf_ifs025') - 1) < 1e-9, 'all 51 runs together count 1');
  assert.ok(Math.abs(total('icon_seamless') - 25 / 13) < 1e-9, 'all 40 runs together count 1.92');
  assert.equal(ens.models.find((m) => m.key === 'icon_seamless').km, 13);
});

test('the likely range leans toward the finer-grid model when models disagree', async () => {
  const { modelWeight } = await import('../js/data.js');
  // coarse model's runs say ~20, fine model's runs say ~60
  const coarse = Array.from({ length: 20 }, (_, i) => 18 + i * 0.2);
  const fine = Array.from({ length: 20 }, (_, i) => 58 + i * 0.2);
  const values = [...coarse, ...fine];
  const equal = values.map(() => 1 / 20);
  const byRes = [...coarse.map(() => modelWeight(25) / 20), ...fine.map(() => modelWeight(13) / 20)];
  const { weightedPercentile } = await import('../js/uncertainty.js');
  assert.ok(weightedPercentile(values, byRes, 50) > weightedPercentile(values, equal, 50), 'median moves toward the fine model');
  assert.ok(weightedPercentile(values, byRes, 50) > 50);
});

test('past the end of the finer-grid forecasts, the remaining models count equally (the old way)', async () => {
  const { coverageWeights } = await import('../js/report.js');
  const ens = {
    models: [
      { key: 'gfs', n: 2, km: 25, weight: 1 }, { key: 'icon', n: 4, km: 13, weight: 25 / 13 }, { key: 'gem', n: 1, km: 25, weight: 1 },
    ],
    members: [{ model: 'gfs' }, { model: 'gfs' }, { model: 'icon' }, { model: 'icon' }, { model: 'icon' }, { model: 'icon' }, { model: 'gem' }],
  };
  const all = coverageWeights(ens, new Set(['gfs', 'icon', 'gem']));
  assert.equal(all.byGrid, true);
  assert.ok(Math.abs(all.share.get('icon') - (25 / 13) / (2 + 25 / 13)) < 1e-12, 'ICON counts by grid detail while it covers the day');
  const late = coverageWeights(ens, new Set(['gfs', 'gem']));
  assert.equal(late.byGrid, false);
  assert.equal(late.share.get('gfs'), 0.5);
  assert.equal(late.share.get('gem'), 0.5);
  assert.deepEqual(late.weights, [0.5, 0.5, 0, 0, 0, 0, 1], 'ICON runs get 0; GFS\'s two runs together count the same as GEM\'s one');
});

test('a model whose forecast ends partway through a day is left out of that day', async () => {
  const { buildReport } = await import('../js/report.js');
  const { prepareEnsemble } = await import('../js/data.js');
  const H = 3600e3;
  const now = Date.parse('2026-12-11T12:30:00Z');
  const times = []; for (let k = -48; k <= 200; k++) times.push(Date.parse('2026-12-11T00:00:00Z') + k * H);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(30), relative_humidity_2m: series(80), dew_point_2m: series(25), wind_speed_10m: series(10),
    wind_gusts_10m: series(20), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(90), pressure_msl: series(1010), weather_code: series(3),
  };
  // Two 25 km models with every hour; a 13 km model that stops 30 hours from now.
  const run = (until, gust) => ({ t: times.map((x) => (x <= until ? 30 : null)), rh: series(80), w: series(10), g: series(gust), p: series(0), s: series(0), c: series(90), pr: series(1010) });
  const ens = prepareEnsemble({ fetchedAt: now, models: [
    { key: 'gfs025', label: 'GFS', from: 'US', times, members: [run(Infinity, 20), run(Infinity, 30), run(Infinity, 25), run(Infinity, 22), run(Infinity, 28)] },
    { key: 'gem_global', label: 'GEM', from: 'Canada', times, members: [run(Infinity, 24), run(Infinity, 26), run(Infinity, 21), run(Infinity, 27), run(Infinity, 23)] },
    { key: 'icon_seamless', label: 'ICON', from: 'Germany', times, members: [run(now + 30 * H, 40), run(now + 30 * H, 45), run(now + 30 * H, 42), run(now + 30 * H, 44), run(now + 30 * H, 41)] },
  ] });
  const snap = { lat: 43.6, lon: -83.6, fetchedAt: now, timeZone: 'UTC', om, aq: null, grid: null, obs: null, obsList: [], alerts: [], ens, errors: {}, climo: null };
  const r = buildReport(snap, now);
  const d1 = r.days.find((d) => d.day === '2026-12-11');
  const d2 = r.days.find((d) => d.day === '2026-12-12');
  const d3 = r.days.find((d) => d.day === '2026-12-13');
  assert.equal(d1.range.byGrid, true, 'ICON covers the rest of today');
  assert.ok(d1.models.some((m) => m.label === 'ICON'));
  assert.equal(d2.leftOut?.[0]?.label, 'ICON', 'ICON stops partway through tomorrow, so it is left out');
  assert.equal(d2.range.byGrid, false);
  assert.ok(d2.models.every((m) => Math.abs(m.share - 0.5) < 1e-12), 'GFS and GEM count equally');
  assert.equal(d3.range.models, 2);
});

test('outlook hours mark visibility estimated from the precipitation rate', async () => {
  const { buildReport } = await import('../js/report.js');
  const H = 3600e3;
  const now = Date.parse('2026-12-11T12:30:00Z');
  const times = []; for (let k = -48; k <= 200; k++) times.push(Date.parse('2026-12-11T00:00:00Z') + k * H);
  const series = (v) => times.map(() => v);
  const wet = (x) => x >= now + 100 * H && x < now + 110 * H; // snow on day 5 only
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(28), relative_humidity_2m: series(80), dew_point_2m: series(24), wind_speed_10m: series(10),
    wind_gusts_10m: series(20), precipitation: times.map((x) => (wet(x) ? 0.06 : 0)), snowfall: times.map((x) => (wet(x) ? 0.6 : 0)),
    visibility: series(10), cloud_cover: series(90), pressure_msl: series(1010), weather_code: times.map((x) => (wet(x) ? 73 : 3)),
  };
  const r = buildReport({ lat: 43.6, lon: -83.6, fetchedAt: now, timeZone: 'UTC', om, aq: null, grid: null, obs: null, obsList: [], alerts: [], ens: null, errors: {}, climo: null }, now);
  const snowy = r.hourly.filter((x) => x.estimated?.includes('visibility'));
  // amounts are hour-ending: the hour starting at t is the one stamped t + 1 h
  assert.ok(snowy.length === 10 && snowy.every((x) => wet(x.t + H)), 'only the snowy hours past day 2 are estimated');
  assert.ok(snowy.every((x) => !x.missing.includes('visibility')));
  const last = r.hourly[r.hourly.length - 1];
  assert.ok(last.missing.includes('visibility') && !last.estimated, 'dry hours past day 2 stay unforecast');
  assert.ok(!r.hourly[10].estimated && !r.hourly[10].missing.includes('visibility'), 'the model\'s visibility is used in the first 2 days');
});

test('day average: each day\'s hourly scores added up and divided by the hours; scores unchanged', async () => {
  const { buildReport, dayKeyOf } = await import('../js/report.js');
  const { explainDayAverage } = await import('../js/explain.js');
  const H = 3600e3;
  const now = Date.parse('2026-12-11T17:30:00Z'); // 17:30 UTC; the report's time zone is UTC
  const times = []; for (let k = -48; k <= 200; k++) times.push(Date.parse('2026-12-11T00:00:00Z') + k * H);
  const series = (v) => times.map(() => v);
  // dense fog from 6 to 9 am tomorrow (hours starting 06:00–08:00), calm otherwise
  const fog = (x) => x >= Date.parse('2026-12-12T06:00:00Z') && x < Date.parse('2026-12-12T09:00:00Z');
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(40), relative_humidity_2m: series(80), dew_point_2m: series(34), wind_speed_10m: series(5),
    wind_gusts_10m: series(8), precipitation: series(0), snowfall: series(0), visibility: times.map((x) => (fog(x) ? 0.1 : 10)),
    cloud_cover: series(50), pressure_msl: series(1015), weather_code: series(3),
  };
  const r = buildReport({ lat: 43.6, lon: -83.6, fetchedAt: now, timeZone: 'UTC', om, aq: null, grid: null, obs: null, obsList: [], alerts: [], ens: null, errors: {}, climo: null }, now);
  const tomorrow = r.dayAverages.find((d) => d.day === '2026-12-12');
  const hrs = r.hourly.filter((x) => x.day === '2026-12-12');
  assert.equal(tomorrow.hours, 24);
  const sum = hrs.reduce((a, x) => a + x.score, 0);
  assert.ok(Math.abs(tomorrow.avg - sum / 24) < 1e-9, 'sum of the 24 hours ÷ 24');
  const peak = Math.max(...hrs.map((x) => x.score));
  assert.ok(peak >= 40, `dense fog peaks at Dense Fog Advisory level (${peak})`);
  assert.ok(tomorrow.avg < peak / 2, `a few foggy hours in a calm day average far below the peak (${tomorrow.avg.toFixed(1)} vs ${peak.toFixed(1)})`);
  assert.equal(r.days.find((d) => d.day === '2026-12-12').score, peak, 'the day\'s score is still its peak');
  // today: 17 hours already past (00:00–16:00), now (17:00) and 6 forecast hours (18:00–23:00)
  assert.equal(r.todaySoFar.length, 17);
  assert.ok(r.todaySoFar.every((x) => dayKeyOf(x.t, 'UTC') === '2026-12-11'));
  const today = r.dayAverages.find((d) => d.day === '2026-12-11');
  assert.equal(today.hours, 24);
  assert.equal(today.pastHours, 17);
  // the explanation does the same arithmetic
  const ex = explainDayAverage(hrs.map((x) => x.score));
  assert.ok(Math.abs(ex.avg - tomorrow.avg) < 1e-9);
  assert.match(ex.text, /^Day average \d+ \(\w+ day\): the 24 hourly scores add up to [\d.]+, and [\d.]+ ÷ 24 = [\d.]+\./);
  // day averages have their own scale: the band names at half the hourly numbers
  const { dayBandFor } = await import('../js/scoring.js');
  assert.deepEqual([9.9, 10, 19.9, 20, 34.9, 35, 50, 75].map((v) => dayBandFor(v).dayLabel),
    ['Calm day', 'Noticeable day', 'Noticeable day', 'Rough day', 'Rough day', 'Severe day', 'Violent day', 'Destructive day']);
  assert.equal(dayBandFor(20).min, 20);
  assert.match(explainDayAverage(Array(24).fill(20)).text, /Day average 20 \(Rough day\).*20–35 is a Rough day/);
  assert.equal(explainDayAverage([]), null);
});

test('past days carry their day average', async () => {
  const { scoreDays } = await import('../js/report.js');
  const H = 3600e3;
  const times = []; for (let k = 0; k < 48; k++) times.push(Date.parse('2026-12-01T00:00:00Z') + k * H);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: times.map((_, i) => (i % 24 < 12 ? 10 : 40)), relative_humidity_2m: times.map(() => 70), dew_point_2m: times.map(() => 5),
    wind_speed_10m: times.map(() => 10), wind_gusts_10m: times.map(() => 15), precipitation: times.map(() => 0), snowfall: times.map(() => 0),
    visibility: times.map(() => 10), cloud_cover: times.map(() => 50), pressure_msl: times.map(() => 1015), weather_code: times.map(() => 3),
  };
  const [d] = scoreDays({ om, aq: null, grid: null, alerts: [], fetchedAt: times[47] + H }, 'UTC', times[0], times[0] + 24 * H);
  assert.equal(d.hours, 24);
  const mean = d.hourly.reduce((a, x) => a + x.s, 0) / 24;
  assert.ok(Math.abs(d.avg - mean) < 0.06, 'matches the hourly record (rounded to 0.1)');
  assert.ok(d.avg < d.peak.score && d.avg > d.low.score);
});
