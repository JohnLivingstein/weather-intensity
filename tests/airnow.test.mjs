import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDailyLine, nearestAqi, readSortedBlock, loadDailyAqi, parseHourlyLayer, aqiSource, shortSiteId, distanceMi,
} from '../js/airnow.js';

const H = 3600e3;
const LAT = 43.6282, LON = -83.5572; // Akron, MI

// Real lines from AirNow's daily file for July 16, 2026 (plus made-up neighbours to sort around).
const REAL = [
  '07/16/26|260170014|Bay City|PM2.5-24hr|UG/M3|272|24|Michigan Department of Environment, Great Lakes, and Energy|394|5|43.571400|-83.890800|840260170014',
  '07/16/26|261579991|Unionville|OZONE-1HR|PPB|39|1|EPA Office of Atmospheric Protection|-999|-999|43.610000|-83.360000|840261579991',
  '07/16/26|261579991|Unionville|OZONE-8HR|PPB|34|8|EPA Office of Atmospheric Protection|31|0|43.610000|-83.360000|840261579991',
];

test('a daily-file line → a reading; non-AQI lines are skipped', () => {
  const r = parseDailyLine(REAL[0]);
  assert.deepEqual({ id: r.id, site: r.site, pollutant: r.pollutant, value: r.value, aqi: r.aqi }, { id: '260170014', site: 'Bay City', pollutant: 'PM2.5', value: 272, aqi: 394 });
  assert.equal(parseDailyLine(REAL[1]), null, '1-hour ozone has no AQI of its own');
  assert.equal(parseDailyLine(REAL[2]).pollutant, 'ozone');
  assert.equal(parseDailyLine('garbage'), null);
});

test('the AQI is the largest pollutant AQI from the nearest monitor of each, within 50 miles', () => {
  const near = { lat: 43.57, lon: -83.89 }; // ~17 mi
  const far = { lat: 42.33, lon: -83.05 };  // Detroit, ~93 mi
  const r = nearestAqi([
    { pollutant: 'PM2.5', aqi: 394, site: 'Bay City', ...near },
    { pollutant: 'PM2.5', aqi: 480, site: 'Detroit', ...far },
    { pollutant: 'ozone', aqi: 31, site: 'Unionville', lat: 43.61, lon: -83.36 },
    { pollutant: 'PM2.5', aqi: -999, site: 'Broken', lat: 43.63, lon: -83.56 },
  ], LAT, LON);
  assert.equal(r.aqi, 394);
  assert.equal(r.site, 'Bay City');
  assert.ok(Math.abs(r.distanceMi - 17.1) < 0.2);
  assert.deepEqual(r.parts.map((p) => p.pollutant), ['PM2.5', 'ozone']);
  assert.equal(nearestAqi([{ pollutant: 'PM2.5', aqi: 480, site: 'Detroit', ...far }], LAT, LON), null, 'nothing within 50 mi');
  // the nearest monitor wins even when a farther one reads higher
  const two = nearestAqi([
    { pollutant: 'PM2.5', aqi: 150, site: 'A', lat: 43.70, lon: -83.55 },
    { pollutant: 'PM2.5', aqi: 300, site: 'B', lat: 43.95, lon: -83.55 },
  ], LAT, LON);
  assert.equal(two.site, 'A');
  assert.ok(Math.abs(distanceMi(43, -83, 44, -83) - 69.1) < 0.2);
});

/** A sorted fake daily file and a fetchRange over it that counts requests. */
function fakeFile(ids) {
  const text = ids.map((id, i) => `07/16/26|${id}|Site ${i}|PM2.5-24hr|UG/M3|10|24|Agency ${'x'.repeat(i % 40)}|${40 + (i % 50)}|1|43.6|-83.6|840${id}`).join('\n') + '\n';
  let calls = 0;
  const fetchRange = async (url, start, end) => {
    calls++;
    if (url.includes('missing')) return null;
    return { text: text.slice(start, end + 1), total: text.length, partial: true };
  };
  return { text, fetchRange, calls: () => calls };
}

test('only the state\'s block of the sorted file is read, with range requests', async () => {
  const ids = [];
  for (let st = 1; st <= 56; st++) for (let k = 0; k < 60; k++) ids.push(`${String(st).padStart(2, '0')}${String(k).padStart(7, '0')}`);
  ids.unshift('000010102', '000010601'); // Canada sorts first
  ids.push('TT9209004');                 // tribal sites last
  const f = fakeFile(ids);
  for (const prefix of ['26', '01', '56', '00', 'TT']) {
    const before = f.calls();
    const lines = await readSortedBlock('u', prefix, f.fetchRange, { probe: 512, chunk: 4096 });
    const want = f.text.split('\n').filter((l) => (l.split('|')[1] || '').startsWith(prefix));
    assert.deepEqual(lines, want, `block ${prefix}`);
    assert.ok(f.calls() - before < 20, `few requests for ${prefix} (${f.calls() - before})`);
  }
  assert.deepEqual(await readSortedBlock('u', '99', f.fetchRange, { probe: 512, chunk: 4096 }), [], 'no such state: empty');
  assert.equal(await readSortedBlock('missing', '26', f.fetchRange), null, 'no file that day');
  // a server that ignores Range sends the whole file: filter it
  const whole = async () => ({ text: f.text, total: f.text.length, partial: false });
  assert.equal((await readSortedBlock('u', '26', whole)).length, 60);
});

test('loadDailyAqi reads the day\'s nearby monitors; undefined when there is no file', async () => {
  const text = ['07/16/26|000010102|St. John\'s|OZONE-8HR|PPB|32|8|NL|30|0|47.65|-52.81|124000010102', ...REAL,
    '07/16/26|390350060|Cleveland|PM2.5-24hr|UG/M3|50|24|OH|137|3|41.49|-81.68|840390350060'].join('\n') + '\n';
  const fetchRange = async (url, s, e) => (url.includes('20170701') ? null : { text: text.slice(s, e + 1), total: text.length, partial: true });
  const r = await loadDailyAqi({ lat: LAT, lon: LON, day: '2026-07-16', prefixes: ['26'], fetchRange });
  assert.equal(r.aqi, 394);
  assert.equal(r.pollutant, 'PM2.5');
  assert.equal(await loadDailyAqi({ lat: LAT, lon: LON, day: '2017-07-01', prefixes: ['26'], fetchRange }), undefined);
});

test('the hourly layer → measured AQI per hour, and the states of nearby monitors', () => {
  const t0 = Date.parse('2026-07-16T17:00:00Z');
  const feat = (t, a) => ({ attributes: { ValidTime: t, ...a } });
  const json = { features: [
    feat(t0, { AQSID: '840260170014', SiteName: 'Bay City', Latitude: 43.5714, Longitude: -83.8908, PM25_AQI: 420, OZONE_AQI: null, PM10_AQI: null }),
    feat(t0, { AQSID: '261579991', SiteName: 'Unionville', Latitude: 43.61, Longitude: -83.36, PM25_AQI: null, OZONE_AQI: 35 }),
    feat(t0 + H, { AQSID: '840260170014', SiteName: 'Bay City', Latitude: 43.5714, Longitude: -83.8908, PM25_AQI: 380 }),
    feat(t0 + H, { AQSID: '124000010102', SiteName: 'Sarnia', Latitude: 42.99, Longitude: -82.40, PM25_AQI: 489 }),
  ] };
  const { hours, prefixes } = parseHourlyLayer(json, LAT, LON);
  assert.equal(hours.get(t0).aqi, 420);
  assert.deepEqual(hours.get(t0).parts.map((p) => p.pollutant), ['PM2.5', 'ozone']);
  assert.equal(hours.get(t0 + H).aqi, 380, 'Sarnia (Canada) is beyond 50 mi');
  assert.deepEqual(prefixes, ['26'], 'Canadian ids are left out of the state list');
  assert.equal(shortSiteId('840260170014'), '260170014');
  assert.equal(shortSiteId('261579991'), '261579991');
  assert.match(aqiSource(hours.get(t0), 'hour'), /^AirNow monitor at Bay City, 17 mi \(measured\): PM2\.5 NowCast AQI for the hour$/);
  assert.match(aqiSource({ site: 'Unionville', distanceMi: 9.9, pollutant: 'ozone' }, 'day'), /the day's 8-hour ozone AQI/);
});

/* ------------------------------------------------------------------ */
/* How the scores use it                                               */
/* ------------------------------------------------------------------ */

function omSeries(times, over = {}) {
  const s = (v) => times.map(() => v);
  return {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: s(80), relative_humidity_2m: s(50), dew_point_2m: s(58), wind_speed_10m: s(6), wind_gusts_10m: s(10),
    precipitation: s(0), snowfall: s(0), visibility: s(10), cloud_cover: s(30), pressure_msl: s(1015), weather_code: s(1), ...over,
  };
}

test('"now" uses the monitors\' latest reading over the model, unless it is stale', async () => {
  const { currentConditions } = await import('../js/report.js');
  const now = Date.parse('2026-07-16T18:40:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(Math.floor(now / H) * H + k * H);
  const aqSeries = { times, index: new Map(times.map((x, i) => [x, i])), us_aqi: times.map(() => 140), uv_index: times.map(() => 5) };
  const base = { om: omSeries(times), aq: { series: aqSeries, current: { aqi: 140, uv: 5, time: now } }, grid: null, alerts: [], obs: null, obsList: [], fetchedAt: now };
  const bay = (aqi) => ({ aqi, pollutant: 'PM2.5', site: 'Bay City', distanceMi: 17.1, parts: [] });
  const h = Math.floor(now / H) * H;
  const fresh = currentConditions({ ...base, aqHourly: new Map([[h - H, bay(410)], [h - 2 * H, bay(390)]]) }, now);
  assert.equal(fresh.conditions.aqi, 410, 'the latest hour the monitors have');
  assert.match(fresh.src.aqi, /AirNow monitor at Bay City/);
  const stale = currentConditions({ ...base, aqHourly: new Map([[h - 5 * H, bay(410)]]) }, now);
  assert.equal(stale.conditions.aqi, 140, 'a reading whose hour ended over 3 h ago is ignored');
  assert.equal(currentConditions(base, now).conditions.aqi, 140);
});

test('past hours: the monitors\' hourly reading, else the day\'s official AQI, over the model', async () => {
  const { scoreDays } = await import('../js/report.js');
  const day0 = Date.parse('2026-07-16T00:00:00Z');
  const times = []; for (let k = -12; k < 36; k++) times.push(day0 + k * H);
  const aqSeries = { times, index: new Map(times.map((x, i) => [x, i])), us_aqi: times.map(() => 100), uv_index: times.map(() => 0) };
  const daily = { aqi: 394, pollutant: 'PM2.5', site: 'Bay City', distanceMi: 17.1, parts: [] };
  const hourly = { aqi: 450, pollutant: 'PM2.5', site: 'Bay City', distanceMi: 17.1, parts: [] };
  const snap = {
    om: omSeries(times), aq: { series: aqSeries, current: null }, grid: null, alerts: [], fetchedAt: day0 + 40 * H,
    aqDaily: new Map([['2026-07-16', daily]]), aqHourly: new Map([[day0 + 15 * H, hourly]]),
  };
  const [d] = scoreDays(snap, 'UTC', day0, day0 + 24 * H);
  assert.equal(d.day, '2026-07-16');
  const at = (hh) => d.hourly.find((x) => x.t === day0 + hh * H);
  assert.equal(d.peak.t, day0 + 15 * H, 'the measured hourly reading (450) is the day\'s worst hour');
  assert.equal(d.peak.factors.find((f) => f.key === 'airQuality').value, 450);
  assert.ok(at(3).s >= 90 && at(3).f === 'EPA Hazardous–level air quality', 'every other hour gets the day\'s AQI 394: Hazardous');
  // without measurements the model's 100 is used
  const [m] = scoreDays({ ...snap, aqDaily: null, aqHourly: null }, 'UTC', day0, day0 + 24 * H);
  assert.ok(m.peak.score < 20, `model only: ${m.peak.score}`);
});

test('the forecast\'s first hours ease from the measured AQI to the model over 12 hours, only upward', async () => {
  const { persistMeasuredAqi } = await import('../js/report.js');
  const run = (model, measured, ahead) => { const c = { aqi: model }, src = { aqi: 'model' }; persistMeasuredAqi(c, src, { aqi: measured, site: 'Bay City' }, ahead); return c.aqi; };
  assert.equal(run(100, 400, 0), 400);
  assert.equal(run(100, 400, 6), 250, 'halfway: 100 + ½ × 300');
  assert.equal(run(100, 400, 12), 100, 'the model from 12 h on');
  assert.equal(run(300, 50, 1), 300, 'smoke the model expects is not lowered by clean air now');
  const c = { aqi: 80 }, src = {};
  persistMeasuredAqi(c, src, null, 1);
  assert.equal(c.aqi, 80, 'no measurement, no change');
});

test('measured days are cached per place: old days once, recent days again after 6 hours', async () => {
  const { loadMeasuredDays } = await import('../js/data.js');
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const text = REAL.join('\n') + '\n';
  let calls = 0;
  const fetchRange = async (url, s, e) => { calls++; return { text: text.slice(s, e + 1), total: text.length, partial: true }; };
  const now = Date.parse('2026-07-20T12:00:00Z');
  const days = ['2026-07-15', '2026-07-19'];
  const a = await loadMeasuredDays({ lat: LAT, lon: LON, days, prefixes: ['26'], storage, now, fetchRange });
  assert.equal(a.get('2026-07-15').aqi, 394);
  const first = calls;
  await loadMeasuredDays({ lat: LAT, lon: LON, days, prefixes: ['26'], storage, now: now + H, fetchRange });
  assert.equal(calls, first, 'both cached within 6 hours');
  const before = calls;
  await loadMeasuredDays({ lat: LAT, lon: LON, days, prefixes: ['26'], storage, now: now + 7 * H, fetchRange });
  assert.ok(calls > before, 'the recent day is read again after 6 hours');
  const after = calls;
  await loadMeasuredDays({ lat: LAT, lon: LON, days: ['2026-07-15'], prefixes: ['26'], storage, now: now + 30 * H, fetchRange });
  assert.equal(calls, after, 'a day more than 3 days old is final');
});
