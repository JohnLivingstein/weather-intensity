import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMetarWeather, parsePastObs, iemStationId } from '../js/data.js';
import { scoreDays } from '../js/report.js';

test('METAR weather codes → precipitation types, thunder and implied rate', () => {
  assert.deepEqual(parseMetarWeather('+TSRA BR'), { types: ['rain'], thunder: true, impliedRateIn: 0.4 });
  assert.deepEqual(parseMetarWeather('-FZDZ'), { types: ['freezingRain'], thunder: false, impliedRateIn: 0.005 });
  assert.deepEqual(parseMetarWeather('VCTS'), { types: [], thunder: true, impliedRateIn: 0 }, 'thunder nearby, nothing falling here');
  assert.deepEqual(parseMetarWeather('BLSN'), { types: [], thunder: false, impliedRateIn: 0 }, 'blowing snow is not falling snow');
  // mixed: the most dangerous kind (rate × multiplier) wins; sleet (×12) beats light snow (×6)
  assert.deepEqual(parseMetarWeather('-SN PL'), { types: ['sleet'], thunder: false, impliedRateIn: 0.05 });
  // unknown precipitation (UP) is light and doesn't override a reported type…
  assert.deepEqual(parseMetarWeather('-SN UP'), { types: ['snow'], thunder: false, impliedRateIn: 0.02 });
  // …and on its own it is light with no type (the score guesses it from the temperature)
  assert.deepEqual(parseMetarWeather('UP BR'), { types: [], thunder: false, impliedRateIn: 0.02 });
  // a moderate rain rate is never scored with the snow multiplier
  assert.deepEqual(parseMetarWeather('RA -SN'), { types: ['rain'], thunder: false, impliedRateIn: 0.2 });
  assert.deepEqual(parseMetarWeather(''), { types: [], thunder: false, impliedRateIn: 0 });
  // hail: its water counts as rain, and the station's hail report is passed on for the Hail factor
  assert.deepEqual(parseMetarWeather('+TSRAGR'), { types: ['rain'], thunder: true, impliedRateIn: 0.4, hail: 'hail' });
  assert.equal(parseMetarWeather('-SHGS').hail, 'small');
});

test('station CSV → one record per hour: worst gust and visibility, last temperature', () => {
  const csv = [
    'station,valid,tmpf,dwpf,relh,sknt,gust,vsby,wxcodes,alti,mslp,p01i,skyc1,skyc2,skyc3',
    'CFS,2026-06-11 01:15,75.20,null,69.19,11.00,null,10.00,null,29.75,null,0.00,FEW,null,null',
    'CFS,2026-06-11 01:35,68.00,null,100.00,11.00,28.00,2.50,+RA BR,29.80,null,0.00,BKN,OVC,null',
    'CFS,2026-06-11 01:55,68.00,null,93.98,3.00,null,10.00,-RA,29.80,null,0.22,OVC,null,null',
  ].join('\n');
  const hours = parsePastObs(csv);
  const h = hours.get(Date.parse('2026-06-11T01:00:00Z'));
  assert.equal(hours.size, 1);
  assert.equal(h.tempF, 68);
  assert.ok(Math.abs(h.gustMph - 28 * 1.1507794) < 1e-9, 'max gust in the hour');
  assert.equal(h.visibilityMi, 2.5, 'lowest visibility in the hour');
  assert.equal(h.precipIn, 0.22);
  assert.equal(h.skyPct, 100);
  assert.deepEqual(h.types, ['rain']);
  assert.equal(h.impliedRateIn, 0.4, 'heavy rain reported');
});

test('past alerts set minimums in rebuilt days, and measured hours replace the model', () => {
  // a calm model hour + a station report + a Tornado Warning covering it
  const t = Date.parse('2026-06-11T01:00:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(t + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(80), relative_humidity_2m: series(60), dew_point_2m: series(65), wind_speed_10m: series(5),
    wind_gusts_10m: series(10), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(20), pressure_msl: series(1010), weather_code: series(1),
  };
  const pastObs = new Map([[t, { tempF: 68, dewPointF: 66, rh: 94, windMph: 12.7, gustMph: 32.2, visibilityMi: 2.5, precipIn: 0.22, impliedRateIn: 0.4, types: ['rain'], thunder: false, pressureMb: null, skyPct: 100 }]]);
  const snap = { om, aq: null, grid: null, pastObs, pastObsStation: 'KCFS', fetchedAt: t,
    pastAlerts: [{ event: 'Tornado Warning', onset: '2026-06-11T00:36:00Z', ends: '2026-06-11T01:15:00Z' }] };
  const dayStart = Date.parse('2026-06-11T00:00:00Z');
  const [day] = scoreDays(snap, 'UTC', dayStart, dayStart + 24 * 3600e3).filter((d) => d.day === '2026-06-11');
  const hour = day.hourly.find((x) => x.t === t);
  assert.equal(hour.s, Math.round((100 + day.peak.raw / 4) * 10) / 10, 'Tornado Warning: minimum 100 + a quarter of the weather');
  assert.equal(hour.f, 'Tornado Warning');
  assert.ok(day.peak.raw > 10, 'measured heavy rain, gusts and low visibility still count underneath');
  assert.equal(day.alerts.length, 1);
  assert.equal(iemStationId('KCFS'), 'CFS');
});

test('past warnings carry their hail size and tornado tags into rebuilt days', async () => {
  const { warningTags } = await import('../js/data.js');
  const tags = warningTags([
    { wfo: 'DTX', phenomena: 'SV', significance: 'W', eventid: 26, issue: '2025-05-16T04:25Z', issue_hailtag: 2.0, issue_tornadotag: 'POSSIBLE' },
    { wfo: 'DTX', phenomena: 'TO', significance: 'W', eventid: 4, issue: '2025-05-16T05:00Z', issue_tornadotag: 'OBSERVED', issue_tornadodamagetag: 'CONSIDERABLE' },
  ]);
  assert.equal(tags.get('DTX|SV|W|26|2025').maxHailSizeIn, 2);
  assert.equal(tags.get('DTX|TO|W|4|2025').tornadoDetection, 'OBSERVED');
  assert.equal(tags.get('DTX|TO|W|4|2025').tornadoDamageThreat, 'CONSIDERABLE');

  const t = Date.parse('2026-06-11T01:00:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(t + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(80), relative_humidity_2m: series(60), dew_point_2m: series(65), wind_speed_10m: series(5),
    wind_gusts_10m: series(10), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(20), pressure_msl: series(1010), weather_code: series(1),
  };
  const snap = { om, aq: null, grid: null, fetchedAt: t,
    pastAlerts: [{ event: 'Severe Thunderstorm Warning', onset: '2026-06-11T00:50:00Z', ends: '2026-06-11T01:40:00Z', maxHailSizeIn: 2 }] };
  const dayStart = Date.parse('2026-06-11T00:00:00Z');
  const [day] = scoreDays(snap, 'UTC', dayStart, dayStart + 24 * 3600e3).filter((d) => d.day === '2026-06-11');
  const hail = day.peak.factors.find((f) => f.key === 'hail');
  assert.equal(hail.points, 50, '2 in hail from the past warning: 10 × 5');
  assert.match(hail.source, /Severe Thunderstorm Warning \(expects hail up to 2 in\)/);
});

test('a station gauge total is scored as what was reported with it; snow only up to what its intensity can hold', async () => {
  const { precipIntensity } = await import('../js/data.js');
  const { computeImpact } = await import('../js/scoring.js');
  assert.equal(precipIntensity('+SN FG'), 'heavy');
  assert.equal(precipIntensity('-SN BR'), 'light');
  assert.equal(precipIntensity('UP BR'), 'moderate');
  assert.equal(precipIntensity('VCTS BLSN'), null);

  // Caro (KCFS), March 11, 2026: heavy snow early in the hour, then 1.32 in in the gauge
  // reported with "UP" (unknown precipitation) at 37 °F; the hour before, 0.46 in with light snow.
  const csv = [
    'station,valid,tmpf,dwpf,relh,sknt,gust,vsby,wxcodes,alti,mslp,p01i,skyc1,skyc2,skyc3',
    'CFS,2026-03-11 03:15,33.80,null,100,18,23,2.00,-SN BR,29.93,null,0.00,OVC,null,null',
    'CFS,2026-03-11 03:55,33.80,null,100,19,24,2.00,-SN BR,29.87,null,0.46,SCT,BKN,OVC',
    'CFS,2026-03-11 04:15,33.80,null,100,9,null,0.25,+SN FG,29.82,null,0.00,BKN,BKN,OVC',
    'CFS,2026-03-11 04:35,37.40,null,100,13,null,1.00,-SN BR,29.76,null,0.00,OVC,null,null',
    'CFS,2026-03-11 04:55,37.40,null,100,18,null,5.00,UP BR,29.84,null,1.32,BKN,BKN,OVC',
  ].join('\n');
  const hours = parsePastObs(csv);
  const h3 = hours.get(Date.parse('2026-03-11T03:00:00Z'));
  const h4 = hours.get(Date.parse('2026-03-11T04:00:00Z'));
  assert.deepEqual(h4.types, ['snow'], 'the hour as a whole had snow');
  assert.deepEqual(h4.gaugeTypes, [], 'but the gauge total came with unknown precipitation');
  assert.equal(h3.gaugeIntensity, 'light');

  const t = Date.parse('2026-03-11T04:00:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(t + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(34), relative_humidity_2m: series(95), dew_point_2m: series(33), wind_speed_10m: series(10),
    wind_gusts_10m: series(20), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(100), pressure_msl: series(1000), weather_code: series(3),
  };
  const snap = { om, aq: null, grid: null, pastObs: hours, pastObsStation: 'KCFS', fetchedAt: t, pastAlerts: [] };
  const dayStart = Date.parse('2026-03-11T00:00:00Z');
  const [day] = scoreDays(snap, 'UTC', dayStart, dayStart + 24 * 3600e3).filter((d) => d.day === '2026-03-11');
  const at = (hr) => day.hourly.find((x) => x.t === Date.parse(`2026-03-11T0${hr}:00:00Z`));
  // 04 UTC: 1.32 in at 37 °F with unknown type → rain: 18 × 1.32 / 0.30 = 79.2 precipitation points (not 475 as snow)
  assert.ok(at(4).s < 120, `hour scored ${at(4).s}`);
  const p4 = day.peak.factors.find((f) => f.key === 'precip');
  assert.equal(day.peak.t, t);
  assert.ok(Math.abs(p4.points - 79.2) < 1e-9, `${p4.points}`);
  // 03 UTC: 0.46 in with light snow → 0.10 as snow × 6 + 0.36 as rain = 0.96 → 57.6 points (not 165.6)
  const c3 = { tempF: 33.8, precipRateIn: 0.46, precipTypes: ['snow'], precipFrozenCapIn: 0.10 };
  const p3 = computeImpact(c3).factors.find((f) => f.key === 'precip');
  assert.ok(Math.abs(p3.points - 57.6) < 1e-9);
  assert.equal(p3.display, '0.46 in/hr: 0.10 as snow × 6 + 0.36 as rain = 0.96');
});

test('right now: the station\'s last-hour gauge total is capped by the intensity it reports', async () => {
  const { currentConditions } = await import('../js/report.js');
  const { computeImpact } = await import('../js/scoring.js');
  const now = Date.parse('2026-03-11T05:10:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(Math.floor(now / 3600e3) * 3600e3 + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(33), relative_humidity_2m: series(95), dew_point_2m: series(32), wind_speed_10m: series(10),
    wind_gusts_10m: series(20), precipitation: series(0.05), snowfall: series(0.3), visibility: series(5),
    cloud_cover: series(100), pressure_msl: series(1000), weather_code: series(73),
  };
  const obs = {
    time: now - 10 * 60e3, tempF: 33, dewPointF: 32, rh: 96, windMph: 12, gustMph: 20, visibilityMi: 2,
    precipLastHourIn: 0.5, precipTypes: ['snow'], impliedRateIn: 0.02, precipIntensity: 'light', thunder: false, hail: null, text: 'Light Snow',
  };
  const snap = { om, aq: null, grid: null, alerts: [], obs, obsList: [obs], station: { id: 'KXYZ' }, fetchedAt: now };
  const cur = currentConditions(snap, now);
  assert.equal(cur.conditions.precipFrozenCapIn, 0.10);
  const p = computeImpact(cur.conditions).factors.find((f) => f.key === 'precip');
  assert.ok(Math.abs(p.value - (0.10 * 6 + 0.40)) < 1e-9, '0.10 as light snow × 6 + 0.40 as rain');
});

test('small hail (GS) is not snow in a warm thunderstorm; the temperature decides', async () => {
  const { computeImpact } = await import('../js/scoring.js');
  // rain in the same report sets the type; GS is passed on as small hail
  assert.deepEqual(parseMetarWeather('+TSRAGS FG'), { types: ['rain'], thunder: true, impliedRateIn: 0.4, hail: 'small' });
  // on its own it has no type: snow pellets near freezing, small hail when warm
  assert.deepEqual(parseMetarWeather('-SHGS').types, []);

  // Joplin (KJLN), May 22, 2011, as the EF5 tornado passed: heavy rain with small hail at 63–66 °F.
  const csv = [
    'station,valid,tmpf,dwpf,relh,sknt,gust,vsby,wxcodes,alti,mslp,p01i,skyc1,skyc2,skyc3',
    'JLN,2011-05-22 22:11,78.80,null,70,3,14,6.00,-TSRA,29.66,null,0.0001,FEW,null,null',
    'JLN,2011-05-22 22:47,66.20,null,100,34,47,0.75,TSRAGS BR SQ,29.71,null,0.51,SCT,BKN,OVC',
    'JLN,2011-05-22 22:53,63.00,null,100,21,40,0.50,+TSRAGS FG,29.68,null,0.88,BKN,BKN,OVC',
  ].join('\n');
  const h = parsePastObs(csv).get(Date.parse('2011-05-22T22:00:00Z'));
  assert.deepEqual(h.types, ['rain']);
  assert.deepEqual(h.gaugeTypes, ['rain']);
  const c = { tempF: 63, precipRateIn: h.precipIn, precipTypes: h.gaugeTypes, precipFrozenCapIn: 0.4, gustMph: 54, windMph: 24, thunderPct: 100 };
  const r = computeImpact(c);
  const pts = (k) => r.factors.find((f) => f.key === k).points;
  assert.ok(Math.abs(pts('precip') - 18 * 0.88 / 0.3) < 1e-9, '0.88 in/hr of rain, not snow');
  assert.equal(pts('blowingSnow'), 0, 'no blowing snow in May');

  // the same small hail at 30 °F is snow pellets
  const cold = computeImpact({ tempF: 30, precipRateIn: 0.05, precipTypes: parseMetarWeather('GS').types });
  assert.equal(cold.factors.find((f) => f.key === 'precip').precipType, 'snow');
});

test('right now: a station reporting small hail is scored by temperature too', async () => {
  const { parseObservation } = await import('../js/data.js');
  const obs = (tempC, weather) => parseObservation({ properties: {
    timestamp: '2011-05-22T22:53:00Z', temperature: { value: tempC, unitCode: 'wmoUnit:degC' },
    presentWeather: weather.map(([word, intensity, raw]) => ({ weather: word, intensity, rawString: raw })),
  } });
  const warm = obs(17, [['small_hail', 'heavy', '+GS']]);
  assert.deepEqual(warm.precipTypes, [], 'no type: the temperature decides (rain at 63 °F)');
  assert.equal(warm.hail, 'small');
  const storm = obs(17, [['thunderstorms', null, 'TS'], ['rain', 'heavy', '+RA'], ['small_hail', 'heavy', 'GS']]);
  assert.deepEqual(storm.precipTypes, ['rain'], 'rain in the same report sets the type');
});

test('past storm-based warnings only count when their polygon covered the point', async () => {
  const { loadPastAlerts } = await import('../js/data.js');
  const ev = (phenomena, eventid, issue, name) => ({ wfo: 'DTX', phenomena, significance: 'W', eventid, issue, expire: issue, name });
  const events = [
    ev('TO', 7, '2021-07-24T20:26:00Z', 'Tornado Warning'),            // polygon missed this town
    ev('TO', 9, '2021-07-24T21:00:00Z', 'Tornado Warning'),            // polygon covered it
    ev('WS', 3, '2021-01-10T10:00:00Z', 'Winter Storm Warning'),       // zone-based: always counts
    ev('TO', 2, '2004-06-13T21:00:00Z', 'Tornado Warning'),            // county-based era: counts
  ];
  const getJSON = async (url) => (url.includes('sbw_by_point')
    ? { sbws: [{ wfo: 'DTX', phenomena: 'TO', significance: 'W', eventid: 9, issue: '2021-07-24T21:00Z' }] }
    : { events });
  const kept = await loadPastAlerts({ lat: 43.7, lon: -83.4, startDay: '2004-01-01', endDay: '2021-12-31', getJSON });
  assert.deepEqual(kept.map((a) => a.onset), ['2021-07-24T21:00:00Z', '2021-01-10T10:00:00Z', '2004-06-13T21:00:00Z']);
  // if the polygon list can't be loaded, nothing is dropped
  const failing = async (url) => { if (url.includes('sbw_by_point')) throw new Error('down'); return { events }; };
  assert.equal((await loadPastAlerts({ lat: 43.7, lon: -83.4, startDay: '2004-01-01', endDay: '2021-12-31', getJSON: failing })).length, 4);
});

/* ---------------- Version 28: "now", accumulation windows, visibility ---------------- */

const H28 = 3600e3;
function omSeries28(t, over = {}) {
  const times = []; for (let k = -40; k <= 40; k++) times.push(Math.floor(t / H28) * H28 + k * H28);
  const s = (v) => times.map(() => v);
  return { times, index: new Map(times.map((x, i) => [x, i])), temperature_2m: s(28), relative_humidity_2m: s(85), dew_point_2m: s(24),
    wind_speed_10m: s(12), wind_gusts_10m: s(20), precipitation: s(0), snowfall: s(0), visibility: s(10), cloud_cover: s(100),
    pressure_msl: s(1010), weather_code: s(3), ...Object.fromEntries(Object.entries(over).map(([k, f]) => [k, times.map(f)])) };
}
const freshObs = (now, over = {}) => ({ time: now - 10 * 60e3, tempF: 28, dewPointF: 24, rh: 85, windMph: 10, gustMph: null, visibilityMi: 10,
  precipLastHourIn: 0, precipTypes: [], impliedRateIn: 0, precipIntensity: null, thunder: false, hail: null, text: 'Cloudy', ...over });

test('now: a fresh station report saying nothing is falling, with no gusts, overrides the forecast', async () => {
  const { currentConditions } = await import('../js/report.js');
  const now = Date.parse('2026-12-14T18:10:00Z');
  const om = omSeries28(now, { precipitation: () => 0.08, wind_gusts_10m: () => 50, weather_code: () => 73 });
  const obs = freshObs(now);
  const cur = currentConditions({ om, aq: null, grid: null, alerts: [], obs, obsList: [obs], station: { id: 'KXYZ' }, fetchedAt: now }, now);
  assert.equal(cur.conditions.precipRateIn, 0, 'dry now, whatever the forecast block says');
  assert.deepEqual(cur.conditions.precipTypes, []);
  assert.equal(cur.conditions.gustMph, 10, 'no gust group: gusts are the steady wind, not the forecast 50');
  // still raised by a report of precipitation falling
  const snowing = freshObs(now, { precipTypes: ['snow'], impliedRateIn: 0.05, precipIntensity: 'moderate', gustMph: 31 });
  const cur2 = currentConditions({ om, aq: null, grid: null, alerts: [], obs: snowing, obsList: [snowing], station: { id: 'KXYZ' }, fetchedAt: now }, now);
  assert.ok(cur2.conditions.precipRateIn >= 0.05);
  assert.equal(cur2.conditions.gustMph, 31);
});

test('snow and ice count what has fallen in the last 12 hours; the Anomaly keeps the centred window', async () => {
  const { forecastConditions, currentConditions } = await import('../js/report.js');
  const { computeImpact } = await import('../js/scoring.js');
  const t = Date.parse('2026-12-14T18:00:00Z');
  const start = t + 3 * H28; // heavy snow from 3 hours from now
  const om = omSeries28(t, { snowfall: (x) => (x > start ? 1.5 : 0), precipitation: (x) => (x > start ? 0.15 : 0), weather_code: (x) => (x > start ? 75 : 3) });
  const snap = { om, aq: null, grid: null, alerts: [], fetchedAt: t };
  const before = forecastConditions(snap, t + 1 * H28);
  assert.equal(before.conditions.snow12hIn, 0, 'two hours before the snow, nothing has fallen');
  assert.equal(computeImpact(before.conditions).floor, null, 'so no Winter Storm Warning–level minimum yet');
  const later = forecastConditions(snap, t + 8 * H28);    // the 8 h hour included: 6 snowy hours of 1.5 in
  assert.ok(Math.abs(later.conditions.snow12hIn - 9) < 1e-9, `${later.conditions.snow12hIn}`);
  assert.equal(computeImpact(later.conditions).floor.alert.event, 'Winter Storm Warning–level snow');
  assert.ok(Math.abs(before.extra.snow12hCentredIn - 6) < 1e-9, 'the Anomaly still compares the 12 h centred on now (4 snowy hours ahead)');
  const at = t + 10 * 60e3;
  assert.equal(currentConditions(snap, at).anomalyInputs.snow12hIn, forecastConditions(snap, at, 0).extra.snow12hCentredIn);
});

test('visibility is estimated from what is falling when no forecast of it is used', async () => {
  const { visibilityFromPrecip, forecastConditions } = await import('../js/report.js');
  const { computeImpact } = await import('../js/scoring.js');
  assert.equal(visibilityFromPrecip(0.1, ['snow'], 25), 0.25, 'heavy snow: ¼ mi (NWS)');
  assert.equal(visibilityFromPrecip(0.05, ['snow'], 25), 0.5);
  assert.equal(visibilityFromPrecip(0.02, [], 30), 1, 'type guessed from temperature');
  assert.equal(visibilityFromPrecip(0.4, ['rain'], 50), 1.5);
  assert.equal(visibilityFromPrecip(0, ['snow'], 25), null, 'nothing falling: fog can\'t be estimated');
  // four days out, heavy snow with 40 mph gusts: estimated ¼ mi, so Blizzard Warning level is reachable
  const now = Date.parse('2026-12-14T18:00:00Z');
  const t = now + 96 * H28;
  const om = omSeries28(t, { precipitation: () => 0.12, snowfall: () => 1.2, wind_gusts_10m: () => 40, wind_speed_10m: () => 28, weather_code: () => 75 });
  const fc = forecastConditions({ om, aq: null, grid: null, alerts: [], fetchedAt: now }, t);
  assert.equal(fc.conditions.visibilityMi, 0.25);
  assert.match(fc.src.visibilityMi, /estimated/);
  const r = computeImpact(fc.conditions);
  assert.equal(r.factors.find((f) => f.key === 'visibility').points, 9, '¼ mi: the full 9 points');
});

test('looking back, a warning\'s hail counts only where hail was confirmed', async () => {
  const { pastHail } = await import('../js/report.js');
  const warned = { size: 1.25, src: 'Past NWS alerts: Tornado Warning (expects hail up to 1.25 in)', event: 'Tornado Warning' };
  // June 10, 2026: warned for 1.25 in, nothing reported, the station saw none
  const none = pastHail(warned, null, [{ kind: 'windDamage', distanceMi: 13 }]);
  assert.equal(none.size, 0);
  assert.equal(none.src, 'Tornado Warning expected hail up to 1.25 in, but none was reported within 5 mi or at the station, so it counts as 0');
  // a report just beyond the 5 mi reach confirms nothing here
  assert.equal(pastHail(warned, null, [{ kind: 'hail', magnitude: 1, distanceMi: 5.4 }]).size, 0);
  // May 17, 2026: 2 in reported 4.6 mi E, bigger than the warning's 1.75 in
  const may17 = pastHail({ ...warned, size: 1.75, src: 'Tornado Warning (expects hail up to 1.75 in)' }, null,
    [{ kind: 'hail', magnitude: 2, distanceMi: 4.6, dir: 'E' }, { kind: 'hail', magnitude: 1, distanceMi: 5.4, dir: 'E' }]);
  assert.equal(may17.size, 2);
  assert.equal(may17.src, "Hail 2 in reported 4.6 mi E, bigger than the Tornado Warning's 1.75 in");
  // a smaller report still confirms the warning's size
  const small = pastHail(warned, null, [{ kind: 'hail', magnitude: 0.75, distanceMi: 2, dir: 'N' }]);
  assert.equal(small.size, 1.25);
  assert.match(small.src, /, confirmed: hail 0\.75 in reported 2 mi N$/);
  // the station's own hail confirms it too, and counts on its own
  const st = { size: 0.75, src: 'Station KCFS (measured) reports hail, size not given (counted as ¾ in)' };
  assert.equal(pastHail(warned, st, []).size, 1.25);
  assert.match(pastHail(warned, st, []).src, /confirmed: Station KCFS \(measured\) reported hail/);
  assert.equal(pastHail({ size: 0, src: 'Past NWS alerts (none expects hail)' }, st, []).size, 0.75);
  // no storm report data: the warning's size counts, as it does live
  const unknown = pastHail(warned, null, undefined);
  assert.equal(unknown.size, 1.25);
  assert.match(unknown.src, /storm reports could not be checked/);
  // no warning, no station hail: nothing to count (reports still count in their own row)
  assert.equal(pastHail({ size: 0, src: 'x' }, null, [{ kind: 'hail', magnitude: 2, distanceMi: 1 }]).size, 0);
});

test('a rebuilt day with an unconfirmed hail warning scores no hail points, a confirmed one does', () => {
  const t = Date.parse('2026-06-11T01:00:00Z');
  const times = []; for (let k = -30; k <= 30; k++) times.push(t + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(80), relative_humidity_2m: series(60), dew_point_2m: series(65), wind_speed_10m: series(5),
    wind_gusts_10m: series(10), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(20), pressure_msl: series(1010), weather_code: series(1),
  };
  const pastAlerts = [{ event: 'Tornado Warning', onset: '2026-06-11T00:36:00Z', ends: '2026-06-11T01:15:00Z', maxHailSizeIn: 1.25 }];
  const peakHail = (stormReports) => {
    const dayStart = Date.parse('2026-06-11T00:00:00Z');
    const [day] = scoreDays({ om, aq: null, grid: null, fetchedAt: t, pastAlerts, stormReports }, 'UTC', dayStart, dayStart + 24 * 3600e3)
      .filter((d) => d.day === '2026-06-11');
    return { day, hail: day.peak.factors.find((f) => f.key === 'hail') };
  };
  const none = peakHail([]);
  assert.equal(none.hail.points, 0);
  assert.equal(none.day.peak.floor?.event ?? none.day.peak.floor, 'Tornado Warning', 'the warning still sets its minimum');
  const hit = peakHail([{ t: t + 10 * 60e3, kind: 'hail', magnitude: 1, distanceMi: 3, dir: 'W' }]);
  assert.equal(hit.hail.points, 17.5, 'confirmed: the warning\'s 1.25 in counts, 10 × (1.25² − 0.25) ÷ 0.75');
  assert.ok(hit.day.peak.score > none.day.peak.score);
});

test('what you entered for your place replaces every other source for its hour', async () => {
  const { cleanMine, describeMine, MINE_SOURCE } = await import('../js/report.js');
  const t = Date.parse('2026-05-17T22:00:00Z'); // 6 PM in Michigan; this test's clock is UTC, so hour 22
  const times = []; for (let k = -30; k <= 30; k++) times.push(t + k * 3600e3);
  const series = (v) => times.map(() => v);
  const om = {
    times, index: new Map(times.map((x, i) => [x, i])),
    temperature_2m: series(75), relative_humidity_2m: series(60), dew_point_2m: series(60), wind_speed_10m: series(8),
    wind_gusts_10m: series(15), precipitation: series(0), snowfall: series(0), visibility: series(10),
    cloud_cover: series(100), pressure_msl: series(1010), weather_code: series(3),
  };
  const pastAlerts = [{ event: 'Tornado Warning', onset: '2026-05-17T22:07:00Z', ends: '2026-05-17T22:45:00Z', maxHailSizeIn: 1.75 }];
  const stormReports = [{ t: t + 13 * 60e3, kind: 'hail', magnitude: 1.75, distanceMi: 4.6, dir: 'E' }];
  const run = (mine) => {
    const dayStart = Date.parse('2026-05-17T00:00:00Z');
    const [day] = scoreDays({ om, aq: null, grid: null, fetchedAt: t, pastAlerts, stormReports, mine }, 'UTC', dayStart, dayStart + 24 * 3600e3)
      .filter((d) => d.day === '2026-05-17');
    return day;
  };
  const f = (day, key) => day.peak.factors.find((x) => x.key === key);
  const before = run(undefined);
  assert.equal(f(before, 'hail').points, 37.5, 'the confirmed warning: 1.75 in');
  assert.equal(before.mine, undefined);

  // May 17: 2 in at the house, and a 60 mph gust, in the 22:00 hour
  const entry = cleanMine({ hour: '22', hailIn: '2', gustMph: '60', rainIn: '', snowIn: 'x' });
  assert.deepEqual(entry, { hour: 22, hailIn: 2, gustMph: 60 });
  const after = run({ '2026-05-17': entry });
  assert.equal(f(after, 'hail').points, 50, '2 in: 10 × 5');
  assert.equal(f(after, 'hail').source, MINE_SOURCE);
  assert.equal(f(after, 'gust').display, '60 mph');
  assert.equal(f(after, 'gust').source, MINE_SOURCE);
  assert.ok(after.peak.score > before.peak.score);
  assert.deepEqual(after.mine, entry);
  // other hours keep their own sources
  const other = after.hourly.find((x) => x.t === t - 3 * 3600e3);
  assert.equal(other.s, before.hourly.find((x) => x.t === t - 3 * 3600e3).s);

  // 0 is an entry: no hail here, whatever the warning and reports said
  const none = run({ '2026-05-17': cleanMine({ hour: 22, hailIn: 0 }) });
  assert.equal(f(none, 'hail').points, 0);
  assert.equal(f(before, 'stormReports').points, 0, 'the 2 in report adds nothing past the Hail factor');
  assert.equal(f(none, 'stormReports')?.points ?? 0, 0, 'nor once you say no hail fell at your place');
  // a rain gauge reading is rain
  const wet = run({ '2026-05-17': cleanMine({ hour: 22, rainIn: 1.5 }) });
  assert.equal(f(wet, 'precip').points, 18 * 5, '1.5 in/hr = 5 × the 0.30 in/hr reference');

  assert.equal(cleanMine({ hour: 22 }), null, 'nothing entered');
  assert.equal(cleanMine({ hour: 24, hailIn: 1 }), null, 'no such hour');
  assert.deepEqual(cleanMine({ hour: 3, hailIn: 9, gustMph: 300, iceIn: 0.5 }), { hour: 3, iceIn: 0.5 }, 'out-of-range numbers are dropped');
  assert.equal(describeMine({ hour: 18, hailIn: 2, gustMph: 60, snowIn: 0 }), '2 in hail · 60 mph gust · no new snow');
});

test('Blizzard Warning level needs snow falling for 3 hours in a row; a one-hour squall is advisory level', async () => {
  const { forecastConditions, blizzardRun } = await import('../js/report.js');
  const { computeImpact, weatherFloor } = await import('../js/scoring.js');
  const base = { tempF: 28, feelsLikeF: 16, gustMph: 37, windMph: 20, visibilityMi: 0.12, precipTypes: ['snow'] };
  // on its own (duration unknown): blizzard conditions count as a blizzard
  assert.equal(weatherFloor({ ...base, precipRateIn: 0.07 }).event, 'Blizzard Warning–level snow and wind');
  assert.equal(weatherFloor({ ...base, precipRateIn: 0.07, blizzardRunHours: 3 }).floor, 75);
  // one or two hours: a snow squall, advisory level
  const squall = weatherFloor({ ...base, precipRateIn: 0.07, blizzardRunHours: 1 });
  assert.equal(squall.event, 'Snow squall–level whiteout (under 3 hours)');
  assert.equal(squall.floor, 40);
  assert.equal(weatherFloor({ ...base, precipRateIn: 0.07, blizzardRunHours: 2 }).floor, 40);
  // a "snow" weather type with nothing falling isn't snow: only the low visibility counts
  assert.equal(weatherFloor({ ...base, precipRateIn: 0 }).event, 'Dense Fog Advisory–level visibility');

  // hour by hour: a 1-hour burst and a 4-hour blizzard in the same forecast
  const now = Date.parse('2026-12-18T04:00:00Z');
  const h = (k) => now + k * H28;
  const snowing = (x) => x === h(5) || (x >= h(10) && x <= h(13));
  const om = omSeries28(now, {
    precipitation: (x) => (snowing(x) ? 0.12 : 0), snowfall: (x) => (snowing(x) ? 0.3 : 0), weather_code: (x) => (snowing(x) ? 75 : 3),
    visibility: (x) => (snowing(x) ? 0.12 : 10), wind_gusts_10m: () => 40, wind_speed_10m: () => 25,
  });
  const snap = { om, aq: null, grid: null, alerts: [], fetchedAt: now };
  const score = (t) => { const c = forecastConditions(snap, t).conditions; c.blizzardRunHours = blizzardRun(snap, t, c); return computeImpact(c); };
  // the model stamps an hour's snow, weather type and visibility at the hour's end: stamp h(5) is the hour from h(4)
  const c4 = forecastConditions(snap, h(4)).conditions;
  assert.deepEqual([c4.precipRateIn, c4.precipTypes, c4.visibilityMi], [0.12, ['snow'], 0.12], 'snow, type and whiteout in the same hour');
  assert.equal(blizzardRun(snap, h(3), forecastConditions(snap, h(3)).conditions), 0);
  assert.equal(blizzardRun(snap, h(5), forecastConditions(snap, h(5)).conditions), 0);
  assert.equal(score(h(4)).floor.alert.event, 'Snow squall–level whiteout (under 3 hours)');
  for (const k of [9, 10, 11, 12]) assert.equal(score(h(k)).floor.alert.event, 'Blizzard Warning–level snow and wind', `hour ${k}`);
  assert.equal(score(h(4)).floor.floor, 40);
  assert.equal(score(h(10)).floor.floor, 75);
  assert.ok(score(h(4)).score < score(h(10)).score);
});

test('the model\'s low visibility is dropped where the NWS forecast has nothing falling but the model does', async () => {
  const { forecastConditions } = await import('../js/report.js');
  const now = Date.parse('2026-12-18T04:00:00Z');
  const h = (k) => now + k * H28;
  // the model: a one-hour snow burst (stamped h(5), so the hour from h(4)) with a whiteout; fog at h(20) with no precipitation
  const burst = (x) => x === h(5);
  const om = omSeries28(now, {
    precipitation: (x) => (burst(x) ? 0.07 : 0), snowfall: (x) => (burst(x) ? 0.5 : 0), weather_code: (x) => (burst(x) ? 75 : 3),
    visibility: (x) => (burst(x) ? 0.12 : x === h(21) ? 0.2 : 10),
  });
  // the NWS grid: dry throughout, and it has no visibility layer
  const grid = { updateTime: now, weather: [], layers: { quantitativePrecipitation: [{ start: now - 48 * H28, end: now + 48 * H28, value: 0 }] } };
  const snap = { om, aq: null, grid, alerts: [], fetchedAt: now };
  const fc = forecastConditions(snap, h(4));
  assert.equal(fc.conditions.precipRateIn, 0);
  assert.equal(fc.conditions.visibilityMi, null, 'a whiteout from snow the NWS doesn\'t forecast isn\'t scored');
  assert.equal(fc.src.visibilityDropped, true);
  // fog with nothing falling in either forecast is kept
  assert.equal(forecastConditions(snap, h(20)).conditions.visibilityMi, 0.2);
  // and without an NWS grid the model's burst keeps its own visibility
  assert.equal(forecastConditions({ ...snap, grid: null }, h(4)).conditions.visibilityMi, 0.12);
});

test('measured snow totals nearby correct the model\'s snowfall for past hours', async () => {
  const { snowCorrections, measuredSnow12h, scoreDays } = await import('../js/report.js');
  const now = Date.parse('2026-12-15T12:00:00Z');
  const h = (k) => now + k * H28;
  // the model: 0.5 in an hour for 7 hours (3.5 in), ending 16 hours ago
  const snowing = (x) => x > h(-23) && x <= h(-16);
  const om = omSeries28(now, { snowfall: (x) => (snowing(x) ? 0.5 : 0), precipitation: (x) => (snowing(x) ? 0.07 : 0), weather_code: (x) => (snowing(x) ? 73 : 3) });
  const rep = (k, magnitude, distanceMi) => ({ t: h(k) - 10 * 60e3, kind: 'snow', typetext: 'SNOW', magnitude, distanceMi, dir: 'E', total: true });
  // measured: 7 in two miles away and 5 in ten miles away, an hour after the snow ended
  const snap = { om, aq: null, grid: null, alerts: [], fetchedAt: now, stormReports: [rep(-15, 7, 2), rep(-15, 5, 10)] };
  const fixes = snowCorrections(snap);
  assert.equal(fixes.length, 2);
  assert.ok(Math.abs(fixes[0].modelIn - 3.5) < 1e-9 && Math.abs(fixes[0].factor - 2) < 1e-9);
  // nearer reports count more (1 ÷ distance²): factor (2 × 1/4 + 10/7 × 1/100) ÷ (1/4 + 1/100) ≈ 1.978
  const at = measuredSnow12h(snap, h(-16));
  assert.ok(Math.abs(at.amount - 3.5 * ((2 / 4 + (5 / 3.5) / 100) / (1 / 4 + 1 / 100))) < 1e-9, `${at.amount}`);
  assert.match(at.src, /Snow reports within 15 mi: 6\.9 in measured \(2 reports/);
  assert.equal(measuredSnow12h({ ...snap, stormReports: [] }, h(-16)), null);
  assert.equal(measuredSnow12h(snap, h(30)), null, 'hours no report covers keep the model');
  // two totals covering the same snow don't add up: an evening report and the next morning's 24-hour total
  const both = { ...snap, stormReports: [rep(-15, 7, 2), rep(-3, 7, 2)] };
  assert.ok(Math.abs(measuredSnow12h(both, h(-16)).amount - 7) < 1e-9);
  // the day rescored: 3.5 in was advisory level, the measured 6.9 in is Winter Storm Warning level
  const day = (s) => scoreDays(s, 'UTC', h(-36), h(-12), { minHours: 1 })[0];
  assert.equal(day({ ...snap, stormReports: [] }).peak.floor.event, 'Winter Weather Advisory–level snow or ice');
  const fixed = day(snap);
  assert.equal(fixed.peak.floor.event, 'Winter Storm Warning–level snow');
  assert.match(fixed.peak.factors.find((f) => f.key === 'snow').source, /Snow reports within 15 mi/);
  // where the model had no snow at all, the total is spread over the 12 hours before the report
  const dry = { ...snap, om: omSeries28(now), stormReports: [rep(-15, 6, 2)] };
  assert.ok(Math.abs(measuredSnow12h(dry, h(-16)).amount - 6) < 1e-9);
});
