# Weather Intensity: how the numbers are made

The app shows two numbers:

| Score | Question it answers | 0 means | 100 means |
|---|---|---|---|
| **Impact Score** | How rough is it to be outside right now? | Nothing about the weather is bothering anyone | All 14 weather factors sitting at their "clearly severe" benchmarks at the same time (combination bonuses come on top) |
| **Anomaly Score** | How unusual is this for here, at this time of year? | Exactly normal for this place, date and hour | On average, conditions are 3 standard deviations from normal |

Neither score has an upper limit, and nothing flattens out near the top: there are no caps, clamps, logistic curves or tanh.

- **Every single factor is linear.** It starts at 0 and rises in a straight line as conditions get worse. A factor twice as far past its benchmark scores twice as many points. Hail is measured by the stone's size², because its damage grows with the square (§2.4.1). Gusts and sustained wind count by their speed up to the NWS warning level, the way wind is felt (from a 10 mph gust or a 5 mph breeze), and by speed², the wind's force, past it (§2.3.1). The two meet at the benchmark, so the line only steepens there.
- **Slick roads (§2.7.2)** add points for right now when the pavement sensors in the road report ice, snow or slush nearby, and crashes count only when the roads are wintry, so ordinary traffic doesn't move the score.
- **Combination bonuses (§2.6)** add extra points when two hazards hit at once, such as wind with snow, or wind with cold rain. Each bonus multiplies the two factors, so it is still a straight line in either one while the other holds steady. When both worsen together, it grows faster than a straight line, which is the point.

All the formulas, onsets, references and weights below are exactly what the code uses (`js/scoring.js`). The worked examples were printed by the real engine (`node scripts/examples.mjs`).

---

## 1. Labels

The same breakpoints are used for both scores. The top band has no ceiling.

| Range | Impact label | Anomaly label |
|---|---|---|
| 0 – 20 | Calm | Near normal |
| 20 – 40 | Noticeable | Noticeable |
| 40 – 70 | Rough | Unusual |
| 70 – 100 | Severe | Very unusual |
| 100 – 150 | Violent | Extreme |
| 150 – 200 | Destructive | Exceptional |
| 200 – 300 | Extreme | Historic |
| 300 – 500 | Catastrophic | Unprecedented |
| 500 and up | Apocalyptic | Beyond records |

The Anomaly labels use different words because "Rough" and "Calm" describe weather, not how far it is from normal. The numeric breakpoints are identical.

Until v32 the Impact names above Severe ran Extreme, Violent, Destructive. Extreme now sits at 200–300, just below Catastrophic, so the word is kept for storms that truly earn it. Only the names moved: the breakpoints, the colours and every score are unchanged. The Anomaly names did not change, so an Anomaly of 100–150 is still called Extreme.

The bands are only names for stretches of the scale. They do not change the score, which keeps climbing in a straight line through every band.

The tiers above 100 get wider as they go up (50, 50, 100, then 200 points), so each new name marks a clearly bigger event:

| Band | Example | Anomaly equivalent |
|---|---|---|
| Violent | A thunderstorm with 2 in (hen egg) hail, about 127; the same storm with 1.75 in (golf ball) hail, about 114 | Conditions averaging 3σ from normal |
| Destructive | The 1978 Great Lakes blizzard, about 160; a thunderstorm with 2.75 in (baseball) hail, about 174 | 4.5σ |
| Extreme | 4 in (softball) hail, about 287; the 231 mph gust on Mt. Washington in 1934, the surface record, about 275 | 6σ |
| Catastrophic | A Category 4 hurricane eyewall, about 306 | 9σ |
| Apocalyptic | A hurricane eyewall with 14 in/hr of rain, near the world record for hourly rainfall, about 1,060 | 15σ |

The top band, Apocalyptic, is open-ended. In the app it is drawn with red hazard stripes, so it never depends on color alone.

---

## 2. Impact Score

### 2.1 The one rule every factor follows

For each factor *i*, the app compares today's value with two numbers:

- **onset**: the point where the factor starts to matter.
- **reference**: a clearly severe benchmark. Wherever possible this is an official NWS warning criterion or an EPA AQI band.

```
            value − onset
s_i = max( 0, ─────────────────── )
            reference − onset
```

- Below the onset, s = 0.
- At the onset, s = 0.
- At the reference, s = 1.
- Past the reference it keeps going: twice as far past the onset gives s = 2, ten times gives s = 10. There is no cap.

For "lower is worse" factors (visibility), the reference is smaller than the onset. The same formula then automatically grows as visibility drops.

Hail, and wind past its warning level, put a square into the same formula: value, onset and reference are all squared (§2.3.1, §2.4.1), so their benchmarks stay exactly where the NWS puts them.

### 2.2 Adding the factors up

```
Impact = Σ  w_i · s_i   +   Σ  c_k · s_a · s_b
         (14 factors,       (4 combination bonuses, §2.6)
          weights add to 100)
```

Each factor contributes `w_i × s_i` **points**, and each bonus `c_k × s_a × s_b`. Those points are what you see when you tap the score, and **Show the math** under each one lays out the calculation with the real numbers plugged in.

### 2.3 Factors, onsets, references, weights

| # | Factor | Measured as | Onset | Reference (s = 1) | Why that reference | Weight |
|---|---|---|---|---|---|---:|
| 1 | Feels-like temperature, cold side | °F distance below 65 °F | 10° (55 °F) | 90° (−25 °F wind chill) | NWS Extreme Cold Warning criterion used by Great Lakes offices | 20 |
| 1 | Feels-like temperature, hot side | °F distance above 65 °F | 10° (75 °F) | 40° (105 °F heat index) | NWS Extreme Heat Warning criterion used by Great Lakes offices | (same 20) |
| 2 | Precipitation | liquid rate (in/hr) × type multiplier (§2.4) | 0 | 0.30 in/hr rain-equivalent | NWS/AMS definition of *heavy* rain (> 0.30 in/hr) | 18 |
| 3 | Wind gusts | mph; speed² past 58 mph (§2.3.1) | 10 mph (15 mph on the speed² scale) | 58 mph | NWS High Wind Warning and severe-thunderstorm gust criterion | 8 |
| 4 | Sustained wind | mph; speed² past 40 mph (§2.3.1) | 5 mph (10 mph on the speed² scale) | 40 mph | NWS High Wind Warning sustained criterion | 5 |
| 5 | Visibility | miles (lower is worse) | 5 | ¼ | NWS Dense Fog Advisory and Blizzard Warning visibility | 9 |
| 6 | Thunder | % chance of thunder in this hour | 15 % | 75 % | NWS wording: below 15 % is not mentioned; 75 %+ means thunderstorms are expected | 9 |
| 7 | Hail | stone size squared, in² (§2.4.1) | ½ in (marble): 0.25 | 1 in (quarter): 1 | NWS severe-thunderstorm hail criterion | 10 |
| 8 | Ice accretion | inches of ice in the last 12 h (this hour included) | 0 | 0.25 in | NWS Ice Storm Warning criterion | 3 |
| 9 | New snow | inches of snow in the last 12 h (this hour included) | 0 | 6 in | NWS Winter Storm Warning criterion for southern Michigan (6 in / 12 h) | 2 |
| 10 | Air quality | US AQI | 50 | 150 | Top of "Unhealthy for Sensitive Groups"; above 150 it is unhealthy for everyone (EPA) | 4 |
| 11 | Humidity | dew point °F | 60 | 75 | 60 °F is where air starts to feel sticky; 75 °F+ is oppressive | 4 |
| 12 | UV index | index | 2 | 8 | EPA "Very High": unprotected skin burns in about 15 minutes | 3 |
| 13 | Sky cover | % | 50 | 100 | Mostly cloudy → overcast (small weight: gloom, not danger) | 3 |
| 14 | Pressure change | absolute change over the last 3 h, mb | 1 | 6 | 6 mb / 3 h is what airport reports flag as "pressure rising/falling rapidly" | 2 |
| | | | | | **Total** | **100** |

**Snow and ice count what has already come down.** These two factors stand for snow on the roads and ice on trees and lines, so they total the last 12 hours, this hour included. Until v28 the window reached 6 hours ahead, which scored a dry hour Severe two hours before the snow began. The Anomaly Score (§3.3) still compares the 12 hours around now, because its 30-year normals are built that way.

The comfort point is 65 °F. Feels-like uses the official NWS formulas: wind chill when the air temperature is 50 °F or colder and the wind is over 3 mph, heat index when it is 80 °F or warmer, and plain air temperature otherwise.

#### 2.3.1 Wind counts by its speed, and by speed² past the warning level

```
up to the reference:  s_wind = max( 0, (speed − light onset) ÷ (reference − light onset) )
past the reference:   s_wind = (speed² − onset²) ÷ (reference² − onset²)
```

| | Light onset | Onset (speed² scale) | Reference |
|---|---:|---:|---:|
| Gusts | 10 mph | 15 mph | 58 mph |
| Sustained wind | 5 mph | 10 mph | 40 mph |

Both lines give s = 1 at the reference, a 58 mph gust or a 40 mph sustained wind (the NWS High Wind Warning criteria), so those still earn exactly their full weights, 8 and 5. The scale is one unbroken line that steepens there.

| Gust | Plain mph (to v30, v37) | Speed² throughout (v31–v36) | Now (v38) | Points now (weight 8) |
|---|---:|---:|---:|---:|
| 20 mph | 0.116 | 0.056 | 0.208 | 1.7 |
| 30 mph | 0.349 | 0.215 | 0.417 | 3.3 |
| 45 mph | 0.698 | 0.573 | 0.729 | 5.8 |
| 58 mph (NWS warning) | 1.000 | 1.000 | 1.000 | 8.0 |
| 70 mph | 1.279 | 1.489 | 1.489 | 11.9 |
| 100 mph | 1.977 | 3.114 | 3.114 | 24.9 |
| 150 mph | 3.140 | 7.096 | 7.096 | 56.8 |
| 231 mph (Mt. Washington, 1934) | 5.023 | 16.928 | 16.928 | 135.4 |

- **Why speed² past the warning level (since v31).** The push of the wind on a wall, a tree or a car grows with the square of its speed, and building codes size wind loads with speed², the way hail uses size². In plain mph, the strongest gust ever measured at the ground, 231 mph on Mt. Washington, NH in 1934 (EF5 strength), counted only 5 times a 58 mph gust although it pushes about 16 times as hard. With about 180 mph sustained, 20 °F and fog, it scored 101 in total, less than a thunderstorm with 2 in hail. On speed² it scores **275 (Extreme)**. A Category 4 hurricane eyewall (140 mph gusts, 110 mph sustained) went from 248 to **306 (Catastrophic)**, and Hurricane Camille's landfall (200 mph gusts, 175 mph sustained, 3 in/hr of rain) from 273 to **414**.
- **Why plain speed below it (since v37).** Below the warning level wind is mostly felt, not damaging: it chills, pushes and drives rain, and how hard it feels follows its speed (the NWS wind chill uses speed, not speed²). From v31 to v36, speed² applied all the way down and made a 30 mph gust count about 40% less than its speed, which helped a raw, rainy, windy evening on December 12, 2026 score as Calm (§2.6.1). Winds below 58 mph gusts and 40 mph sustained now count as they did before v31; stronger winds count as in v31–v36.
- **Light wind starts lower (since v38).** A 10 mph gust or a 5 mph breeze is already felt, so the plain-speed scale starts there instead of at 15 and 10 mph. It still reaches full weight at 58 and 40 mph, and the speed² scale past them is unchanged, so only winds below the warning level count a little more: a 20 mph wind with 30 mph gusts gets 5.5 points instead of 4.5.
- **The wind bonuses follow.** Blowing snow, ice + wind, storm winds and wind-driven rain (§2.6) use the same gust scale. The 1978 blizzard's 70 mph gusts are past the warning level, so its blowing-snow bonus stays at 45 points.
- **Measured-gust storm reports (§2.7) are unchanged:** one unit per 18 mph above 40.

### 2.4 Precipitation type multipliers

The same amount of water is far more dangerous when it freezes on contact. Each type's multiplier answers one question: how many inches of rain does one inch of this type's water equal, in danger?

```
multiplier = 0.30 in/hr  ÷  (rate at which this type is as dangerous as 0.30 in/hr of rain)
```

| Type | Rate that is as severe as heavy rain | Multiplier | Reasoning |
|---|---|---:|---|
| Rain (and drizzle, hail-bearing rain) | 0.30 in/hr | **1** | The reference itself |
| Snow | 0.05 in/hr of water ≈ ½ in/hr of snow | **6** | That pace reaches the 6 in Winter Storm Warning amount in about 12 h and makes untreated roads snow-covered |
| Sleet (ice pellets) | 0.025 in/hr | **12** | About ½ in of pellets in a few hours: roads become rutted ice |
| Freezing rain / freezing drizzle | 0.012 in/hr | **25** | Any steady glaze makes untreated roads and walks treacherous; at this rate trees and wires start to ice up within hours |

- **Mixed precipitation** is scored at the most dangerous type present, with one exception.
- **A rain/snow mix is split by temperature (since v41).** At 37 °F or warmer it is all rain, at 32 °F or colder all snow, and in between a straight blend: snow share = (37 − T) ÷ 5, so 34.5 °F is half and half. The snow share counts × 6, the rest as rain, and each drop counts once. Before v41 the whole amount counted as snow, and the wind-driven rain bonus (§2.6.1) counted the whole amount again as rain. A forecast for December 23, 2026 (a 40 °F mix at 0.08 in/hr with 35 mph gusts) scored 82 (Severe) that way; as the cold, windy rain it is, it scores 42. Mixes with sleet or freezing rain keep the most-dangerous-type rule.
- **A station's gauge total only counts as snow or sleet up to what the reported snow can hold.** A rain gauge measures water, not type, so its hourly total is scored as the precipitation the station reported *with* that total. Snow or sleet then counts only up to the most water that intensity can hold in an hour, and any more is scored as rain:

  | Reported intensity | Most water as snow or sleet | Why |
  |---|---:|---|
  | Light | 0.10 in/hr | Light snow rarely passes ½ in an hour; at a wet 5:1 ratio that's 0.10 in of water |
  | Moderate | 0.20 in/hr | About 1 in of snow an hour |
  | Heavy | 0.40 in/hr | 2–3 in of snow an hour, about the most that falls outside rare thundersnow |

  Each report in the hour still counts at its own typical rate (§5), and the more severe of the two readings is used. This only applies to station gauge totals; forecasts and weather models keep their own snow amounts, and rain and freezing rain are never capped.

  Why: on March 11, 2026, Caro's gauge caught 1.32 in in one hour during a thundery mix near 37 °F, reported as "unknown precipitation", after heavy snow earlier in the hour. Scored as snow (× 6), that was 13 in of snow in an hour and an Impact Score of 533 (Apocalyptic). Scored as the rain it most likely was, the hour is 111.6 (Violent), with wind-driven rain (§2.6.1) and light wind (§2.3.1) counted. The hour before, 0.46 in fell during *light* snow: 0.10 as snow × 6 + 0.36 as rain = 0.96 in/hr rain-equivalent, instead of 2.76.
- **Unknown type**: if nothing says what is falling, the app guesses snow at 34 °F or colder and rain above.
- **Small hail (GS in station reports)** means small hail *or* snow pellets, so it has no type of its own: the temperature decides (snow pellets at 34 °F or colder, small hail above), and any rain or snow reported at the same time sets the type first. On May 22, 2011, Joplin's airport reported "+TSRAGS" (heavy thunderstorm rain with small hail) at 63 °F as the EF5 tornado passed. Read as snow, that hour scored 519 (Apocalyptic) with a blowing-snow bonus in late May; read as rain, it scores 320 (Catastrophic), 206 of it from the tornado and storm reports.
- **Hail**: the water in a hailstorm is scored here as rain. The stones themselves are scored by the separate Hail factor (§2.4.1).

- **Freezing rain and sleet count at their multiplier only up to their own severe rate** (0.012 and 0.025 in/hr, the rates at which a glaze or pellets make every untreated surface treacherous). Beyond that, extra water adds danger the way heavy snow does (× 6), through more ice on trees and lines, rather than another × 25. Without this, 0.25 in/hr of freezing rain alone scored 415, above an EF5 tornado at your doorstep. Now it scores 144 (Violent), and 0.10 in/hr, a major ice storm, scores 94 (Severe):

  ```
  0.10 in/hr freezing rain = 0.012 × 25  +  0.088 × 6  =  0.83 in/hr rain-equivalent
  ```

Light freezing rain (0.04 in/hr) on a calm 31 °F day scores **86.0 (Severe)** with no alert issued: its ¼ in of ice meets the Ice Storm Warning criterion (§2.5.1), and the weather alone scores 43.9 (example C below).

#### 2.4.1 Hail

Hail is scored by the size of the stones, using **size squared**:

```
s_hail = max( 0, (size² − 0.5²) ÷ (1² − 0.5²) )
```

| Hail | Size | s | Points (weight 10) |
|---|---:|---:|---:|
| Pea, small hail | ¼ in | 0 | 0 |
| Marble (onset) | ½ in | 0 | 0 |
| Quarter (NWS severe) | 1 in | 1.0 | 10 |
| Golf ball | 1¾ in | 3.75 | 37.5 |
| Hen egg | 2 in | 5.0 | 50 |
| Baseball | 2¾ in | 9.75 | 97.5 |
| Softball | 4 in | 21 | 210 |

- **Why size squared.** Damage climbs much faster than a stone's width: a 2 in stone carries about 16 times the energy of a 1 in stone. Scoring on width alone left 2 in hail barely above a heavy snowstorm. Scoring on energy would put softball hail far above a hurricane eyewall. Size squared sits between the two. The score is still a straight line in size².
- **Where the size comes from.** First, the largest hail size stated in an NWS alert in effect for your location (Severe Thunderstorm and Tornado Warnings carry a "max hail size"). Second, a station report of hail: the size in its remarks (e.g. `GR 1 3/4`) when given, otherwise ¾ in (penny). Small hail and graupel count as ¼ in, below the onset.
- **The 7-day chart** uses the alerts in effect during each hour. Hail is too local to forecast for a single point, so the forecast grid's "chance of hail" wording is not used.
- **Looking back, a warning's hail only counts if hail fell (since v33).** A warning's "up to" size describes the storm anywhere in its polygon, and much of that area sees no hail at all. Live, the app can't know yet, so the warning's size counts while it is in effect. For past hours (history and looked-up days), the warning's size counts only if hail was **confirmed in that hour**: by the station, or by an NWS hail report within 5 miles, the reach hail reports have in §2.7. If a confirmed report is bigger than the warning's size, the report's size counts, because the storm beat the forecast. If neither confirms it, the Hail factor is 0 and the breakdown says why. The warning still sets its minimum (§2.5) either way. Past days whose storm reports couldn't be loaded keep the warning's size.
- A thunderstorm with 2 in hail scores **126.7 (Violent)** with no alert (example G below). A heavy 1 in/hr snowstorm with gusty wind scores **92.5 (Severe)**: 9 in in 12 hours is Winter Storm Warning level (example F).
- **Two real days:** at the fallback point (Akron, MI) on May 17, 2026, a Tornado Warning from 6:07 PM expected hail up to 1.75 in, and 2 in hail was reported 4.6 miles east at 6:13 PM. On June 10 a Tornado Warning expected hail up to 1.25 in, but no hail was reported anywhere nearby. Both days once read 75. Counting each warning's hail, they read 115 and 113, almost the same. Counting only hail that fell, May 17 reads **118.8** (2 in hail: 50 points) and June 10 **108.9** (no hail points). Their weather alone is 75.0 against 35.7; under a Tornado Warning only a quarter of it adds to the minimum of 100.

### 2.5 NWS alerts set a minimum, never a cap

If an NWS alert is in effect, it sets a minimum, and the weather still adds a quarter of its points on top:

| Alert type | Minimum |
|---|---:|
| Advisory (e.g. Winter Weather Advisory, Wind Advisory) | 40 |
| Watch (e.g. Winter Storm Watch, Tornado Watch) | 55 |
| Warning (e.g. Blizzard Warning, Severe Thunderstorm Warning) | 75 |
| Severe Thunderstorm or Flash Flood Warning tagged "considerable" damage (70 mph or 1¾ in hail; considerable flash flooding) | 85 |
| Extreme or Emergency (NWS severity "Extreme" or any other "Emergency") | 90 |
| Severe Thunderstorm Warning tagged "destructive" (80 mph or 2¾ in hail; it sets off phones' emergency alerts, as a Tornado Warning does) | 100 |
| Flash Flood Emergency (or any warning tagged "catastrophic") | 150 |
| **Tornado Warning**, radar-indicated | **100** |
| Tornado Warning, tornado confirmed (tag "observed") | 125 |
| Tornado Warning with a "considerable" damage threat (a PDS warning) | 150 |
| Tornado Emergency ("catastrophic" damage threat) | 200 |

```
weather  = Σ w_i · s_i  +  bonuses  +  storm reports
Impact   = max( weather ,  highest minimum + weather ÷ 4 )
```

The highest minimum is the larger of any alert in effect and any alert the weather itself qualifies for (§2.5.1).

- **Why the weather adds on top.** With a plain minimum, every storm under a Warning read exactly 75 unless its weather alone passed 75, so two very different tornado-warning days showed the same number. Adding a quarter of the weather keeps warned storms apart: two radar-indicated tornado warnings with weather scores of 45 and 77 read 111 and 119.
- **Tornado Warnings get their own minimums**, read from the warning's tags (past days use the same tags from the Iowa Environmental Mesonet's archive of storm-based warnings). A Tornado Warning means "take shelter now", so it starts in Violent.
- An alert only raises the score. If the weather alone is higher than minimum + weather ÷ 4, the weather is the score: the 1978 blizzard scoring 160 stays 160 under a Blizzard Warning.
- An alert counts only during its hazard window (onset → ends). A Winter Storm Warning that starts tomorrow does not lift today's number, but it does lift the 7-day chart from the hour it begins.
- **Hourly scores count every alert that overlaps the hour.** The 7-day chart and past days score each hour at its start, so a 40-minute Tornado Warning from 6:07 to 6:45 PM used to fall between two hours and count for neither. It now counts for the 6 PM hour. The score right now uses the alerts in effect right now.
- Statements (e.g. Special Weather Statement) have no minimum.
- **Only alerts about the weather you're in count.** Alerts that have no bearing on how intense the weather is set no minimum; the app still shows them, marked "doesn't affect the score", with the reason:

  | Doesn't count | Why |
  |---|---|
  | Frost Advisory, Freeze Watch/Warning, Hard Freeze | About protecting crops and plants |
  | Red Flag Warning, Fire Weather Watch | About wildfire danger |
  | Air Stagnation Advisory | About pollution build-up (air quality is scored separately) |
  | Flood Warning/Advisory (river and areal), Hydrologic statements | About water levels, often after the rain has stopped |
  | Coastal/Lakeshore Flood, Beach Hazards, Rip Current, High Surf, Low Water, Tsunami | About the shore and water |
  | Small Craft, Gale, Storm (marine), Hazardous Seas, Special Marine, Freezing Spray, Hurricane Force Wind | For boats on open water |
  | Child Abduction, Civil Danger, Evacuation, Avalanche, Earthquake, tests and others | Not about the weather |

  Everything else counts: thunderstorms and tornadoes, **flash floods** and **Flood Watches** (heavy rain), wind, snow, ice and blizzards, cold and heat, fog, smoke and dust, tropical storms and hurricanes.
- When an alert is what sets the number, the app says so and still shows the weather-only score.

#### 2.5.1 Weather at an alert's criteria counts as that alert

The single factors are scaled so that 100 means *every* factor at its severe benchmark at once. That leaves one hazard at its warning level with only its own weight: 58 mph gusts scored 14 (Calm), a −25 °F wind chill 21 and a 105 °F heat index 29, unless NWS had issued an alert. Issued alerts hid the gap live, but history before alerts were archived, forecast days before any alert, and missed warnings all undersold wind storms, cold snaps and heat waves. A multiplier on the whole score doesn't fix this: doubling it still leaves the wind storm at 27, while the 1978 blizzard would jump to about 300.

So weather that meets an NWS alert criterion counts as that alert, issued or not: the same minimum and the same quarter of the weather on top.

| Weather | Counts as | Minimum |
|---|---|---:|
| Gusts 58 mph or wind 40 mph | High Wind Warning | 75 |
| Wind chill −25 °F or colder | Extreme Cold Warning | 75 |
| Heat index 105 °F or hotter | Extreme Heat Warning | 75 |
| 6 in of snow in the last 12 h | Winter Storm Warning | 75 |
| ¼ in of ice in the last 12 h | Ice Storm Warning | 75 |
| US AQI 301 or higher (EPA Hazardous) | an extreme alert | 90 |
| US AQI 201 or higher (EPA Very Unhealthy) | a warning | 75 |
| Hail 2¾ in, or thunder with 80 mph gusts | Severe Thunderstorm Warning, destructive | 100 |
| Hail 1¾ in, or thunder with 70 mph gusts | Severe Thunderstorm Warning, considerable damage | 85 |
| Hail 1 in, or thunder with 58 mph gusts | Severe Thunderstorm Warning | 75 |
| Snow falling, visibility ¼ mi, gusts 35 mph, **for 3 hours in a row** | Blizzard Warning | 75 |
| The same for only 1 or 2 hours (a snow squall) | an advisory | 40 |
| Gusts 46 mph or wind 31 mph | Wind Advisory | 40 |
| Wind chill −15 °F or colder | Cold Weather Advisory | 40 |
| Heat index 100 °F or hotter | Heat Advisory | 40 |
| Visibility ¼ mi | Dense Fog Advisory | 40 |
| 3 in of snow in the last 12 h, or freezing rain or sleet falling | Winter Weather Advisory | 40 |
| US AQI 151 or higher (EPA Unhealthy) | an advisory | 40 |

The criteria are those of the Great Lakes NWS offices, the same ones the severe benchmarks (§2.3) come from. Air quality has no NWS criterion (an Air Quality Alert carries no level), so the EPA AQI bands stand in: Unhealthy for everyone counts as an advisory, Very Unhealthy as a warning, Hazardous as an extreme alert. Before v28, the June 2023 Canadian wildfire smoke at Detroit, among the worst air in the world that week, scored 13–26. The AQI itself also has to be measured rather than modelled (§5.1): on July 16, 2026 the Bay City monitor measured a daily AQI of 394 (Hazardous) while the air-quality model never passed 145, and the day scored 11.3. With measured air quality it scores **97.8 (Severe)**, with a day average of 96.2. With them, a hazard at warning level scores like an issued warning:

| Alone, no alert issued | Before | Now |
|---|---:|---:|
| 58 mph gusts, 40 mph wind | 13.6 | **78.4** |
| −25 °F wind chill | 21.1 | **80.3** |
| 105 °F heat index | 28.7 | **82.2** |
| ¼ mi fog | 15.2 | **43.8** |
| 6 in of snow in the last 12 h, calm | 38.7 | **84.7** |
| AQI 160 (smoke), otherwise a pleasant day | 4.9 | **41.2** |
| AQI 210 (thick smoke) | 6.9 | **76.7** |
| AQI 320 (hazardous smoke), 2 mi visibility | 17.0 | **94.2** |

**A blizzard needs three hours (since v40).** The NWS issues a Blizzard Warning when falling or blowing snow keeps visibility at ¼ mile or less with gusts of 35 mph for 3 hours or more. Before v40 a single hour meeting those numbers counted as one, and "snow falling" only needed a snow weather type, even with nothing measurable falling. On December 19, 2026 that turned one forecast hour (a model's brief snow burst, visibility 0.12 mi, gusts 37 mph, no snowfall in the NWS forecast) into 82 (Severe) between hours scoring about 20. Now snow must actually be falling (a rate above 0), and the hour must sit in a run of at least 3 such hours, counted across the neighbouring hours of the forecast or the record. A shorter whiteout counts as a snow squall at advisory level (40); that hour now scores 47. A single set of conditions scored on its own, with no hours around it, is still taken as part of a blizzard.

**The model's visibility must agree with the precipitation being scored (since v41).** The NWS grid here has no visibility, so it comes from the Open-Meteo model, while precipitation comes from the NWS first. When the NWS has nothing falling in an hour but the model does, the model's low visibility (under 5 mi) belongs to rain or snow the app isn't scoring, so it isn't used and the hour's visibility is "not forecast". Fog with nothing falling in either forecast is kept. With this the December 19 hour above scores 20, like the hours around it.

The model's snowfall, weather type and visibility are also read from the same hour now. Open-Meteo stamps an hour's precipitation and weather type at the hour's end; the app read the amount that way but took the type and visibility from the hour's start, so a one-hour snow burst showed its snow in one hour and its whiteout in the next.

The score's breakdown names the criterion, e.g. "Winter Storm Warning–level snow: minimum 75". One limit: past the criterion, a more extreme version of the same lone hazard adds only a quarter of its extra weather points (−45 °F wind chill scores 82.0 against 80.3 at −25 °F).

### 2.6 Combination bonuses: hazards that are worse together

Some hazards make each other worse. Wind with snow makes blowing snow and whiteouts. Wind with ice brings down ice-loaded trees and power lines. Wind driving cold rain through clothing brings on hypothermia. Adding their points separately understates that, so five pairs get a bonus:

```
bonus = c × s_a × s_b
```

`s_a` and `s_b` are the same scales the two factors already use: 0 at onset, 1 at severe, no cap. The one exception is wind-driven rain's cold-rain share (§2.6.1).

| Bonus | s_a | s_b | c | Why |
|---|---|---|---:|---|
| Blowing snow | Wind gusts | Snow: the larger of the falling rate (at the snow multiplier) and new snow in the last 12 h | 10 | Wind lifts falling and fresh snow into whiteouts and drifts |
| Ice + wind | Wind gusts | Ice accretion (last 12 h) | 6 | Ice-loaded trees and power lines break in wind |
| Storm winds | Wind gusts | Thunder chance | 6 | Thunderstorms bring sudden damaging gusts |
| Flash flooding | Rain rate (rain only, ÷ 0.30 in/hr) | Thunder chance | 4 | Downpours in thunderstorms flood roads quickly |
| Wind-driven rain (since v37) | Wind gusts | Cold rain: how wet × how cold, at most 1 (§2.6.1) | 40 | Wind drives cold rain through clothing and carries body heat away |

How the bonuses behave:

- **Zero unless both hazards are present.** Wind alone, or snow alone, gets no bonus.
- **Linear in each factor while the other holds steady.** Double the gust's excess (in speed², §2.3.1) at a fixed snowfall and the blowing-snow bonus doubles. The unit tests check this.
- **Faster than a straight line when both worsen together.** With both at 1 (severe), a bonus is worth c points. With both at 2, it is worth 4c. That compounding is the "worse together" effect. Wind-driven rain compounds only in the wind, because its cold-rain share stops at 1.
- **No cap**, same as everything else.
- **Mixed precipitation:** a rain/snow mix counts its snow share (§2.4) toward blowing snow and its rain share toward flash flooding and wind-driven rain. No water counts as both.
- **Blowing snow uses the larger of its two snow measures, not their sum.** Adding the falling rate and the 12-hour total counted the same snow twice; the 1978 blizzard got 72 points from this bonus alone, now 45.
- **The 14 single factors still add up to 100 at their benchmarks.** The bonuses are extra points on top.

Some combinations were already built in before the bonuses: wind chill (wind × cold), heat index (heat × humidity), and the freezing-rain multiplier (precipitation × temperature).

#### 2.6.1 Wind-driven rain (since v37)

```
bonus     = 40 × s_gust × cold rain
cold rain = how wet × how cold
how wet   = rain rate ÷ 0.04 in/hr, at most 1
how cold  = 1 at 50 °F or colder, falling in a straight line to 0 at 60 °F
```

Rain on its own at 48 °F is unpleasant; driven by 30 mph gusts it soaks through clothing, and wet clothing in wind loses body heat fast. Outdoor-safety guidance names cold, wet, windy weather in the 30s and 40s °F as the classic hypothermia weather, worse than dry cold. None of the single factors sees that: wind chill assumes dry skin, and light rain is a small fraction of heavy rain. On the evening of **December 12, 2026** at the default location it was 48 °F with 15–20 mph wind, 24–31 mph gusts and light rain, and the day scored **11 (Calm)** in v36, its peak set by the clear, cold small hours, not the evening.

- **How wet stops at 1.** Steady light rain, 0.04 in/hr (about 1 mm an hour), soaks you through within the hour, and more rain does not make you wetter. The Precipitation factor still counts every extra drop. Because this share stops at 1, the bonus has a larger weight than the others: steady cold rain with 58 mph gusts adds 40, and only stronger wind adds more.
- **How cold.** Air temperature, not feels-like, so the wind is not counted twice. Warm rain gets no bonus: in a summer thunderstorm the storm-wind and flash-flood bonuses apply instead. Snow, sleet and freezing rain go to blowing snow and ice + wind, not here.
- **What it does to real days.** At the default location the bonus moved the 30 days to December 12, 2026 only where rain fell with wind in the cold. December 12 went from 11.0 to **24.6 (Noticeable)** with v38's light-wind onsets: at 8 PM, 48 °F, gusts 31 mph and light rain give 3.2 (feels-like) + 1.8 (rain) + 3.5 (gusts) + 1.4 (wind) + 1.5 (sky) + 13.2 (wind-driven rain). November 26 (four hours of rain at 39–43 °F with 24–28 mph gusts) went from 23 to 38 and December 7 (41 °F, 30 mph gusts, light rain after midnight) from 15 to 30. Dry days moved by under a point and days set by an alert minimum not at all.
- **Its numbers are judgment calls.** There is no NWS criterion for it. The 0.04 in/hr, 50–60 °F and 40 were set so that a raw evening like December 12 reads Noticeable, not Calm and not Severe, and a cold, wind-driven downpour (40 °F, 0.30 in/hr, 40 mph gusts) reads Rough.

This is a deliberate change from the original "everything adds in a straight line" design, made on request: a blizzard should be worse than its wind and snow added up.

### 2.7 Reported storms nearby: what actually happened

Forecasts, models and even weather stations can miss a storm: a tornado path is a few hundred yards wide, and a station may be 10 miles away. So the score also counts what people actually saw. That means **NWS Local Storm Reports**, filed by trained spotters, police, emergency managers and NWS damage surveys, and fetched from the Iowa Environmental Mesonet archive. This applies to every day: right now (reports from the last 90 minutes), history, and looked-up dates.

Each report becomes "units" of severity, linear in its size. Tornadoes and hail count within **5 miles**, because their tracks and swaths are narrow; everything else within **15 miles**:

| Report | Units |
|---|---|
| Tornado | 4 + its EF rating (EF0 = 4, EF1 = 5 … EF5 = 9; unrated counts as EF0) |
| Hail | its size in inches (1 in = 1, 2 in = 2) |
| Wind gust (measured or estimated) | (mph − 40) ÷ 18 (58 mph = 1, 76 mph = 2) |
| Wind damage (trees, wires, buildings) | 1 |
| Flash flooding | 1 |
| Other flooding | ½ |
| Lightning damage, blizzard, dust storm, tropical storm | 1 |
| Rain, snow and ice totals | listed in the day panel, but **not scored** as reports: the accumulation factors measure them. Snow totals correct the model's snowfall for past hours (§2.7.3) |

```
points = 20 × Σ over kinds of report ( closeness × units of the strongest report of that kind )
closeness = 1 − distance ÷ reach        (1 at your location; reach 5 mi for tornadoes and hail, 15 mi otherwise)
```

- **Linear and uncapped**, like everything else: twice the hail, or twice as close, gives twice the points. An EF-5 at your location adds 180.
- **Counted once per kind:** the strongest report of each kind counts, so five reports of the same tornado count once. Different kinds add up, such as a tornado plus hail.
- **Hail counts once.** The Hail factor (§2.4.1) and a hail report describe the same stones, so a hail report only adds the points that go beyond the Hail factor's. On May 17, 2026 at the default location, a 2 in report 4.6 miles away confirmed the warning's hail and set the Hail factor to 2 in (50 points), so the report adds nothing more here.
- **Why 5 miles for tornadoes and hail:** a tornado path is a few hundred yards wide and a hail swath a few miles, so at 15 miles an EF1 still added 20 points to a place it never touched.
- **Timing:** events count in the hour they happened.
- **Totals don't count twice.** A 14 in snow report 2 miles away used to add 52 points while the snow-accumulation factor gave the same 14 in only 4.7, and a 5 in rain report added 64 points to each of 12 hours. Totals are now shown but not scored.
- **Left out:** marine reports, waterspouts and funnel clouds that didn't touch down.
- **On top of the 100:** these points are added on top of the 14 factors and the combination bonuses, and before the alert minimums.
- **Examples:**
  - An EF-1 touching down 1 mile away adds 20 × 0.8 × 5 = **80**; 3 miles away, 20 × 0.4 × 5 = **40**.
  - On **May 16, 2025**, an NWS-confirmed EF-0 touched down 1.5 miles west of St. Charles, MI, with wind damage 0.2 miles away. St. Charles peaked at **182.9 (Destructive)**: 76 points from the reports, plus measured torrential rain (0.85 in/hr), thunder, a 49 mph gust and 0.75 mi visibility.
- **Limits:** reports cover only what someone saw and filed. Rural damage may go unreported, and EF ratings come from later surveys, so a fresh report may be unrated (counted as EF0).

#### 2.7.1 What you saw at your place (since v34)

The station can be 10 miles away and storm reports only cover what someone filed, so for any **past** day you can enter what actually happened at your own place. Open the day (in history or a looked-up date) and use **At your place**:

| Box | What it sets for that hour | Range |
|---|---|---|
| Largest hail | Hail size (§2.4.1) | 0–8 in |
| Strongest gust | Gusts (§2.3.1) | 0–260 mph |
| Rain in the heaviest hour | Precipitation rate, as rain | 0–15 in |
| New snow | New snow (last 12 h) | 0–100 in |
| Ice on trees and wires | Ice accretion (last 12 h) | 0–4 in |

- **One hour, the worst one.** You pick the hour it happened (it starts at the day's peak hour). Your numbers are used for that hour only; every other hour keeps its own sources.
- **Your entry wins.** For that hour, each box you fill in replaces the station, the archive, the warning's hail size and the hail reports. The breakdown names the source as *You, at your place (entered in the app)*. Hail reports nearby describe the same stones, so once you enter hail they no longer add points; other storm reports (a tornado, wind damage) still count, by their distance, as in §2.7.
- **Empty keeps, 0 counts.** An empty box leaves that factor as it was. 0 is an entry: 0 in of hail means none fell at your place, whatever the warning said.
- **The rest of the formula is unchanged.** Alerts still set their minimums (§2.5), weather at alert criteria still counts as that alert (§2.5.1), and bonuses still apply (§2.6). A rain-gauge reading counts as rain, with no snow multiplier.
- **Rescoring.** Saving rescores the day at once. Days up to 92 back are rebuilt with the history, as a refresh does; older days come from the archive, like a looked-up date. Offline, the entry is saved and the day is rescored on the next successful refresh (recent days) or when you save again.
- **Stays on the phone.** Entries are kept in the browser's storage for that location, the same place history is kept. Nothing is sent anywhere, and *Remove* puts the day back to what the sources say.
- **Example: May 17, 2026 at the default location**, 6 PM hour. The 2 in hail report 4.6 miles away already set the Hail factor to 2 in, so the day is **118.8 (Violent)** either way:

  | Entered at 6 PM | Hail factor | Day peak |
  |---|---|---|
  | nothing | 2 in, from the report: 50 | 118.8 |
  | 2 in | 2 in, from you: 50 | 118.8 |
  | 2.75 in (golf ball) | 97.5 | 130.6 |
  | 0 in | 0 | 106.3 |
  | 2 in and a 70 mph gust | 50 (gust 11.9) | 121.1 |

  The Tornado Warning sets this day's score (final = 100 + raw ÷ 4, §2.5), so 47.5 more hail points add a quarter of that, 11.9.

#### 2.7.2 Slick roads nearby (since v39, right now only)

The weather factors say how rough it is to stand outside; they don't say whether the roads have iced up. Since v39 the score for right now adds what the road itself reports.

- **Road sensors.** State DOTs run road weather stations (RWIS) with sensors set into the pavement. Each reports the surface ("Dry", "Moist", "Wet", "Wet and chemically treated", "Slush", "Ice", "Snow"…) and the pavement temperature. The app reads them through the Iowa Environmental Mesonet (network `<state>_RWIS`), lists stations within 60 mi that reported in the last 3 hours (only those within 40 mi can score), and takes each station's worst lane sensor.
- **Slickness of a reading:**

  | Surface | Slickness |
  |---|---|
  | Ice, black ice, snow, ice/snow warning | 1 (0.5 if the pavement is above 34 °F: it is melting, or the sensor lags) |
  | Slush, frost, ice/snow watch | 0.5 |
  | Wet or moist at or below 32 °F, not treated | 0.5 |
  | Dry, moist, wet, or chemically treated | 0 |

- **Points:**

  ```
  slick units = slickness × (1 − miles ÷ 40)   worst station, 40 mi
  crash units = Σ 0.1 × (1 − miles ÷ 25)       crashes, 25 mi, wintry only
  points      = 15 × (slick units + crash units)
  ```

  Ice on the road at your location adds 15 points; ice reported 20 mi away adds 7.5. A crash at your location adds 1.5, one 12.5 mi away 0.75. (v39 and v40 used 30 points per unit; halved in v41 because one sensor on a bridge deck 21 miles away was supplying 14 of Akron's 38 points.)
- **Weather or traffic?** Crashes come from MDOT's Mi Drive map (Michigan only). A crash counts only when the roads are **wintry**: a road sensor within 40 mi reads slick, or snow or ice is falling (or 0.1 in of snow or any ice fell in the last 12 hours) at 34 °F or below, or an MDOT plow within 25 mi is plowing (not just salting). Otherwise the crashes are listed as **traffic** and add nothing. Disabled vehicles, debris and flooding are listed but never scored (flooding is scored through storm reports, §2.7).
- **Plows are evidence only.** Plows plowing make the roads count as wintry; they add no points themselves.
- **Getting MDOT's data.** Mi Drive's feeds can't be read from a browser (MDOT sends no CORS header). A GitHub Actions job (`.github/workflows/roads.yml`, `scripts/fetch-roads.mjs`) copies the incidents and plow positions to `roads.json` on the repository's `data` branch, which the app reads. From November to April it copies every 10 minutes: each run stays up for 5.5 hours and then starts the next one, with an hourly schedule as a backup if that chain breaks. The rest of the year it makes one copy per scheduled run, which GitHub starts hours apart. Until December 26, 2026 it relied on that schedule all year; from December 15 to 22 the runs came 3 to 16 hours apart, typically about 5, so crashes and plows were usually missing from the score. A copy older than 45 minutes isn't used; the roads row then rests on the road sensors alone, which the app reads directly.
- **Example (December 14, 2026, 3 PM).** Detroit: ice on I-75 at 12 Mile Rd (12 mi N, pavement 34 °F) gives 1 × (1 − 12.4 ÷ 40) = 0.69; two crashes within 25 mi on those wintry roads add 0.12; 15 × 0.81 = **12.1 points**. Akron at the same time: the nearest sensors (I-75 Zilwaukee Bridge 21 mi, I-675 24 mi) read moist at 35–37 °F and treated, so the roads add **0**, and the Roads panel says the roads are treated.
- **Only right now.** Road sensors and incidents aren't archived in a form the app can use, so forecasts, history and looked-up days don't have this row.

The **Roads nearby** card shows a one-line verdict (slick roads, wintry with crashes, crashes from ordinary traffic, treated, wet, or clear), the nearest road sensors with their surface, pavement temperature and age, MDOT incidents within 25 mi tagged as possibly weather-related, and how many plows are out.

#### 2.7.3 Measured snow totals correct the model (since v42)

Past hours take their snowfall from the weather model's record, and a model can miss how much a storm really dropped. NWS snow reports are measured totals from spotters and observers, so where any lie within 15 miles the model's hourly snowfall is scaled to match them.

```
each report:  factor = measured total ÷ model's snowfall, 24 h before it
each hour:    snowfall = model's snowfall × average factor
              (reports covering that hour, weighted 1 ÷ distance²)
```

- The corrected hourly snowfall feeds **New snow (last 12 h)** and, through it, the Winter Weather Advisory (3 in) and Winter Storm Warning (6 in) levels of §2.5.1. It works both ways: a storm that underperformed is scaled down.
- Two reports covering the same snow (an evening total and the next morning's 24-hour total) each scale the hours they cover and are averaged, so the snow is never counted twice.
- Where the model had no snow at all (under 0.1 in), there is nothing to scale, and the measured total is spread evenly over the 12 hours before its report.
- The hourly precipitation rate isn't changed: the reports give depth, not when it fell or its water content.
- **Example: December 14, 2026.** A Winter Weather Advisory was in effect and the model had 3.4 in, so the day peaked at 49.6 (Rough). Reports that evening: 5.8 in at Unionville (4.6 mi), 7.6 in at Fairgrove (6.8 mi), 5.6 in at Sebewaing (8.5 mi). Weighted by distance that is 6.2 in at the default location, a factor of 1.86. Six inches in under 12 hours is Winter Storm Warning level whether or not the warning was issued, so the day now peaks at **84 (Severe)** with a day average of 38 (a Severe day). The early hours of December 15 keep that level until the snow is more than 12 hours old.
- It applies to history, looked-up days and right now. Forecast hours have no reports to check against.

### 2.8 Why these weights (and the changes I made)

I started from your weights for every factor group, then trimmed them about 10% to make room for hail:

| Group | Your weight | First version | Now (with hail) |
|---|---:|---:|---:|
| Thermal stress | 22 | 22 | 20 |
| Precipitation | 20 | 20 | 18 |
| Wind | 15 | 15, split into **gusts 9 + sustained 6** | 13 (gusts 8 + sustained 5) |
| Visibility | 10 | 10 | 9 |
| Thunder | 10 | 10 | 9 |
| Hail | – | – | **10** |
| Ice / snow | 5 | 5, split into **ice 3 + snow 2** | 5 (ice 3 + snow 2) |
| Air quality | 5 | 5 | 4 |
| Humidity | 5 | 5 | 4 |
| UV | 3 | 3 | 3 |
| Sky cover | 3 | 3 | 3 |
| Pressure change | 2 | 2 | 2 |

Three changes:

1. **Wind split 9 / 6.** You asked for gusts to weigh more. Splitting into two factors, each with its own NWS benchmark, does that without breaking the meaning of 100.
2. **Ice / snow split 3 / 2.** Ice and snow have different benchmarks (0.25 in versus 6 in). Ice gets the larger share because a quarter inch of glaze is more dangerous than six inches of snow. Splitting keeps "100 = every factor at its benchmark": adding the two parts under one weight of 5 would have let this group reach 10 at its benchmarks.

3. **Hail added at 10.** Hail used to score 0: a storm with 2 in hail that damaged siding and cars read 75 only because of its Warning, while a heavy snowstorm with no alert read 72. The other weights were trimmed about 10% (mostly the large ones) so all 14 still add up to 100, which lowers snowstorms slightly and lets damaging hail score well above them.

I also tried moving weight from sky cover to visibility (12 / 1 instead of 10 / 3). It moved the blizzard example by about 0.1 points, so I kept your weights. The precipitation multipliers (§2.4) were the right lever for making single hazards count.

### 2.9 Physical limits (not caps)

A few inputs cannot physically go past a certain point, so their factor can only go so high:

- Visibility cannot drop below 0, so it tops out at 9.5 points.
- Sky cover cannot exceed 100 %, so it tops out at 3 points.
- Thunder chance cannot exceed 100 %, so it tops out at 12.75 points.

None of these is clamped in the code. The formula is still the straight line. The input simply runs out.

---

### 2.10 A day's score is its peak; the day average sits beside it

A day's score is its worst hour, so a day with three hours of dense fog at dawn and calm the rest of the time reads the same as a day that is rough from start to finish. The **day average** tells them apart. It changes no score:

```
day average = (sum of the day's hourly Impact Scores) ÷ (number of hours)
```

On a whole day that is the 24 hourly scores ÷ 24.

| Day | Peak | 24 hours add up to | Day average |
|---|---:|---:|---:|
| Dense fog (0.1 mi) from 6 to 9 AM, calm otherwise | 43.5 | 227.7 | **9.5** |
| 30 mph wind, 50 mph gusts all day | 44.2 | 1061.3 | **44.2** |

- **Where it shows:** under each day's tile in the 7-day outlook ("avg 9", with a dot in its day-band colour), in each day's panel with its arithmetic, as the bars of the history chart, in the history list, and in the CSV export (`day_average`, `day_average_band`). Since v43 a key to the day bands sits under the outlook and the history chart, and an average of 100 or more shows in its tile without the word "avg".
- **The history chart is drawn by the day average (since v42).** Each bar is the day's average, coloured on the day-average scale below; a line above it marks the day's peak hour. Before v42 it was the other way round: the bar ran from the low to the peak with a line at the average.
- **Today** counts the hours already past (scored the way history is, from the station and the model's record of the past), the current hour (the "now" score) and the forecast hours left.
- **Days with missing hours** (a past day with a gap in its record, or the last outlook day, which ends 168 hours from now) divide by the hours they have, and the panel says so. Days with a daylight-saving change have 23 or 25 hours.
- **Saved days** already keep their 24 hourly scores, so the average appears for every day saved on the phone without a rebuild.

#### 2.10.1 The day-average scale (since v42)

A day average is not an hourly score and isn't read on the hourly bands. Holding 20 for 24 hours is far rarer than touching 20 for one, yet on the hourly bands it would still be the top of Calm. So day averages have their own scale: **the same band names at half the hourly numbers.**

| Day band | Day average | (hourly band, for comparison) |
|---|---|---|
| Calm day | under 10 | under 20 |
| Noticeable day | 10–20 | 20–40 |
| Rough day | 20–35 | 40–70 |
| Severe day | 35–50 | 70–100 |
| Violent day | 50–75 | 100–150 |
| Destructive day | 75–100 | 150–200 |
| Extreme day | 100–150 | 200–300 |
| Catastrophic day | 150–250 | 300–500 |
| Apocalyptic day | 250 and up | 500 and up |

- **Why half.** Over the 92 days first checked at the default location, a day's average ran at about half its peak hour (median 0.50; a quarter of days under 0.3, a quarter over 0.6). A day whose worst hour sits on a band's edge therefore typically averages half that number, so halving puts the day band where the hourly band would be for an ordinary day of that kind, and a day that holds its level all day lands a band higher than its peak alone suggests.
- **What it gives.** Of those 92 days, on the hourly bands 90 averages were Calm and 2 Noticeable. On the day scale 67 are Calm days, 22 Noticeable days, 2 Rough days (October 23, average 20, and December 15, average 23) and 1 a Severe day (December 14, the snowstorm, average 38).
- The two examples above: the foggy morning (average 9.5) is a **Calm day** with a Rough peak; the windy day (average 44.2) is a **Severe day** though no hour passed Rough.
- It is a labelling scale only. It changes no hourly score, no peak and no average.

## 3. Anomaly Score

### 3.1 The formula

For each factor that has a 30-year record, the app works out how many standard deviations today is from normal (a **z-score**):

```
       value now − 30-year mean
z_i = ─────────────────────────
         30-year standard deviation
```

Then:

```
Anomaly = (100 / 3) × Σ  w_i · |z_i|          (the weights w_i add up to 1)
```

**Rain and snow totals are scored by rarity instead.** Most hours have no rain or snow at all (62% of December middays at the default location), so the record is lopsided and its standard deviation is tiny: an ordinary wet day came out as a 5–6σ event. For these two factors, z is the point on a bell curve with the same share below it as the share of the 30-year record that was drier:

```
z = the bell-curve point with p below it      p = share of the record below today's total
```

| 12-h rain, December midday | Wetter than | z by mean and σ (before) | z by rarity |
|---:|---:|---:|---:|
| 0.1 in | 90% of the record | 0.6 | 1.3 |
| 0.3 in | 96% | 2.6 | 1.8 |
| 0.6 in | 99.3% | 5.6 | 2.4 |

- Dry when dry is usual (half the record or more) is exactly normal, z = 0; dry when it's usually wet counts as below normal.
- Past the wettest on record, z keeps climbing in a straight line, with the slope of the top 1% of the record, so there is still no cap.
- The normals keep, for these two factors, the share of the record that was dry, its 25th to 99.5th percentiles and the most on record, and draw the curve through them (accurate to about 0.05σ against all 1,350 readings).

If every factor is 3 standard deviations from normal, in either direction, Anomaly = (100/3) × 3 = **100**. Six standard deviations is 200, and so on, with no cap. Unusually calm, cold or dry counts just as much as unusually stormy, warm or wet; the breakdown shows the direction.

### 3.2 What "normal" means here

- **Place**: your location. The nearest 0.1–0.25° grid cell of the ERA5 reanalysis, served by the Open-Meteo archive.
- **Years**: the last 30 complete years (today, that is 1996–2025).
- **Date**: today ± 7 days in each of those years.
- **Hour**: the current local hour ± 1 hour. 3 pm is compared with 2–4 pm, not with the daily average, so afternoons do not always look "warm" and nights "cold".
- That gives about **30 × 15 × 3 ≈ 1,350 hourly samples** per factor. Their mean and standard deviation define normal; for rain and snow totals, so do their percentiles (§3.1).

### 3.3 Factors and weights

| Factor | Compared as | Weight | σ floor |
|---|---|---:|---:|
| Feels-like temperature | °F (same NWS wind chill/heat index formulas applied to the archive) | 0.35 | 1 °F |
| Dew point | °F | 0.10 | 1 °F |
| Sustained wind | mph | 0.10 | 1 mph |
| Wind gusts | mph | 0.10 | 1 mph |
| Precipitation | inches of water in the 12 h around now | 0.15 | 0.02 in |
| Snowfall | inches of snow in the 12 h around now | 0.10 | 0.2 in |
| Cloud cover | % | 0.05 | 5 % |
| Pressure change | mb over 3 h (signed: falling and rising are compared separately with the record) | 0.05 | 0.3 mb |
| | **Total** | **1.00** | |

- **Feels-like gets the most weight.** Temperature is what people notice first as "not normal for December".
- **Precipitation and snow use 12-hour totals, not the hourly rate.** In any given hour it is usually not precipitating, so hourly precipitation has a tiny standard deviation, and even ordinary rain would score as a "20σ event". A 12-hour total measures how unusual this storm is, which is what you want to know.
- **The σ floor** stops division by almost zero where the record has almost no spread. For rain and snow it only sets the slope past the most on record when the record has no spread at all (July snowfall: always zero). It only replaces a tiny standard deviation with a small fixed one. The score is still a straight line in the current value, with no cap.

### 3.4 Factors with no 30-year record

| Factor | Why it is not in the Anomaly Score |
|---|---|
| Visibility | The free reanalysis archive has no visibility |
| Thunder | No free 30-year lightning or thunder-probability record |
| Ice accretion | The archive does not separate freezing rain from rain |
| Air quality | Air-quality records begin in the 2010s, not 30 years ago |
| UV index | No free 30-year UV record |

These still count fully in the Impact Score.

### 3.5 When some data is missing

If a current value or its climatology cannot be loaded, that factor is left out. The remaining weights are rescaled to add up to 1, so the score still means "average distance from normal". The app lists what was left out.

---

## 4. Worked examples

Each example lists only the factors that scored. Every other factor was below its onset and scored 0.

#### A. Mild, sunny spring afternoon: 68 °F, dew point 46 °F, light breeze, UV 5, AQI 32

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 68 °F (3° above 65 °F) | onset 75 °F → severe 105 °F | 0.000 | 20 | **0.0** |
| Sustained wind | 6 mph | 5 → 40 | (6−5)/(40−5) = 0.029 | 5 | **0.1** |
| UV index | 5.0 | onset 2 → severe 8 | (5−2)/(8−2) = 0.500 | 3 | **1.5** |
| **Impact Score** | | | | | **1.6 — Calm** |

#### B. 10 °F blizzard: wind 30 mph, gusts 40 mph, ~1.2 in/hr of snow, visibility 0.1 mi

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | −12 °F wind chill (77° below 65 °F) | 55 °F → −25 °F | (77−10)/(90−10) = 0.841 | 20 | **16.8** |
| Precipitation | 0.08 in/hr snow × 6 = 0.48 | 0 → 0.30 | 0.48/0.30 = 1.600 | 18 | **28.8** |
| Wind gusts | 40 mph | 10 → 58 | (40−10)/(58−10) = 0.625 | 8 | **5.0** |
| Sustained wind | 30 mph | 5 → 40 | (30−5)/(40−5) = 0.714 | 5 | **3.6** |
| Visibility | 0.10 mi | 5 → ¼ | (5−0.1)/(5−0.25) = 1.032 | 9 | **9.3** |
| New snow (last 12 h) | 10 in | 0 → 6 | 1.667 | 2 | **3.3** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −4.0 mb | 1 → 6 | 0.600 | 2 | **1.2** |
| *14 factors* | | | | | *71.0* |
| **Blowing snow bonus** | gusts 0.625 × snow (larger of 1.600 and 1.667) | 10 × gusts × snow | 0.625 × 1.667 = 1.042 | 10 | **+10.4** |
| **Impact Score** | | | | | **95.4 — Severe**. The weather alone is 81.4; 10 in of snow in the last 12 h is Winter Storm Warning level: 75 + 81.4 ÷ 4 = 95.4. An issued Blizzard Warning gives the same |

#### C. Light freezing rain, otherwise calm: 31 °F, wind 3 mph, 0.04 in/hr freezing rain

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 31 °F (34° below 65 °F) | 55 °F → −25 °F | 0.300 | 20 | **6.0** |
| Precipitation | 0.04 in/hr: 0.012 as freezing rain × 25 + 0.028 more × 6 = 0.47 | 0 → 0.30 | 1.560 | 18 | **28.1** |
| Visibility | 3.0 mi | 5 → ¼ | 0.421 | 9 | **3.8** |
| Ice accretion (last 12 h) | 0.25 in | 0 → 0.25 | 1.000 | 3 | **3.0** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| **Impact Score** | | | | | **86.0 — Severe**. The weather alone is 43.9; ¼ in of ice is Ice Storm Warning level: 75 + 43.9 ÷ 4 = 86.0 |

The same 0.04 in/hr falling as plain rain at 34 °F scores 14.4 (Calm).

#### D. Above 100: the Great Lakes blizzard of January 26, 1978 (approximate peak)

5 °F, wind 50 mph, gusts 70 mph, ~2 in/hr of snow, zero visibility, 16 in in 12 h, pressure falling 7 mb in 3 h.

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | −24 °F wind chill (89° below 65 °F) | 55 °F → −25 °F | 0.988 | 20 | **19.8** |
| Precipitation | 0.15 in/hr snow × 6 = 0.90 | 0 → 0.30 | **3.000** | 18 | **54.0** |
| Wind gusts | 70 mph, past 58: 70² = 4900 | 15² → 58² | **1.489** | 8 | **11.9** |
| Sustained wind | 50 mph, past 40: 50² = 2500 | 10² → 40² | **1.600** | 5 | **8.0** |
| Visibility | 0 mi | 5 → ¼ | 1.053 | 9 | **9.5** |
| Thunder chance | 20 % (thundersnow) | 15 → 75 | 0.083 | 9 | **0.8** |
| New snow (last 12 h) | 16 in | 0 → 6 | **2.667** | 2 | **5.3** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −7.0 mb | 1 → 6 | **1.200** | 2 | **2.4** |
| *14 factors* | | | | | *114.6* |
| **Blowing snow bonus** | gusts 1.489 × snow (larger of 3.000 and 2.667) | 10 × gusts × snow | **4.468** | 10 | **+44.7** |
| **Storm winds bonus** | gusts 1.489 × thunder 0.083 | 6 × gusts × thunder | 0.124 | 6 | **+0.7** |
| **Impact Score** | | | | | **160.0 — Destructive** |

The 14 factors alone reach 115, because five of them are past their severe reference (s > 1) and an uncapped scale keeps counting them. Hurricane-force gusts on top of about 2 in/hr of snow plus 16 in of new snow make a near-total whiteout. The blowing-snow bonus multiplies those, adding 45 points. A Category 4 hurricane eyewall in the test suite scores about **306**, including 29 points of storm-wind and flash-flood bonuses.

#### E. Anomaly: a warm, windy, wet December afternoon in mid-Michigan

The normals below are the app's real 1996–2025 values for the fallback location (43.63 N, 83.56 W), December 10 ± 7 days, 11 am – 1 pm: 1,350 hourly samples each.

| Factor | Now | Normal (mean ± sd) | z | Weight | Points = 33.3 × w × \|z\| |
|---|---:|---:|---:|---:|---:|
| Feels-like temperature | 58.0 °F | 24.3 ± 11.6 | +2.90 | 0.35 | **33.8** |
| Dew point | 52.0 °F | 24.0 ± 10.6 | +2.63 | 0.10 | **8.8** |
| Sustained wind | 24.0 mph | 11.1 ± 4.9 | +2.61 | 0.10 | **8.7** |
| Wind gusts | 45.0 mph | 20.7 ± 8.0 | +3.04 | 0.10 | **10.1** |
| Precipitation (12 h) | 0.60 in | 0.04 ± 0.10; dry 62%, 99% ≤ 0.52 in | +2.44 by rarity (wetter than 99.3%) | 0.15 | **12.2** |
| Snowfall (12 h) | 0.00 in | 0.13 ± 0.42; none 70% of the time | 0.00 (no snow is usual) | 0.10 | **0.0** |
| Cloud cover | 100 % | 79 ± 32 | +0.66 | 0.05 | **1.1** |
| Pressure change (3 h) | −5.5 mb | −0.4 ± 2.0 | −2.62 | 0.05 | **4.4** |
| **Anomaly Score** | | | | | **79.0 — Very unusual** (95.8 before rain and snow were scored by rarity) |

With 0.1 in/hr of rain and 4 mi visibility, that same afternoon has an Impact Score of only **27.1 (Noticeable)**, or 40 + 27.1 ÷ 4 = 46.8 if NWS issues a Wind Advisory for those gusts. Its 5.8-point wind-driven-rain bonus counts at a fifth (58 °F is a fifth of the way from 60 °F to 50 °F). It is very unusual, but not dangerous. That gap is why the app shows both numbers.

#### F. Heavy snow with no alert: 22 °F, gusts 36 mph, about 1 in/hr of snow, visibility 0.4 mi

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 7 °F wind chill (58° below 65 °F) | 55 °F → −25 °F | 0.602 | 20 | **12.0** |
| Precipitation | 0.09 in/hr snow × 6 = 0.54 | 0 → 0.30 | 1.800 | 18 | **32.4** |
| Wind gusts | 36 mph | 10 → 58 | 0.542 | 8 | **4.3** |
| Sustained wind | 20 mph | 5 → 40 | 0.429 | 5 | **2.1** |
| Visibility | 0.4 mi | 5 → ¼ | 0.968 | 9 | **8.7** |
| New snow (last 12 h) | 9 in | 0 → 6 | 1.500 | 2 | **3.0** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −3.0 mb | 1 → 6 | 0.400 | 2 | **0.8** |
| *14 factors* | | | | | *66.4* |
| **Blowing snow bonus** | gusts 0.542 × snow (larger of 1.800 and 1.500) | 10 × gusts × snow | 0.975 | 10 | **+9.8** |
| **Impact Score** | | | | | **94.0 — Severe**. The weather alone is 76.2; 9 in of snow in the last 12 h is Winter Storm Warning level: 75 + 76.2 ÷ 4 = 94.0, the same as with the warning issued |

Before hail was added (weights 22/20/9/6/10…), this storm scored 88.1, with a blowing-snow bonus that counted its snow twice.

#### G. Severe thunderstorm with 2 in (hen egg) hail: 78 °F, gusts 60 mph, heavy rain

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 78 °F (13° above 65 °F) | 75 °F → 105 °F | 0.100 | 20 | **2.0** |
| Precipitation | 0.40 in/hr rain | 0 → 0.30 | 1.333 | 18 | **24.0** |
| Wind gusts | 60 mph, past 58: 60² = 3600 | 15² → 58² | 1.075 | 8 | **8.6** |
| Sustained wind | 20 mph | 5 → 40 | 0.429 | 5 | **2.1** |
| Visibility | 1.5 mi | 5 → ¼ | 0.737 | 9 | **6.6** |
| Thunder | reported (100 %) | 15 → 75 | 1.417 | 9 | **12.8** |
| Hail | 2 in: 2² = 4 | 0.25 → 1 | (4−0.25)/(1−0.25) = **5.000** | 10 | **50.0** |
| Humidity | 66 °F dew point | 60 → 75 | 0.400 | 4 | **1.6** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | +2.0 mb | 1 → 6 | 0.200 | 2 | **0.4** |
| *14 factors* | | | | | *111.1* |
| **Storm winds bonus** | gusts 1.075 × thunder 1.417 | 6 × gusts × thunder | 1.523 | 6 | **+9.1** |
| **Flash flooding bonus** | rain 1.333 × thunder 1.417 | 4 × rain × thunder | 1.889 | 4 | **+7.6** |
| **Impact Score** | | | | | **127.8 — Violent**. A Severe Thunderstorm Warning gives 75 + 127.8 ÷ 4 = 107.0, lower than the weather, so it stays 127.8 |

Before hail was added, this storm scored 83.2 (66.7 from its factors plus the same bonuses), below the snowstorm in example F (88.1).

---

## 5. Where the numbers come from

All sources are free and need no API keys.

| Need | Source | Notes |
|---|---|---|
| Your location | Phone GPS (browser Geolocation API) | Falls back to 43.6282, −83.5572 if location is denied or unavailable |
| Grid lookup, nearest stations | NWS `api.weather.gov/points/{lat},{lon}` | |
| Hourly forecast fields | NWS `/gridpoints/{office}/{x},{y}` | apparent temperature, wind, gusts, QPF, snowfall, ice, sky cover, dew point, thunder chance, weather type |
| What is happening now | NWS latest observations from the nearest reporting station (up to 3 tried) | Used only if under 90 minutes old |
| Alerts | NWS `/alerts/active?point=` | Also supplies the expected hail size and the tornado tags (confirmed, damage threat) |
| US AQI, measured | EPA AirNow monitors: the hourly monitor layer (last ~26 h) and the daily data files (from late 2018) | Nearest monitor of each pollutant within 50 mi; see §5.1 |
| UV index; AQI forecast and gaps | Open-Meteo Air Quality API | Model (CAMS); badly undersells wildfire smoke |
| Visibility forecast, pressure trend for the outlook, backup for everything | Open-Meteo Forecast API | Added because the NWS grid for this area has no visibility or pressure fields |
| 30-year normals | Open-Meteo Archive API (ERA5) | Cached on the phone; downloaded about once a month per place |
| Past station measurements, past NWS alerts | Iowa Environmental Mesonet (IEM), Iowa State University | Used for history and looked-up days |
| Road surface and pavement temperature | State DOT road weather stations (RWIS) through the Iowa Environmental Mesonet | Right now only; within 40 mi; see §2.7.2 |
| Crashes, other incidents, snowplows (Michigan) | MDOT Mi Drive, copied by a GitHub Actions job to the repository's `data` branch (every 10 minutes from November to April, every few hours otherwise) | Right now only; within 25 mi; crashes count only on wintry roads |
| What happened at your place | You, entered in the app (§2.7.1) | Past days only; kept on the phone; wins over every other source for its hour |

**Which source wins, for right now:**

1. A fresh station report (temperature, dew point, wind, gusts, visibility, pressure trend, precipitation type and intensity).
2. Otherwise the NWS forecast grid for this hour.
3. Otherwise the Open-Meteo model.

The station is believed when it says things are calmer than forecast, too:

- **Nothing falling.** A fresh report with no precipitation, no rate and nothing in the last hour sets precipitation to 0, even if the forecast has rain or snow this hour. Before v28 a dry station under a forecast of heavy snow starting this hour scored 90.5 (Severe); now 14.2 (Calm).
- **No gusts.** Airports report a gust only when there is one. A fresh report of the wind with no gust means the gusts are the steady wind, not the forecast's gusts. Before v28 a 10 mph breeze under a forecast of 50 mph gusts scored 45 (Wind Advisory level); now 12.1.

Feels-like is computed from the station's own temperature, humidity and wind with the NWS formulas.

#### 5.1 Air quality is measured, not modelled, wherever a monitor reported

Until v30 the AQI came only from Open-Meteo's air-quality model (CAMS), and the model badly undersells wildfire smoke. During the July 2026 smoke at the default location it was too low and a day late:

| Day (2026) | Measured, Bay City monitor (daily AQI) | Model's highest AQI that day |
|---|---:|---:|
| July 15 | 176 (Unhealthy) | 64 |
| July 16 | **394 (Hazardous)** | 145 |
| July 17 | 278 (Very Unhealthy) | 183 |
| July 18 | 96 (Moderate) | 178 |

So the AQI now comes from the EPA's AirNow monitors, all free and keyless:

- **Now, and the last ~26 hours, hour by hour:** AirNow's public monitor layer, which holds each monitor's hourly reading (the NowCast AQI AirNow shows as "current"). "Now" uses the latest hour, if it ended within the last 3 hours.
- **Past days (history and looked-up days):** AirNow's daily data file, which gives each monitor's official daily AQI (24-hour PM2.5 and PM10, 8-hour ozone), from late 2018 on. The file is about 650 KB, but it is sorted by site id, and US site ids start with the state's code, so the app reads only the nearby states' lines, with HTTP range requests: about 45 KB a day. Filling 92 days of history once costs about 3 MB; each day is then kept on the phone.
- **Which monitor:** the nearest one of each pollutant (PM2.5, ozone, PM10) within 50 miles, and the largest of those AQIs, as the EPA defines the AQI. The states searched are the location's own and those of the monitors near it now.
- **Forecast hours** use the model, but the first 12 start from what is measured now: AQI = model + w × (measured − model), w = 1 − hours ahead ÷ 12, only when the measurement is higher. Smoke that is here doesn't vanish at the next hour because the model missed it, while smoke the model expects to arrive is kept.
- **Where no monitor reported** (more than 50 miles away, a gap, or before late 2018), the model is used, and the day's panel says so.

**The 7-day outlook** scores every hour for the next 168 hours from the forecasts alone, with the same formula. How far each forecast reaches decides where its numbers come from:

| Factor | Source | How far ahead |
|---|---|---|
| Feels-like, wind, gusts, dew point, sky cover, thunder chance, precipitation type | NWS forecast grid | The whole week |
| Precipitation rate, new snow, ice | NWS grid for about the first 3 days, then the Open-Meteo model. Model ice is the precipitation it forecasts as freezing rain or drizzle. | The whole week |
| Pressure change | Open-Meteo model | The whole week |
| Visibility | Open-Meteo model for the **first 2 days**; after that, estimated from the precipitation rate while rain or snow is falling | 2 days, then only when something is falling |
| Air quality, UV | Open-Meteo Air Quality | About 4 days |

- **Model visibility stops after 2 days on purpose.** Further out, the model showed near-zero visibility in light snow (0.02 mi at 0.016 in/hr) and produced fog with no precipitation behind it. That would have added up to 10 points to those hours.
- **Instead, visibility is estimated from what is falling** (since v28). Without it, a snowstorm 4 days out lost its whiteout points and jumped when day 2 arrived. The estimate follows the NWS intensity definitions:

  | Falling | Rate (water) | Visibility |
  |---|---|---:|
  | Snow or sleet (or unknown type at 34 °F or colder), heavy | 0.10 in/hr or more | ¼ mi |
  | moderate | 0.05 in/hr or more | ½ mi |
  | light | 0.02 in/hr or more | 1 mi |
  | very light | less | 2½ mi |
  | Rain, heavy | 0.30 in/hr or more | 1½ mi |
  | moderate | 0.10 in/hr or more | 3 mi |
  | light | less | 6 mi (no points) |

  Heavy snow 4 days out (0.12 in/hr, 25 mph gusts) now scores 69.6 instead of 60.6; heavy rain (0.35 in/hr) 31.6 instead of 25.0. Dry hours stay unforecast, so fog past day 2 still isn't counted. Past days whose record has no visibility (the ERA5 archive) use the same estimate unless a station measured it.
- **Past each limit the factor counts as 0.** Under the chart, the app says which factors stop and when.

**How sure is the forecast? (the ± ranges)**

A forecast can be confident or shaky, so the app also runs the same Impact formula on **five weather models' ensembles**. Each ensemble is many versions of one model's forecast, started from slightly different conditions:

| Model | From | Runs | Grid (North America) | Weight | Share |
|---|---|---:|---:|---:|---:|
| ICON | Germany (DWD) | 40 | ~13 km | 1.92 | 31% |
| UKMO | UK (Met Office) | 18 | 20 km | 1.25 | 20% |
| GFS | US (NOAA) | 31 | 25 km | 1 | 16% |
| ECMWF | Europe | 51 | 25 km | 1 | 16% |
| GEM | Canada | 21 | 25 km | 1 | 16% |
| **Total** | | **161** | | **6.17** | **100%** |

Grid spacings are those of the data Open-Meteo serves for North America, from its ensemble documentation. ECMWF runs its model at 9 km, but outside Europe the free service delivers it on a 0.25° (~25 km) grid, so that is what the app gets.

Where the runs agree, the forecast is solid; where they scatter, it isn't. All five come from Open-Meteo's free ensemble service.

- **Finer-grid models count more:** a model's weight is 25 km ÷ its grid spacing, so a grid twice as fine counts twice as much. Finer grids resolve thunderstorms, lake-effect bands, terrain and the edges of snow and rain more sharply, which is what the score is most sensitive to.
- **A model's runs share its weight**, however many runs it has: each run counts (model weight) ÷ (that model's run count). Otherwise ECMWF's 51 runs would outvote UKMO's 18.
- **Only models whose forecast reaches the whole day count for that day.** A model that runs out partway through a day is left out of it, because its "worst hour" would come from only part of the day and read too low. The hour-by-hour band uses every model with a run that hour. ICON reaches about 7½ days and UKMO 8, so this mostly affects the last day, when ICON's latest run is older. The day panel lists how much each model counts that day and names any left out.
- **Past the end of the finer-grid forecasts, the old way:** when no model finer than 25 km reaches a day (or an hour), the models that do (GFS, ECMWF, GEM) count equally, as they did before version 21. While at least one finer model is there, models count by grid detail, so with ICON gone UKMO (20 km) still counts 1.25 to the others' 1.
- **Not yet used:** NOAA's 3 km RRFS ensemble for the lower 48 states (5 runs, 2½ days) is listed by Open-Meteo but returns no data yet. At 3 km it would count 8.3 when added, for its first 2½ days; past that, the rule above hands the range back to the global models.
- **What each run supplies:** temperature, humidity, wind, gusts, precipitation, snowfall, cloud cover and pressure. Thunder, visibility, ice, air quality, UV and alerts don't vary between runs, so they stay as in the main forecast. Runs don't say what type of precipitation falls, so each one goes by its own temperature, except freezing rain or sleet in the main forecast, which is kept.
- **Gusts for ICON and GEM**, which don't provide them: each run's gusts are its own wind times the main forecast's gust factor for that hour (gust ÷ wind, kept between 1 and 2.5).
- **The likely range:** take the runs' weighted 10th, 50th and 90th percentile scores and lay that spread around the app's own score:

  ```
  likely low  = score − (p50 − p10)        (never below 0)
  likely high = score + (p90 − p50)        (no cap)
  ±           = half of (likely high − likely low)
  ```

  The range always contains the number shown. It stays lopsided when the forecast is, e.g. "probably 45, but a lot more snow is possible".
- **A day's ± (on its tile and in its panel)** uses each run's own worst hour that day. It therefore includes uncertainty about *when* the worst hour comes, and can be wider than the range for any one hour.
- **The day panel** names the factor the runs disagree about most at the day's peak (using the same weights), and shows **what each model says**: the median of that model's own runs' worst hour that day, e.g. "GEM 35 · UKMO 34 · ICON 19 · GFS 18 · ECMWF 16". When the models split like that, the day is genuinely uncertain.
- **The main number doesn't come from the ensembles.** It comes from the NWS forecast, which is itself built by blending many models (the National Blend of Models), with Open-Meteo's best-match model filling gaps. The ensembles only measure how sure that number is.
- **Download:** the ensembles are about 1.3 MB, so they're downloaded at most every 6 hours and kept in the browser's larger storage (IndexedDB). "Now" has no range, because it is observed.

**History: every day's peak and low**

The app rebuilds past days hour by hour and scores every hour with the same formula, so a day is recorded even if you never opened the app that day. Each day keeps its peak with the full factor breakdown, its low, its day average (§2.10), and its hours per band.

- **Sources, in order of trust:**
  1. **What the nearest weather station measured**, for every hour it has: temperature, humidity, wind, gusts, visibility, rain-gauge amount, reported precipitation type and intensity, thunder, pressure and clouds. These come from the Iowa Environmental Mesonet (IEM) archive of airport reports.
  2. **What the nearest air-quality monitors measured** (EPA AirNow, §5.1): the hourly reading where AirNow still has it, otherwise the day's official daily AQI.
  3. **The weather model's record of the past** for anything the station doesn't report (Open-Meteo's past days), plus past UV, and air quality where no monitor reported.
- **Measurements win over models** because models smooth small storms away. On June 10, 2026 the model showed a calm, clear evening, while the Caro station measured heavy rain, a 32 mph gust and 2.5 mi visibility.
- **NWS storm reports count too** (§2.7): tornadoes, hail, wind damage and measured gusts, and flooding within 15 miles (rain, snow and ice totals are listed but don't add points). A day when a tornado touched down nearby scores far higher than one with just a warning.
- **Past NWS alerts set the same minimums as live ones**, from IEM's archive of NWS watches, warnings and advisories, which starts in the mid-2000s. Their hail sizes and tornado tags come from IEM's archive of storm-based warnings. Since October 2007, tornado, severe thunderstorm, flash flood and other storm-based warnings cover a drawn polygon rather than whole counties, and only count when that polygon covered the location; IEM's by-point list matches them by county, which at Sebewaing, MI counted 8 of 9 Tornado Warnings since 2008 that never covered the town. The day panel lists the alerts that covered the day. For example, June 10, 2026 at the default location had a Tornado Warning from 8:36 to 9:15 PM expecting hail up to 1.25 in. No hail was reported, so the hail counts as 0 (§2.4.1) and its peak is 100 + 35.7 ÷ 4 = **108.9 (Violent)**: measured heavy rain, gusts and low visibility under the warning's minimum.
- **Limits:** some small automated stations (AWOS, like Caro) can't detect thunder, and a station can miss a storm a few miles away. That's another reason the alert minimums matter.
- **Filling in:** the first time, or after a gap when the app wasn't opened, a refresh fetches the last 92 days, the most the free service offers. Otherwise it fetches 3, which also keeps refreshes light. A gap longer than 92 days can't be filled.
- **Kept indefinitely on the phone:**
  - The newest 60 days keep every detail.
  - Older days keep a compact record of about 0.4 KB: peak and low with their times, hours per band, the top 3 factors at the peak, and the 24 hourly scores. Ten years of days is about 1.5 MB.
- **Looking up any day:** the date picker on the history card covers any date from January 1, 1940 to a week from today.
  - **Today and the next 7 days** open that day's forecast panel.
  - **Days saved on the phone** show their saved record.
  - **Any other past date** is rebuilt hour by hour the same way history is: the nearest station's measurements where it has them, plus past NWS alerts as minimums. The rest comes from the **ERA5 weather archive** (Open-Meteo's historical weather, a model of the past, about 5 days behind today). The archive has no visibility, and air quality and UV exist only from about 2022; anything missing counts as 0 and is marked.
  - Examples at the default location: **June 10, 2026** (tornado warning) scores **108.9 (Violent)**. The Great Blizzard of **January 26, 1978** scores **134.1 (Violent)** from the archive alone, because the station's records don't go back that far.
  - Looked-up days are cached on the phone, but they aren't added to the daily history.
- **Protecting the data:** the app asks the browser to treat its data as persistent, so it isn't cleared when the phone runs low on space. **Export all days (CSV)** saves a spreadsheet copy you can keep anywhere. Deleting the app or clearing its data erases the saved history, so export first if you want a backup.

**Precipitation rate:**

- The NWS grid gives an expected amount over a block of a few hours. The app turns it into an hourly rate.
- If the station reports precipitation falling now, the app uses the larger of that rate and the rate implied by the reported intensity:

| Reported intensity | Rain | Drizzle | Snow or sleet (water equivalent) |
|---|---|---|---|
| Light | 0.03 in/hr | 0.005 in/hr | 0.02 in/hr |
| Moderate | 0.20 in/hr | 0.01 in/hr | 0.05 in/hr |
| Heavy | 0.40 in/hr | 0.02 in/hr | 0.10 in/hr |

- **More than one kind in an hour** (e.g. light snow and rain): the single most dangerous one counts, judged by rate × its type multiplier. One kind's rate is never combined with another kind's multiplier.
- **"Unknown precipitation"** (UP, reported by automated stations that can't tell the type) counts as light, 0.02 in/hr. It's ignored when another kind is also reported, and on its own its type is guessed from the temperature.

**If a source fails**, the app still scores everything that loaded. Each factor with no data is marked *missing* and contributes 0 Impact points. Its row says which source failed and why.

---

## 6. Honest limitations

- **Two different datasets.** "Normal" comes from the ERA5 reanalysis, a smoothed 9–31 km model of the past, while "now" comes from a station or the NWS forecast. Reanalysis gusts in particular run higher than station gusts on calm days. This can add a few Anomaly points, read as "calmer than normal", on quiet days.
- **Precipitation rate** comes from NWS forecast blocks unless a station is reporting precipitation, so a passing shower can be smoothed out.
- **Anomaly is for this hour only.** The 7-day chart shows the Impact Score.
- **The ± ranges only reflect what the ensembles vary.** Temperature, wind, gusts, precipitation, snow, cloud and pressure vary between the 161 runs; uncertainty in thunder, visibility, ice and air quality is not counted. Ensembles can also be over- or under-confident. Using five models reduces, but doesn't remove, that risk.
- **History is model-based.** It is the weather model's record of the past, not station measurements, so a brief local downpour or fog bank may be missed or smoothed out.
- **Combination weights are judgment calls too.** Because a bonus multiplies two scales, it grows fast when both hazards are far past severe; the 1978 blizzard gains 45 points. If that feels too strong, lower its c in `COMBINATIONS`.
- **Speed² is the wind's force, not all of its damage.** Past what buildings are designed for, damage climbs faster still, so the very strongest winds may still score low next to their destruction. Speed² was chosen because it is the physical push and matches how hail is scored. Below the warning level wind counts by its plain speed, so the scale steepens at 58 mph gusts and 40 mph sustained.
- **Wind-driven rain is a judgment call.** No NWS criterion covers it; its numbers (§2.6.1) were set against one raw evening, and the rain rate it sees is often a station's coarse "light rain" (0.03 in/hr) or a model's hourly average. A brief shower at the station can earn the bonus for the whole hour.
- **Live, hail size is the warning's worst case.** A Severe Thunderstorm or Tornado Warning states the largest hail expected anywhere in its area, so while it is in effect the Hail factor scores that size for everyone inside it. Station reports are exact but rare: most hail falls between stations.
- **Looking back, hail needs a report.** Past hours count a warning's hail only when the station or a hail report within 5 miles confirms it. Hail that fell where nobody reported it, common in the countryside, counts as 0, and hail reported 6 miles away doesn't confirm hail at your location. You can fill that gap for your own place (§2.7.1).
- **What you enter is taken as given.** An entry replaces the measured and reported values for its hour without a check against them, beyond the ranges in §2.7.1. A guessed gust or a hailstone measured across its longest side will score as entered. Entries stay on the one phone they were made on.
- **A station without a weather sensor looks dry.** "Now" trusts a fresh report that nothing is falling. Almost every airport station has a precipitation sensor, but if the nearest one doesn't, rain overhead would be missed until the report is over 90 minutes old.
- **Smoke forecasts still run low.** "Now" and past days use measured air quality, but the forecast's AQI is the model's, which badly undersells wildfire smoke. The first 12 forecast hours start from the measured value, then the model takes over, so a plume the model misses can still look like it clears too soon.
- **A past day's AQI is the whole day's.** Beyond AirNow's last ~26 hours, each hour of a day gets that day's official AQI (24-hour PM2.5 and PM10, 8-hour ozone). Smoke that arrived in the afternoon therefore counts from midnight, which raises the day average more than the peak.
- **The nearest monitor stands for your air.** Monitors can be 10–50 miles away; smoke and ozone are usually regional, but a local source (a nearby fire, a highway) can make them differ. Beyond 50 miles, or before late 2018, the model is used.
- **Estimated visibility is coarse.** Past day 2 and in archives, visibility comes from seven steps of the precipitation rate, so a squall with brief whiteouts and steady snow look the same.
- **Road sensors are few and far between.** Rural roads often have no sensor within 20 miles, and a sensor sees one spot on one highway. A sensor can read "Ice" on a bridge deck while the roads around it are only wet, or miss black ice on a county road. Closeness lowers a distant sensor's weight but can't fix that.
- **Crashes can't be told apart one by one.** MDOT's feed says "Crash", not why. The app counts crashes only on wintry roads, which keeps dry-weather traffic out, but a crash on a wintry day may still have nothing to do with the weather. Crashes are listed only in Michigan, and only on the roads MDOT reports (mostly freeways and state routes); city and county roads are missing.
- **The road copy can stop.** GitHub pauses scheduled jobs after 60 days with no commits to the repository, and it starts them hours late, so if the winter chain of runs breaks (§2.7.2) the data can be missing for hours. A copy older than 45 minutes is ignored and the Data card shows the road source as failed; re-enable the job from the repository's Actions tab.
- **Snow reports are few and uneven.** The correction uses whatever totals were reported within 15 miles, which may be one measurement several miles away, taken at a different time than the snow ended, on a different surface. A reported total is assumed to cover the 24 hours before it. Where nobody reported, the model's snowfall stands.
- **The day-average scale is a rule of thumb.** "Half the hourly numbers" comes from one place's 92 days; somewhere with steadier or spikier weather the typical ratio will differ.
- **Your choices.** The onsets, references and multipliers are judgment calls anchored to NWS and EPA criteria. Change them in `js/scoring.js`, update this file, and run `npm test`.
