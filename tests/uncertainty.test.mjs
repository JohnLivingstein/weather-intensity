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
