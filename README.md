# Weather Intensity

**Open it: https://johnlivingstein.github.io/weather-intensity/**

A phone app (installable web app, no app store) that shows **one number for how intense the weather is right now where you are**, plus how far today is from normal for this place and time of year.

- **Impact Score**: how rough it is to be outside right now. 0 = calm, 100 = all 14 weather factors at their "clearly severe" benchmarks at once. Hail counts by stone size squared, from the NWS warning or a station report (looking back, a warning's hail counts only where hail was reported), and wind by its speed, or past the NWS warning level by speed squared, its force. For any past day you can enter what actually happened at your place (hail size, strongest gust, rain, snow, ice) and the day is rescored with it; entries stay on your phone. Hazards that are worse together (wind + snow, wind + ice, wind + thunder, rain + thunder, wind + cold rain) earn a combination bonus on top. There is no upper limit: historic storms score well above 100.
- **Anomaly Score**: how unusual current conditions are compared with the last 30 years at your location, on this date (±7 days) and at this hour. 100 = on average 3 standard deviations from normal.
- **Bands**: 0–20 Calm · 20–40 Noticeable · 40–70 Rough · 70–100 Severe · 100–150 Violent · 150–200 Destructive · 200–300 Extreme · 300–500 Catastrophic · 500+ Apocalyptic.

What you can do:

- **Tap either score** to see the calculation: the total added up, then **Show the math** under each factor, which lays out every step with the real numbers plugged in (onset, severe benchmark, s, weight, points; or normal, σ, z for the Anomaly). **Open all** expands every factor at once. Tapped days show the same.
- **NWS alerts set a minimum, and the weather adds on top:** Advisory 40, Watch 55, Warning 75, Tornado Warning 100 (125 confirmed, 150 considerable damage, 200 Tornado Emergency), plus a quarter of the weather's points, so two warned storms only read the same if their weather does. **Weather that meets an alert's criteria counts the same, issued or not** (e.g. 58 mph gusts count as a High Wind Warning), so wind storms, cold snaps and heat waves score as Severe in forecasts and history too. Wildfire smoke counts by the EPA air quality bands (Unhealthy 40, Very Unhealthy 75, Hazardous 90), using what the nearest EPA monitors **measured**, not a model: the July 16, 2026 smoke (AQI 394 at Bay City) scores 97 (Severe).
- **What actually happened counts:** NWS storm reports within 15 miles (tornado touchdowns, hail, measured gusts, wind damage, flooding) add to the score for that hour, today and on every past day. A confirmed tornado within a mile adds about 80 points or more; tornadoes and hail count within 5 miles, the rest within 15, and hail is never counted twice.
- **Roads nearby:** in a snow or ice event the score for right now adds what the road sensors in the pavement report (ice, snow or slush within 40 miles; state DOT road weather stations), and a Roads card shows them. In Michigan it also lists MDOT crashes and plows within 25 miles, and tells weather from traffic: crashes add points only when the roads are wintry, otherwise they're labelled ordinary traffic. MDOT's feed is copied every 10 minutes from November to April (now and then the rest of the year) by a GitHub Actions job (`.github/workflows/roads.yml`) to the `data` branch, because browsers can't read it directly.
- **Measured snow corrects past days:** where NWS snow reports lie within 15 miles, the model's snowfall for those hours is scaled to what was measured, so a storm that overperformed (December 14, 2026: 6.2 in measured against the model's 3.4) is rescored, here from 50 to 84.
- **7-day chart:** the Impact Score for every hour of the coming week, with each day's peak in a tile underneath. Past day 2, visibility is estimated from how hard rain or snow is falling, so a snowstorm keeps its whiteout points all week. Drag along the chart to read any hour. Its axis grows when any hour goes above 100.
- **Tap a day** to see why it scored what it did: its worst hour factor by factor, how many hours it spends in each band, and what each forecast model says.
- **Day average:** a day's score is its worst hour; beside it, each day also shows its average (all 24 hourly scores ÷ 24), so a foggy morning on an otherwise calm day (peak 43, average 9) reads differently from a day rough all day long (peak 44, average 44). It's under each day tile, in each day's panel, as a line across each history bar, in the history list and in the CSV. It changes no score. Since v42 the history chart's bars are the day averages, with a line at each day's peak, and averages have their own scale (the band names at half the hourly numbers: an average of 20 is a Rough day).
- **± ranges:** each future day shows how uncertain its score is, from 161 forecast runs of five models (GFS, ECMWF, ICON, GEM, UKMO). Models with finer grids count more: ICON (13 km) about 31%, UKMO (20 km) 20%, and GFS, ECMWF and GEM (25 km) 16% each. A model only counts for a day its forecast fully reaches, and once no finer-grid model reaches a day, the models that do count equally. A shaded band on the chart shows the likely range hour by hour.
- **Past days:** the history card shows each of the last 30 days' low and peak; tap one to see why it peaked. Every day is **saved on your phone and kept**; the first open backfills the last 92 days. Past days use what the nearest weather station measured plus past NWS alerts (a station's rain-gauge total only counts as snow up to what the snow it reported can hold), so a day with a Tornado Warning scores at least 100 (since late 2007, only if the warning's polygon covered your location), with a weather model filling gaps.
- **Export all days (CSV)** gives you a spreadsheet copy of the saved history.
- **Look up a day** with the date picker: any date from 1940 to a week ahead.
- **Full screen:** tap ⤢ on either chart. It shows just the chart, a row of days to zoom into (each day as 24 hourly bars), a readout for the hour you're touching, and the band key. **Pinch to zoom** in or out and pan with two fingers; history can zoom out to every saved day. Turn the phone sideways for a wider chart; × or your phone's back button closes it.
- **Car mode:** tap the car button at the top for a big, dark screen for a phone on the dashboard: the score and its band, any warning in effect and when it ends, and the next 6 hours. It keeps the screen on, refreshes every 5 minutes, and can read the score out loud (**Read it out**); with **Spoken alerts** on it speaks up when the band changes or a new warning starts. Turn the phone sideways for a two-column layout. (CarPlay can't show web apps, so this is for a phone mount.)
- **Refresh:** pull down or tap ↻. Offline, the app shows the last result with its time.

All the math, every threshold and weight, and worked examples are in **[METHODOLOGY.md](METHODOLOGY.md)**.

## Install it on your phone

Open **https://johnlivingstein.github.io/weather-intensity/** on your phone, then:

**iPhone (Safari)**
1. Tap the **Share** button (square with an arrow).
2. Scroll down and tap **Add to Home Screen**, then **Add**.
3. Open it from the home screen and tap **Allow** when it asks for your location.
   If you tapped *Don't Allow*: Settings → Privacy & Security → Location Services → Safari Websites → *While Using the App*.

**Android (Chrome)**
1. Tap the **⋮** menu.
2. Tap **Add to Home screen** (or **Install app**), then **Install**/**Add**.
3. Open it and allow location when asked.
   To change it later: long-press the icon → App info → Permissions → Location.

Without location permission the app uses the fallback point 43.6282, −83.5572 and says so at the top.

**Updates install themselves.** When a new version is published, the app downloads it the next time you open it and reloads once onto it, usually within a few seconds.

## Data sources (all free, no keys)

National Weather Service (`api.weather.gov`: points, gridpoint raw forecast, station observations, active alerts) · EPA AirNow (measured air quality: the monitor layer for the last day, daily files for past days) · Open-Meteo Air Quality (UV, AQI forecast) · Open-Meteo Forecast (visibility, pressure trend, backup) · Open-Meteo Archive / ERA5 (30-year hourly normals, cached on the phone) · Open-Meteo Ensembles (GFS, ECMWF, ICON, GEM, UKMO; 161 runs for the ± ranges) · Open-Meteo past days (history) · Iowa Environmental Mesonet (past station measurements, past NWS alerts, NWS storm reports, and state DOT road weather stations) · MDOT Mi Drive (Michigan crashes and snowplows, copied to the `data` branch).

## Development

No build step. These are plain ES modules.

```bash
npm test            # unit tests for the scoring (node --test, Node 18+)
npm run live        # fetch live data for the fallback point and print the full breakdown
npm run bump        # new release: raise the app version (shown at the bottom of the app)
node scripts/live.mjs 42.33 -83.05   # …or any US latitude/longitude
node scripts/examples.mjs            # regenerate the worked examples in METHODOLOGY.md
node scripts/serve.mjs               # serve locally without caching, then open http://localhost:8766
```

| File | What it does |
|---|---|
| `js/scoring.js` | The scoring engine: factors, onsets, references, weights, alert minimums (tornado tags included), bands. Pure functions. |
| `js/data.js` | Fetches and normalizes NWS and Open-Meteo data. |
| `js/climate.js` | Builds and caches the 30-year hourly climatology. |
| `js/explain.js` | Turns each scored factor into the step-by-step working shown under **Show the math**. Pure functions. |
| `js/car.js` | What car mode shows and the sentence it reads aloud. Pure functions. |
| `js/report.js` | Picks the best source per factor, scores now and every hour of the next 7 days, explains gaps. |
| `js/app.js`, `js/chart.js`, `css/app.css`, `index.html` | The app screen. |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable PWA and offline shell. |
| `tests/` | Unit tests and sample scenarios. |

When you change any file the app loads, run `npm run bump`. It raises the version shown in the app (`js/version.js`) and the cache name in `sw.js` together. `npm test` fails if the two ever disagree or a new file is missing from the offline list. Installed copies fetch the new version on their next open (or when resumed) and reload onto it once.

Not an official warning service. Always follow NWS warnings.
