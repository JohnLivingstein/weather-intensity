# Weather Intensity: how the numbers are made

The app shows two numbers:

| Score | Question it answers | 0 means | 100 means |
|---|---|---|---|
| **Impact Score** | How rough is it to be outside right now? | Nothing about the weather is bothering anyone | Every weather factor is sitting at its "clearly severe" benchmark at the same time |
| **Anomaly Score** | How unusual is this for here, at this time of year? | Exactly normal for this place, date and hour | On average, conditions are 3 standard deviations from normal |

Both scores are linear and have no upper limit. Each one starts at 0 and rises in a straight line as conditions get worse. Nothing flattens out near the top: there are no caps, clamps, logistic curves or tanh. A storm twice as far past the benchmark scores twice as many points.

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
| 100 – 150 | Extreme | Extreme |
| 150 – 200 | Violent | Exceptional |
| 200 – 300 | Destructive | Historic |
| 300 – 500 | Catastrophic | Unprecedented |
| 500 and up | Apocalyptic | Beyond records |

The Anomaly labels use different words because "Rough" and "Calm" describe weather, not how far it is from normal. The numeric breakpoints are identical.

The bands are only names for stretches of the scale. They do not change the score, which keeps climbing in a straight line through every band.

The tiers above 100 get wider as they go up (50, 50, 100, then 200 points), so each new name marks a clearly bigger event:

| Band | Example | Anomaly equivalent |
|---|---|---|
| Extreme | The 1978 Great Lakes blizzard, about 112; a thunderstorm with 2 in hail, about 110 | Conditions averaging 3σ from normal |
| Violent | A thunderstorm with 2.75 in (baseball) hail, about 158 | 4.5σ |
| Destructive | A Category 4 hurricane eyewall, about 227; 4 in (softball) hail, about 270 | 6σ |
| Catastrophic | | 9σ |
| Apocalyptic | A hurricane eyewall with 14 in/hr of rain, near the world record for hourly rainfall, about 917 | 15σ |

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

### 2.2 Adding the factors up

```
Impact = Σ  w_i · s_i          (the weights w_i add up to 100)
```

Each factor therefore contributes `w_i × s_i` **points**. Those points are what you see when you tap the score for the breakdown, and **Show the math** under each factor lays out this calculation with the real numbers plugged in.

### 2.3 Factors, onsets, references, weights

| # | Factor | Measured as | Onset | Reference (s = 1) | Why that reference | Weight |
|---|---|---|---|---|---|---:|
| 1 | Feels-like temperature, cold side | °F distance below 65 °F | 10° (55 °F) | 90° (−25 °F wind chill) | NWS Extreme Cold Warning criterion used by Great Lakes offices | 20 |
| 1 | Feels-like temperature, hot side | °F distance above 65 °F | 10° (75 °F) | 40° (105 °F heat index) | NWS Extreme Heat Warning criterion used by Great Lakes offices | (same 20) |
| 2 | Precipitation | liquid rate (in/hr) × type multiplier (§2.4) | 0 | 0.30 in/hr rain-equivalent | NWS/AMS definition of *heavy* rain (> 0.30 in/hr) | 18 |
| 3 | Wind gusts | mph | 15 | 58 | NWS High Wind Warning and severe-thunderstorm gust criterion | 8 |
| 4 | Sustained wind | mph | 10 | 40 | NWS High Wind Warning sustained criterion | 5 |
| 5 | Visibility | miles (lower is worse) | 5 | ¼ | NWS Dense Fog Advisory and Blizzard Warning visibility | 9 |
| 6 | Thunder | % chance of thunder in this hour | 15 % | 75 % | NWS wording: below 15 % is not mentioned; 75 %+ means thunderstorms are expected | 9 |
| 7 | Hail | stone size squared, in² (§2.4.1) | ½ in (marble): 0.25 | 1 in (quarter): 1 | NWS severe-thunderstorm hail criterion | 10 |
| 8 | Ice accretion | inches of ice in the 12 h around now (6 h back, 6 h ahead) | 0 | 0.25 in | NWS Ice Storm Warning criterion | 3 |
| 9 | New snow | inches of snow in the same 12 h window | 0 | 6 in | NWS Winter Storm Warning criterion for southern Michigan (6 in / 12 h) | 2 |
| 10 | Air quality | US AQI | 50 | 150 | Top of "Unhealthy for Sensitive Groups"; above 150 it is unhealthy for everyone (EPA) | 4 |
| 11 | Humidity | dew point °F | 60 | 75 | 60 °F is where air starts to feel sticky; 75 °F+ is oppressive | 4 |
| 12 | UV index | index | 2 | 8 | EPA "Very High": unprotected skin burns in about 15 minutes | 3 |
| 13 | Sky cover | % | 50 | 100 | Mostly cloudy → overcast (small weight: gloom, not danger) | 3 |
| 14 | Pressure change | absolute change over the last 3 h, mb | 1 | 6 | 6 mb / 3 h is what airport reports flag as "pressure rising/falling rapidly" | 2 |
| | | | | | **Total** | **100** |

The comfort point is 65 °F. Feels-like uses the official NWS formulas: wind chill when the air temperature is 50 °F or colder and the wind is over 3 mph, heat index when it is 80 °F or warmer, and plain air temperature otherwise.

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

- **Mixed precipitation** is scored at the most dangerous type present.
- **Unknown type**: if nothing says what is falling, the app guesses snow at 34 °F or colder and rain above.
- **Hail**: the water in a hailstorm is scored here as rain. The stones themselves are scored by the separate Hail factor (§2.4.1).

The multipliers are large enough that one dangerous hazard can produce a high score with everything else calm. Light freezing rain (0.04 in/hr) on a calm 31 °F day scores **75.8 (Severe)** with no alert involved (example C below).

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
- **The 24-hour chart** uses the alerts in effect at each hour. Hail is too local to forecast for a single point, so the forecast grid's "chance of hail" wording is not used.
- A thunderstorm with 2 in hail scores **110.4 (Extreme)** on its own (example G below). A heavy 1 in/hr snowstorm with gusty wind scores **65.5 (Rough)** (example F).

### 2.5 NWS alerts set a minimum, never a cap

If an NWS alert is in effect, it sets a minimum, and the weather still adds a quarter of its points on top:

| Alert type | Minimum |
|---|---:|
| Advisory (e.g. Winter Weather Advisory, Wind Advisory) | 40 |
| Watch (e.g. Winter Storm Watch, Tornado Watch) | 55 |
| Warning (e.g. Blizzard Warning, Severe Thunderstorm Warning) | 75 |
| Extreme or Emergency (NWS severity "Extreme", any "Emergency", or a "catastrophic" damage tag) | 90 |
| **Tornado Warning**, radar-indicated | **100** |
| Tornado Warning, tornado confirmed (tag "observed") | 125 |
| Tornado Warning with a "considerable" damage threat (a PDS warning) | 150 |
| Tornado Emergency ("catastrophic" damage threat) | 200 |

```
weather  = Σ w_i · s_i
Impact   = max( weather ,  highest minimum in effect + weather ÷ 4 )
```

- **Why the weather adds on top.** With a plain minimum, every storm under a Warning read exactly 75 unless its weather alone passed 75, so two very different tornado warnings showed the same number. Adding a quarter of the weather keeps warned storms apart: two radar-indicated tornado warnings with weather scores of 45 and 65 read 111 and 116.
- **Tornado Warnings get their own minimums**, read from the warning's tags. A Tornado Warning means "take shelter now", so it starts in Extreme.
- An alert only raises the score. If the weather alone is higher than minimum + weather ÷ 4, the weather is the score: a historic blizzard scoring 112 stays 112 under a Blizzard Warning.
- An alert counts only during its hazard window (onset → ends). A Winter Storm Warning that starts tomorrow does not lift today's number, but it does lift the 24-hour chart from the hour it begins.
- Statements (e.g. Special Weather Statement) and alerts that are not about the weather (e.g. Child Abduction Emergency) have no minimum.
- When an alert is what sets the number, the app says so and still shows the weather-only score.

### 2.6 Why these weights (and the two changes I made)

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

### 2.7 Physical limits (not caps)

A few inputs cannot physically go past a certain point, so their factor can only go so high:

- Visibility cannot drop below 0, so it tops out at 9.5 points.
- Sky cover cannot exceed 100 %, so it tops out at 3 points.
- Thunder chance cannot exceed 100 %, so it tops out at 12.75 points.

None of these is clamped in the code. The formula is still the straight line. The input simply runs out.

---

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

If every factor is 3 standard deviations from normal, in either direction, Anomaly = (100/3) × 3 = **100**. Six standard deviations is 200, and so on, with no cap. Unusually calm, cold or dry counts just as much as unusually stormy, warm or wet; the breakdown shows the direction.

### 3.2 What "normal" means here

- **Place**: your location. The nearest 0.1–0.25° grid cell of the ERA5 reanalysis, served by the Open-Meteo archive.
- **Years**: the last 30 complete years (today, that is 1996–2025).
- **Date**: today ± 7 days in each of those years.
- **Hour**: the current local hour ± 1 hour. 3 pm is compared with 2–4 pm, not with the daily average, so afternoons do not always look "warm" and nights "cold".
- That gives about **30 × 15 × 3 ≈ 1,350 hourly samples** per factor. Their mean and standard deviation define normal.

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
- **The σ floor** stops division by almost zero where the record has almost no spread, such as July snowfall. It only replaces a tiny standard deviation with a small fixed one. The score is still a straight line in the current value, with no cap.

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
| UV index | 5.0 | onset 2 → severe 8 | (5−2)/(8−2) = 0.500 | 3 | **1.5** |
| **Impact Score** | | | | | **1.5 — Calm** |

#### B. 10 °F blizzard: wind 30 mph, gusts 40 mph, ~1.2 in/hr of snow, visibility 0.1 mi

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | −12 °F wind chill (77° below 65 °F) | 55 °F → −25 °F | (77−10)/(90−10) = 0.841 | 20 | **16.8** |
| Precipitation | 0.08 in/hr snow × 6 = 0.48 | 0 → 0.30 | 0.48/0.30 = 1.600 | 18 | **28.8** |
| Wind gusts | 40 mph | 15 → 58 | 25/43 = 0.581 | 8 | **4.7** |
| Sustained wind | 30 mph | 10 → 40 | 20/30 = 0.667 | 5 | **3.3** |
| Visibility | 0.10 mi | 5 → ¼ | (5−0.1)/(5−0.25) = 1.032 | 9 | **9.3** |
| New snow (12 h) | 10 in | 0 → 6 | 1.667 | 2 | **3.3** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −4.0 mb | 1 → 6 | 0.600 | 2 | **1.2** |
| **Impact Score** | | | | | **70.4 — Severe** with no alert. Under a Blizzard Warning: 75 + 70.4 ÷ 4 = **92.6** |

#### C. Light freezing rain, otherwise calm: 31 °F, wind 3 mph, 0.04 in/hr freezing rain

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 31 °F (34° below 65 °F) | 55 °F → −25 °F | 0.300 | 20 | **6.0** |
| Precipitation | 0.04 in/hr freezing rain × 25 = 1.00 | 0 → 0.30 | 3.333 | 18 | **60.0** |
| Visibility | 3.0 mi | 5 → ¼ | 0.421 | 9 | **3.8** |
| Ice accretion (12 h) | 0.25 in | 0 → 0.25 | 1.000 | 3 | **3.0** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| **Impact Score** | | | | | **75.8 — Severe** |

The same 0.04 in/hr falling as plain rain at 34 °F scores 14.4 (Calm).

#### D. Above 100: the Great Lakes blizzard of January 26, 1978 (approximate peak)

5 °F, wind 50 mph, gusts 70 mph, ~2 in/hr of snow, zero visibility, 16 in in 12 h, pressure falling 7 mb in 3 h.

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | −24 °F wind chill (89° below 65 °F) | 55 °F → −25 °F | 0.988 | 20 | **19.8** |
| Precipitation | 0.15 in/hr snow × 6 = 0.90 | 0 → 0.30 | **3.000** | 18 | **54.0** |
| Wind gusts | 70 mph | 15 → 58 | **1.279** | 8 | **10.2** |
| Sustained wind | 50 mph | 10 → 40 | **1.333** | 5 | **6.7** |
| Visibility | 0 mi | 5 → ¼ | 1.053 | 9 | **9.5** |
| Thunder chance | 20 % (thundersnow) | 15 → 75 | 0.083 | 9 | **0.8** |
| New snow (12 h) | 16 in | 0 → 6 | **2.667** | 2 | **5.3** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −7.0 mb | 1 → 6 | **1.200** | 2 | **2.4** |
| **Impact Score** | | | | | **111.6 — Extreme** |

Five factors are past their severe reference (s > 1). A linear, uncapped scale lets the score keep counting them, which is how it gets past 100. A Category 4 hurricane eyewall in the test suite scores about **227**.

#### E. Anomaly: a warm, windy, wet December afternoon in mid-Michigan

The normals below are the app's real 1996–2025 values for the fallback location (43.63 N, 83.56 W), December 10 ± 7 days, 11 am – 1 pm: 1,350 hourly samples each.

| Factor | Now | Normal (mean ± sd) | z | Weight | Points = 33.3 × w × \|z\| |
|---|---:|---:|---:|---:|---:|
| Feels-like temperature | 58.0 °F | 24.3 ± 11.6 | +2.90 | 0.35 | **33.8** |
| Dew point | 52.0 °F | 24.0 ± 10.6 | +2.63 | 0.10 | **8.8** |
| Sustained wind | 24.0 mph | 11.1 ± 4.9 | +2.61 | 0.10 | **8.7** |
| Wind gusts | 45.0 mph | 20.7 ± 8.0 | +3.04 | 0.10 | **10.1** |
| Precipitation (12 h) | 0.60 in | 0.04 ± 0.10 | +5.58 | 0.15 | **27.9** |
| Snowfall (12 h) | 0.00 in | 0.13 ± 0.42 | −0.30 | 0.10 | **1.0** |
| Cloud cover | 100 % | 79 ± 32 | +0.66 | 0.05 | **1.1** |
| Pressure change (3 h) | −5.5 mb | −0.4 ± 2.0 | −2.62 | 0.05 | **4.4** |
| **Anomaly Score** | | | | | **95.8 — Very unusual** |

With 0.1 in/hr of rain and 4 mi visibility, that same afternoon has an Impact Score of only **20.6 (Noticeable)**, or 40 + 20.6 ÷ 4 = 45.2 if NWS issues a Wind Advisory for those gusts. It is very unusual, but not dangerous. That gap is why the app shows both numbers.

#### F. Heavy snow with no alert: 22 °F, gusts 36 mph, about 1 in/hr of snow, visibility 0.4 mi

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 7 °F wind chill (58° below 65 °F) | 55 °F → −25 °F | 0.602 | 20 | **12.0** |
| Precipitation | 0.09 in/hr snow × 6 = 0.54 | 0 → 0.30 | 1.800 | 18 | **32.4** |
| Wind gusts | 36 mph | 15 → 58 | 0.488 | 8 | **3.9** |
| Sustained wind | 20 mph | 10 → 40 | 0.333 | 5 | **1.7** |
| Visibility | 0.4 mi | 5 → ¼ | 0.968 | 9 | **8.7** |
| New snow (12 h) | 9 in | 0 → 6 | 1.500 | 2 | **3.0** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | −3.0 mb | 1 → 6 | 0.400 | 2 | **0.8** |
| **Impact Score** | | | | | **65.5 — Rough**. Under a Winter Storm Warning: 75 + 65.5 ÷ 4 = **91.4** |

Before hail was added (weights 22/20/9/6/10…), this storm scored 72.

#### G. Severe thunderstorm with 2 in (hen egg) hail: 78 °F, gusts 60 mph, heavy rain

| Factor | Input | Onset → reference | s | Weight | Points |
|---|---|---|---:|---:|---:|
| Feels-like temperature | 78 °F (13° above 65 °F) | 75 °F → 105 °F | 0.100 | 20 | **2.0** |
| Precipitation | 0.40 in/hr rain | 0 → 0.30 | 1.333 | 18 | **24.0** |
| Wind gusts | 60 mph | 15 → 58 | 1.047 | 8 | **8.4** |
| Sustained wind | 20 mph | 10 → 40 | 0.333 | 5 | **1.7** |
| Visibility | 1.5 mi | 5 → ¼ | 0.737 | 9 | **6.6** |
| Thunder | reported (100 %) | 15 → 75 | 1.417 | 9 | **12.8** |
| Hail | 2 in: 2² = 4 | 0.25 → 1 | (4−0.25)/(1−0.25) = **5.000** | 10 | **50.0** |
| Humidity | 66 °F dew point | 60 → 75 | 0.400 | 4 | **1.6** |
| Sky cover | 100 % | 50 → 100 | 1.000 | 3 | **3.0** |
| Pressure change | +2.0 mb | 1 → 6 | 0.200 | 2 | **0.4** |
| **Impact Score** | | | | | **110.4 — Extreme**. A Severe Thunderstorm Warning gives 75 + 110.4 ÷ 4 = 102, lower than the weather, so it stays 110.4 |

Before hail was added, this storm's weather scored about 67 and the Warning held it at 75, three points above the snowstorm in example F.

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
| UV index, US AQI | Open-Meteo Air Quality API | |
| Visibility forecast, pressure trend for the outlook, backup for everything | Open-Meteo Forecast API | Added because the NWS grid for this area has no visibility or pressure fields |
| 30-year normals | Open-Meteo Archive API (ERA5) | Cached on the phone; downloaded about once a month per place |

**Which source wins, for right now:**

1. A fresh station report (temperature, dew point, wind, gusts, visibility, pressure trend, precipitation type and intensity).
2. Otherwise the NWS forecast grid for this hour.
3. Otherwise the Open-Meteo model.

Feels-like is computed from the station's own temperature, humidity and wind with the NWS formulas.

**Precipitation rate:**

- The NWS grid gives an expected amount over a block of a few hours. The app turns it into an hourly rate.
- If the station reports precipitation falling now, the app uses the larger of that rate and the rate implied by the reported intensity:

| Reported intensity | Rain | Drizzle | Snow or sleet (water equivalent) |
|---|---|---|---|
| Light | 0.03 in/hr | 0.005 in/hr | 0.02 in/hr |
| Moderate | 0.20 in/hr | 0.01 in/hr | 0.05 in/hr |
| Heavy | 0.40 in/hr | 0.02 in/hr | 0.10 in/hr |

**If a source fails**, the app still scores everything that loaded. Each factor with no data is marked *missing* and contributes 0 Impact points. Its row says which source failed and why.

---

## 6. Honest limitations

- **Two different datasets.** "Normal" comes from the ERA5 reanalysis, a smoothed 9–31 km model of the past, while "now" comes from a station or the NWS forecast. Reanalysis gusts in particular run higher than station gusts on calm days. This can add a few Anomaly points, read as "calmer than normal", on quiet days.
- **Precipitation rate** comes from NWS forecast blocks unless a station is reporting precipitation, so a passing shower can be smoothed out.
- **Anomaly is for this hour only.** The 24-hour chart shows the Impact Score.
- **Hail size is the warning's worst case.** A Severe Thunderstorm Warning states the largest hail expected anywhere in its area, so the Hail factor scores that size for everyone inside it. Station reports are exact but rare: most hail falls between stations.
- **Your choices.** The onsets, references and multipliers are judgment calls anchored to NWS and EPA criteria. Change them in `js/scoring.js`, update this file, and run `npm test`.
