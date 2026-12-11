// Sample weather scenarios shared by the unit tests and the worked examples in METHODOLOGY.md.
import { feelsLikeF, rhFromDewPoint } from '../js/scoring.js';

function make({ tempF, dewPointF, windMph, gustMph, ...rest }) {
  const rh = rhFromDewPoint(tempF, dewPointF);
  return {
    tempF, dewPointF, windMph, gustMph,
    feelsLikeF: feelsLikeF(tempF, rh, windMph),
    precipRateIn: 0, precipTypes: [], visibilityMi: 10, thunderPct: 0, hailIn: 0,
    ice12hIn: 0, snow12hIn: 0, aqi: 25, uvIndex: 0, skyPct: 0,
    pressureChange3hMb: 0, alerts: [],
    ...rest,
  };
}

export const SCENARIOS = {
  mildSunny: {
    title: 'Mild, sunny spring afternoon',
    conditions: make({
      tempF: 68, dewPointF: 46, windMph: 6, gustMph: 10, uvIndex: 5, skyPct: 10,
      aqi: 32, pressureChange3hMb: -0.5,
    }),
  },
  blizzard: {
    title: '10°F blizzard, 40 mph gusts',
    conditions: make({
      tempF: 10, dewPointF: 6, windMph: 30, gustMph: 40,
      precipRateIn: 0.08, precipTypes: ['snow'], // ≈ 1.2 in/hr of snow
      visibilityMi: 0.1, snow12hIn: 10, skyPct: 100, pressureChange3hMb: -4, aqi: 15,
    }),
  },
  historicBlizzard: {
    title: 'Historic storm — Great Lakes blizzard of Jan 26, 1978 (approximate peak)',
    conditions: make({
      tempF: 5, dewPointF: 0, windMph: 50, gustMph: 70,
      precipRateIn: 0.15, precipTypes: ['snow'], // ≈ 2 in/hr of snow
      visibilityMi: 0, snow12hIn: 16, thunderPct: 20, skyPct: 100, pressureChange3hMb: -7, aqi: 10,
    }),
  },
  hurricane: {
    title: 'Category 4 hurricane landfall (eyewall)',
    conditions: make({
      tempF: 82, dewPointF: 78, windMph: 110, gustMph: 140,
      precipRateIn: 2.5, precipTypes: ['rain'], visibilityMi: 0.25, thunderPct: 40,
      skyPct: 100, pressureChange3hMb: -15, aqi: 15,
    }),
  },
  freezingRainCalm: {
    title: 'Light freezing rain, otherwise calm',
    conditions: make({
      tempF: 31, dewPointF: 30, windMph: 3, gustMph: 5,
      precipRateIn: 0.04, precipTypes: ['freezingRain'], visibilityMi: 3,
      ice12hIn: 0.25, skyPct: 100, pressureChange3hMb: -0.5,
    }),
  },
  coldRainTwin: {
    title: 'Same light precipitation as plain rain at 34°F',
    conditions: make({
      tempF: 34, dewPointF: 33, windMph: 3, gustMph: 5,
      precipRateIn: 0.04, precipTypes: ['rain'], visibilityMi: 3,
      skyPct: 100, pressureChange3hMb: -0.5,
    }),
  },
  heavySnow: {
    title: 'Heavy snow, about 1 in/hr, 22°F with 36 mph gusts (no alert)',
    conditions: make({
      tempF: 22, dewPointF: 18, windMph: 20, gustMph: 36,
      precipRateIn: 0.09, precipTypes: ['snow'], visibilityMi: 0.4, snow12hIn: 9,
      skyPct: 100, pressureChange3hMb: -3, aqi: 20,
    }),
  },
  severeHail: {
    title: 'Severe thunderstorm with 2 in hail (no alert counted)',
    conditions: make({
      tempF: 78, dewPointF: 66, windMph: 20, gustMph: 60,
      precipRateIn: 0.4, precipTypes: ['rain'], thunderPct: 100, hailIn: 2,
      visibilityMi: 1.5, skyPct: 100, pressureChange3hMb: 2, aqi: 30,
    }),
  },
  muggyThunder: {
    title: 'Hot, muggy afternoon with storms nearby',
    conditions: make({
      tempF: 91, dewPointF: 74, windMph: 12, gustMph: 30,
      precipRateIn: 0.1, precipTypes: ['rain'], visibilityMi: 6, thunderPct: 60,
      uvIndex: 7, skyPct: 70, aqi: 85, pressureChange3hMb: 2,
    }),
  },
};
