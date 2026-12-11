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
