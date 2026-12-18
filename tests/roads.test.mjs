import test from 'node:test';
import assert from 'node:assert/strict';
import { surfaceSlickness, roadsRow, roadsVerdict, roadsWintry, loadRoadStations, loadMiDrive, ROADS } from '../js/roads.js';
import { computeImpact } from '../js/scoring.js';
import { explainImpactFactor } from '../js/explain.js';
import { fields, parseTime, parseIncident, parsePlow, easternToUtc } from '../scripts/fetch-roads.mjs';

const near = (x) => Math.abs(x) < 1e-9;

test('road surfaces: ice and snow are slick, slush and freezing wet half, treated or above-freezing wet not', () => {
  assert.equal(surfaceSlickness('Ice'), 1);
  assert.equal(surfaceSlickness('Black Ice'), 1);
  assert.equal(surfaceSlickness('Snow'), 1);
  assert.equal(surfaceSlickness('Ice Warning'), 1);
  assert.equal(surfaceSlickness('Ice', 34), 1);
  assert.equal(surfaceSlickness('Ice', 36), 0.5); // melting
  assert.equal(surfaceSlickness('Ice Watch'), 0.5);
  assert.equal(surfaceSlickness('Slush'), 0.5);
  assert.equal(surfaceSlickness('Frost'), 0.5);
  assert.equal(surfaceSlickness('Wet', 31), 0.5);
  assert.equal(surfaceSlickness('Moist', 30), 0.5);
  assert.equal(surfaceSlickness('Wet', 35), 0);
  assert.equal(surfaceSlickness('Wet and chemically treated', 28), 0);
  assert.equal(surfaceSlickness('Dry', 20), 0);
  assert.equal(surfaceSlickness(null), null);
  assert.equal(surfaceSlickness('Error'), null);
});

const station = (o) => ({ id: 'X', name: 'I-75 Bridge', distanceMi: 20, dir: 'NW', t: 0, surface: 'Ice', slick: 1, pavementF: 28, airF: 27, ...o });

test('slick roads: 15 × slickness × closeness of the worst station within 40 mi', () => {
  const r = roadsRow({ stations: [station({}), station({ name: 'Far', distanceMi: 50 }), station({ name: 'Slushy', surface: 'Slush', slick: 0.5, distanceMi: 5 })], incidents: null });
  // Ice at 20 mi: 1 × (1 − 20/40) = 0.5; slush at 5 mi: 0.5 × 0.875 = 0.4375 → ice wins
  assert.ok(near(r.s - 0.5));
  assert.ok(near(r.points - 7.5));
  assert.equal(r.roadDetail.worst.name, 'I-75 Bridge');
  assert.match(r.display, /^Ice 20 mi NW/);
});

test('crashes add points only when the roads are wintry; otherwise they are traffic', () => {
  const crash = (mi) => ({ type: 'Crash', title: 'Crash on I-75', crash: true, distanceMi: mi, dir: 'N' });
  const dry = { stations: [station({ surface: 'Dry', slick: 0 })], incidents: [crash(0), crash(12.5)] };
  const r1 = roadsRow(dry, { tempF: 40 });
  assert.equal(r1.points, 0);
  assert.match(r1.display, /2 crashes within 25 mi, traffic only/);
  assert.equal(roadsVerdict(dry, { tempF: 40 }).key, 'traffic');
  // Snow falling at 30 °F: wintry, so each crash adds 1.5 × closeness: 1.5 × 1 + 1.5 × 0.5 = 2.25
  const r2 = roadsRow(dry, { tempF: 30, precipTypes: ['snow'] });
  assert.ok(near(r2.points - 2.25));
  assert.equal(roadsVerdict(dry, { tempF: 30, precipTypes: ['snow'] }).key, 'wintry-crashes');
  // Plows plowing nearby also make it wintry
  assert.ok(roadsWintry({ plows: [{ plowing: true }] }, { tempF: 40 }).wintry);
  assert.ok(!roadsWintry({ plows: [{ plowing: false, status: 'Applying Material' }] }, { tempF: 40 }).wintry);
});

test('the roads row joins the score now and explains itself', () => {
  const c = { tempF: 28, feelsLikeF: 20, roads: { stations: [station({ distanceMi: 10 })], incidents: [] } };
  const r = computeImpact(c);
  const row = r.factors.find((f) => f.key === 'roads');
  assert.ok(near(row.points - 11.25)); // 15 × 1 × 0.75
  assert.ok(r.raw >= 11.25);
  assert.ok(!r.missing.includes('roads'));
  const x = explainImpactFactor(row);
  assert.equal(x.status, 'scoring');
  assert.match(x.steps[0].text, /slickness 1 × closeness \(1 − 10 ÷ 40 = 0\.75\) = 0\.75/);
  assert.match(x.steps.at(-1).text, /15 × 0\.75 = 11\.25/);
  // No road data: no row at all
  assert.equal(computeImpact({ tempF: 28 }).factors.find((f) => f.key === 'roads'), undefined);
});

test('road stations from IEM: near, fresh, worst sensor, coldest pavement', async () => {
  const now = Date.parse('2026-12-14T20:00:00Z');
  const data = [
    { station: 'MC125', name: 'I-75 Zilwaukee Bridge ', lat: 43.48, lon: -83.92, utc_valid: '2026-12-14T19:50:00Z', tmpf: 27, scond0: 'Moist', scond1: 'Ice', scond2: null, scond3: null, tsf0: 29.5, tsf1: 28.1, tsf2: null, tsf3: null },
    { station: 'OLD', name: 'Stale', lat: 43.6, lon: -83.6, utc_valid: '2026-12-14T15:00:00Z', scond0: 'Ice' },
    { station: 'AIR', name: 'Air only', lat: 43.6, lon: -83.6, utc_valid: '2026-12-14T19:55:00Z', scond0: null },
    { station: 'FAR', name: 'Far', lat: 46.3, lon: -86.0, utc_valid: '2026-12-14T19:55:00Z', scond0: 'Ice' },
  ];
  const getJSON = async (url) => { assert.match(url, /network=MI_RWIS/); return { data }; };
  const list = await loadRoadStations({ lat: 43.6282, lon: -83.5572, state: 'MI', getJSON, now });
  assert.equal(list.length, 1);
  assert.equal(list[0].surface, 'Ice');
  assert.equal(list[0].pavementF, 28.1);
  assert.equal(list[0].name, 'I-75 Zilwaukee Bridge');
  assert.ok(list[0].distanceMi > 15 && list[0].distanceMi < 25);
});

test('Mi Drive copy: nearby only, crashes flagged, a stale copy is refused', async () => {
  const now = Date.parse('2026-12-14T20:00:00Z');
  const feed = {
    fetchedAt: now - 5 * 60e3,
    incidents: [
      { id: 1, lat: 43.63, lon: -83.6, type: 'Crash', title: 'Crash on M-81', location: 'M-81 at Akron Rd', reportedAt: now - 600e3 },
      { id: 2, lat: 43.63, lon: -83.6, type: 'Disabled Vehicle', title: 'Disabled Vehicle on M-81' },
      { id: 3, lat: 42.0, lon: -86.4, type: 'Crash', title: 'Crash on US-31' },
    ],
    plows: [{ id: 9, lat: 43.7, lon: -83.5, name: 'Plow', status: 'Plowing and Applying Material' }],
  };
  const md = await loadMiDrive({ lat: 43.6282, lon: -83.5572, getJSON: async () => feed, now });
  assert.deepEqual(md.incidents.map((x) => [x.id, x.crash]), [[1, true], [2, false]]);
  assert.equal(md.plows.length, 1);
  assert.ok(md.plows[0].plowing);
  await assert.rejects(loadMiDrive({ lat: 43.6, lon: -83.5, getJSON: async () => ({ ...feed, fetchedAt: now - 2 * 3600e3 }), now }), /min old/);
});

test('fetch-roads: Mi Drive popups parse into clean fields and Eastern times', () => {
  const html = "<div class='stripeLight' ><strong>Location: </strong>NB US-31 At Napier Ave Exit 30</div><div class='stripeDark' ><strong>Lanes Blocked: </strong>Left Shoulder, Left Lane</div><div class='stripeLight' ><strong>Event Type: </strong> Crash</div><div class='stripeDark' ><strong>County: </strong>Berrien</div><div class='stripeDark' ><strong>Reported:</strong> 2:21 PM";
  const f = fields(html);
  assert.equal(f.Location, 'NB US-31 At Napier Ave Exit 30');
  assert.equal(f['Event Type'], 'Crash');
  const now = Date.parse('2026-12-14T19:55:00Z'); // 2:55 PM EST
  const inc = parseIncident({ id: 5, latitude: 42.1, longitude: -86.4, title: 'Crash on NB  US-31', message: html }, now);
  assert.equal(inc.type, 'Crash');
  assert.equal(inc.title, 'Crash on NB US-31');
  assert.equal(inc.lanes, 'Left Shoulder, Left Lane');
  assert.equal(new Date(inc.reportedAt).toISOString(), '2026-12-14T19:21:00.000Z');
  // A time later than now (with no date) was yesterday
  assert.equal(new Date(parseTime('11:50 PM', now)).toISOString(), '2026-12-14T04:50:00.000Z');
  // Summer: Eastern daylight time
  assert.equal(new Date(easternToUtc(2026, 7, 1, 12, 0)).toISOString(), '2026-07-01T16:00:00.000Z');
  const plow = parsePlow({ id: 88, latitude: 42.5, longitude: -84.2, title: 'Weird Plow', message: "Applying Material<br/><div><img src='x.jpg'></div><strong>Updated: </strong>12/14/2026, 2:38 PM" }, now);
  assert.equal(plow.status, 'Applying Material');
  assert.equal(new Date(plow.updatedAt).toISOString(), '2026-12-14T19:38:00.000Z');
});

test('road settings are the documented ones', () => {
  assert.equal(ROADS.pointsPerUnit, 15);
  assert.equal(ROADS.stationReachMi, 40);
  assert.equal(ROADS.crashReachMi, 25);
  assert.equal(ROADS.pointsPerUnit * ROADS.crashUnit, 1.5);
});
