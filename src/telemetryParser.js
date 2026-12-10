/**
 * DJI Telemetry & SRT Parser
 * Supports both Classic DJI subtitle format and Newer Bracket format.
 */

const EARTH_RADIUS_M = 6371000;

/**
 * Compute Haversine distance in meters between two WGS84 coordinates.
 */
export function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Compute forward bearing (azimuth) in degrees [0, 360) from point 1 to point 2.
 */
export function computeBearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Validate GPS coordinates and reject (0, 0) or out-of-range values.
 */
export function isValidCoordinate(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  if (Math.abs(lat) < 1e-6 && Math.abs(lon) < 1e-6) return false;
  return true;
}

/**
 * Convert NMEA ddmm.mmmm / dddmm.mmmm coordinate + hemisphere (N/S/E/W) to decimal degrees.
 */
function nmeaToDecimal(coordStr, hemi) {
  if (!coordStr || !hemi) return null;
  const raw = parseFloat(coordStr);
  if (!Number.isFinite(raw)) return null;
  const deg = Math.floor(raw / 100);
  const min = raw - deg * 100;
  let dec = deg + min / 60;
  const h = hemi.toUpperCase();
  if (h === 'S' || h === 'W') dec = -dec;
  return dec;
}

/**
 * Parse NMEA 0183 sentences ($GPGGA, $GNGGA, $GPRMC, $GNRMC) from text.
 */
function parseNmeaText(text, timestampSec) {
  const ggaMatch = text.match(/\$(?:GP|GN|GL|GA)GGA,([^*\r\n]+)/i);
  if (ggaMatch) {
    const f = ggaMatch[1].split(',');
    // GGA: 0=time, 1=lat, 2=N/S, 3=lon, 4=E/W, 5=fix, 6=sats, 7=hdop, 8=alt
    const lat = nmeaToDecimal(f[1], f[2]);
    const lon = nmeaToDecimal(f[3], f[4]);
    const fix = parseInt(f[5], 10);
    if (fix !== 0 && isValidCoordinate(lat, lon)) {
      const sats = f[6] ? parseInt(f[6], 10) : null;
      const alt = f[8] ? parseFloat(f[8]) : null;
      return {
        time: Number.isFinite(timestampSec) && timestampSec >= 0 ? timestampSec : 0,
        lat,
        lon,
        alt: Number.isFinite(alt) ? alt : null,
        sats: Number.isFinite(sats) ? sats : null,
        speedKmh: null,
        distM: null,
        format: 'nmea-gga',
      };
    }
  }

  const rmcMatch = text.match(/\$(?:GP|GN|GL|GA)RMC,([^*\r\n]+)/i);
  if (rmcMatch) {
    const f = rmcMatch[1].split(',');
    // RMC: 0=time, 1=status(A/V), 2=lat, 3=N/S, 4=lon, 5=E/W, 6=speed(knots), 7=course(deg)
    if ((f[1] || '').toUpperCase() === 'A') {
      const lat = nmeaToDecimal(f[2], f[3]);
      const lon = nmeaToDecimal(f[4], f[5]);
      if (isValidCoordinate(lat, lon)) {
        const knots = f[6] ? parseFloat(f[6]) : null;
        const course = f[7] ? parseFloat(f[7]) : null;
        return {
          time: Number.isFinite(timestampSec) && timestampSec >= 0 ? timestampSec : 0,
          lat,
          lon,
          alt: null,
          sats: null,
          speedKmh: Number.isFinite(knots) ? knots * 1.852 : null,
          headingDeg: Number.isFinite(course) ? ((course % 360) + 360) % 360 : null,
          headingSource: Number.isFinite(course) ? 'sensor' : null,
          distM: null,
          format: 'nmea-rmc',
        };
      }
    }
  }

  return null;
}

/**
 * Parse a single subtitle text block (from MP4 tx3g sample, NMEA, or SRT cue)
 * into a telemetry point, or return null if no valid GPS is present.
 *
 * @param {string} rawText
 * @param {number} timestampSec
 * @returns {object|null}
 */
export function parseTelemetryText(rawText, timestampSec) {
  if (!rawText || typeof rawText !== 'string') return null;

  const text = rawText.replace(/\0/g, '').trim();
  if (!text) return null;

  // 0. Try NMEA 0183 first if '$' sentence is present
  if (text.includes('$')) {
    const nmeaPt = parseNmeaText(text, timestampSec);
    if (nmeaPt) return nmeaPt;
  }

  let lat = null;
  let lon = null;
  let alt = null;
  let sats = null;
  let speedKmh = null;
  let vSpeedMs = null;
  let distM = null;
  let format = null;
  let focalMm = null;
  let hfovDeg = null;
  let aperture = null;
  let shutter = null;
  let iso = null;
  let ev = null;
  let colorTemp = null;
  let colorMode = null;

  // 1. Try Newer DJI Bracket Format:
  //    [latitude: -6.17539] [longitude: 106.82715] [rel_alt: 45.200 abs_alt: 58.120]
  const bracketLatMatch = text.match(/\[(?:latitude|lat)\s*:\s*([+-]?\d+(?:\.\d+)?)\]/i);
  const bracketLonMatch = text.match(/\[(?:longitude|lon|lng)\s*:\s*([+-]?\d+(?:\.\d+)?)\]/i);

  if (bracketLatMatch && bracketLonMatch) {
    lat = parseFloat(bracketLatMatch[1]);
    lon = parseFloat(bracketLonMatch[1]);
    format = 'bracket';

    const relAltMatch = text.match(/rel_alt\s*:\s*([+-]?\d+(?:\.\d+)?)/i);
    const absAltMatch = text.match(/abs_alt\s*:\s*([+-]?\d+(?:\.\d+)?)/i);
    if (relAltMatch) {
      alt = parseFloat(relAltMatch[1]);
    } else if (absAltMatch) {
      alt = parseFloat(absAltMatch[1]);
    }

    const bracketSpeedMatch = text.match(/\[(?:h_?speed|speed)\s*:\s*([+-]?\d+(?:\.\d+)?)\s*(km\/h|m\/s|mph)?\]/i);
    if (bracketSpeedMatch) {
      const val = parseFloat(bracketSpeedMatch[1]);
      const unit = (bracketSpeedMatch[2] || 'm/s').toLowerCase();
      speedKmh = unit === 'km/h' ? val : unit === 'mph' ? val * 1.60934 : val * 3.6;
    }

    const bracketSatsMatch = text.match(/\[(?:sats|sat|gps_sats)\s*:\s*(\d+)\]/i);
    if (bracketSatsMatch) {
      sats = parseInt(bracketSatsMatch[1], 10);
    }

    const focalMatch = text.match(/\[(?:focal_len|focal)\s*:\s*([+-]?\d+(?:\.\d+)?)\]/i);
    if (focalMatch) {
      const rawFocal = parseFloat(focalMatch[1]);
      if (Number.isFinite(rawFocal) && rawFocal > 0) {
        // DJI writes tenths of mm (e.g. 240 = 24.0mm, 700 = 70.0mm)
        focalMm = rawFocal >= 100 ? rawFocal / 10 : rawFocal;
        const hfovRad = 2 * Math.atan(36 / (2 * focalMm));
        hfovDeg = (hfovRad * 180) / Math.PI;
      }
    }

    const vsBracketMatch = text.match(/\[(?:v_?speed)\s*:\s*([+-]?\d+(?:\.\d+)?)\s*(m\/s)?\]/i);
    if (vsBracketMatch) vSpeedMs = parseFloat(vsBracketMatch[1]);

    const isoBracket = text.match(/\[iso\s*:\s*(\d+)\]/i);
    if (isoBracket) iso = parseInt(isoBracket[1], 10);

    const shutterBracket = text.match(/\[shutter\s*:\s*([^\]]+)\]/i);
    if (shutterBracket) shutter = shutterBracket[1].trim();

    const fnumBracket = text.match(/\[fnum\s*:\s*([+-]?\d+(?:\.\d+)?)\]/i);
    if (fnumBracket) {
      const rawF = parseFloat(fnumBracket[1]);
      if (Number.isFinite(rawF) && rawF > 0) {
        aperture = `f/${(rawF >= 100 ? rawF / 100 : rawF).toFixed(1).replace(/\.0$/, '')}`;
      }
    }

    const evBracket = text.match(/\[ev\s*:\s*([+-]?\d+(?:\.\d+)?)\]/i);
    if (evBracket) ev = evBracket[1].trim();

    const ctBracket = text.match(/\[ct\s*:\s*(\d+)\]/i);
    if (ctBracket) colorTemp = `${ctBracket[1]}K`;

    const colorMdBracket = text.match(/\[color_md\s*:\s*([^\]]+)\]/i);
    if (colorMdBracket) colorMode = colorMdBracket[1].trim();
  } else {
    // 2. Try Classic DJI Format:
    //    GPS (106.8271, -6.1754, 15) ... H 120.5m ... D 450.2m ... H.S 12.4m/s
    const classicGpsMatch = text.match(
      /GPS\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*(\d+))?\s*\)/i
    );

    if (classicGpsMatch) {
      // DJI Classic format puts longitude first, latitude second!
      lon = parseFloat(classicGpsMatch[1]);
      lat = parseFloat(classicGpsMatch[2]);
      sats = classicGpsMatch[3] != null ? parseInt(classicGpsMatch[3], 10) : null;
      format = 'classic';

      const altMatch = text.match(/\bH\s*:?\s*([+-]?\d+(?:\.\d+)?)\s*m\b/i);
      if (altMatch) {
        alt = parseFloat(altMatch[1]);
      }

      const distMatch = text.match(/\bD\s*:?\s*([+-]?\d+(?:\.\d+)?)\s*m\b/i);
      if (distMatch) {
        distM = parseFloat(distMatch[1]);
      }

      const hsMatch = text.match(/\bH\.?S\s*:?\s*([+-]?\d+(?:\.\d+)?)\s*(m\/s|km\/h)?/i);
      if (hsMatch) {
        const val = parseFloat(hsMatch[1]);
        const unit = (hsMatch[2] || 'm/s').toLowerCase();
        speedKmh = unit === 'km/h' ? val : val * 3.6;
      }

      const vsMatch = text.match(/\bV\.?S\s*:?\s*([+-]?\d+(?:\.\d+)?)\s*(m\/s)?/i);
      if (vsMatch) {
        vSpeedMs = parseFloat(vsMatch[1]);
      }

      const fClassic = text.match(/\bF\/(\d+(?:\.\d+)?)/i);
      if (fClassic) aperture = `f/${fClassic[1]}`;

      const ssClassic = text.match(/\bSS\s+(\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)/i);
      if (ssClassic) shutter = `SS ${ssClassic[1]}`;

      const isoClassic = text.match(/\bISO\s+(\d+)/i);
      if (isoClassic) iso = parseInt(isoClassic[1], 10);

      const evClassic = text.match(/\bEV\s+([+-]?\d+(?:\.\d+)?)/i);
      if (evClassic) ev = evClassic[1];
    } else {
      // 3. Generic Labeled Format (Autel, Dashcams, Insta360 SRT, etc.):
      //    e.g., "lat: -6.17539, lon: 106.82715, alt: 45m, speed: 30 km/h"
      const genLatMatch = text.match(/\b(?:latitude|lat)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i);
      const genLonMatch = text.match(/\b(?:longitude|long|lon|lng)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i);

      if (genLatMatch && genLonMatch) {
        lat = parseFloat(genLatMatch[1]);
        lon = parseFloat(genLonMatch[1]);
        format = 'generic';

        const genAltMatch = text.match(/\b(?:altitude|alt|ele)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)\s*m?\b/i);
        if (genAltMatch) alt = parseFloat(genAltMatch[1]);

        const genSpeedMatch = text.match(/\b(?:speed|spd)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)\s*(km\/h|kmh|kph|m\/s|mph)?/i);
        if (genSpeedMatch) {
          const val = parseFloat(genSpeedMatch[1]);
          const unit = (genSpeedMatch[2] || 'km/h').toLowerCase();
          speedKmh = unit === 'm/s' ? val * 3.6 : unit === 'mph' ? val * 1.60934 : val;
        }
      }
    }
  }

  if (!isValidCoordinate(lat, lon)) {
    return null;
  }

  // Optional explicit yaw / heading / course in degrees
  let headingDeg = null;
  let headingSource = null;
  const headingMatch = text.match(/(?:\[|\b)(?:gimbal_?yaw|yaw|heading|bearing|course)\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i);
  if (headingMatch) {
    const rawH = parseFloat(headingMatch[1]);
    if (Number.isFinite(rawH)) {
      headingDeg = ((rawH % 360) + 360) % 360;
      headingSource = 'sensor';
    }
  }

  return {
    time: Number.isFinite(timestampSec) && timestampSec >= 0 ? timestampSec : 0,
    lat,
    lon,
    alt: Number.isFinite(alt) ? alt : null,
    sats: Number.isFinite(sats) ? sats : null,
    speedKmh: Number.isFinite(speedKmh) ? speedKmh : null,
    vSpeedMs: Number.isFinite(vSpeedMs) ? vSpeedMs : null,
    headingDeg,
    headingSource,
    focalMm,
    hfovDeg,
    distM: Number.isFinite(distM) ? distM : null,
    aperture,
    shutter,
    iso: Number.isFinite(iso) ? iso : null,
    ev,
    colorTemp,
    colorMode,
    format,
  };
}

/**
 * Parse an SRT timestamp string "HH:MM:SS,mmm" or "HH:MM:SS.mmm" into seconds.
 */
function parseSrtTimeToSeconds(timeStr) {
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!match) return null;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);
  const millis = parseInt(match[4].padEnd(3, '0'), 10);
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

/**
 * Parse full .SRT text content into raw telemetry points.
 *
 * @param {string} srtContent
 * @returns {Array<object>}
 */
export function parseSrtContent(srtContent) {
  if (!srtContent || typeof srtContent !== 'string') return [];

  const normalized = srtContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const blocks = normalized.split(/\n{2,}/);
  const rawPoints = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;

    // Find the timestamp arrow line
    const timeLineIdx = lines.findIndex((line) => line.includes('-->'));
    if (timeLineIdx === -1) continue;

    const [startStr] = lines[timeLineIdx].split('-->');
    const startSec = parseSrtTimeToSeconds(startStr);
    if (startSec === null) continue;

    const bodyText = lines.slice(timeLineIdx + 1).join(' ');
    const pt = parseTelemetryText(bodyText, startSec);
    if (pt) {
      rawPoints.push(pt);
    }
  }

  return normalizeTelemetryPoints(rawPoints);
}

/**
 * Sort, deduplicate/bucket by timestamp, and compute missing speeds + route summary.
 *
 * @param {Array<object>} rawPoints
 * @param {number} bucketSec - Minimum timestamp resolution in seconds (default 0.05s)
 * @returns {{ points: Array<object>, summary: object }}
 */
export function normalizeTelemetryPoints(rawPoints, bucketSec = 0.05) {
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
    return {
      points: [],
      summary: { totalDistanceM: 0, maxAltM: null, maxSpeedKmh: null, durationSec: 0 },
    };
  }

  // Sort chronologically
  const sorted = [...rawPoints].sort((a, b) => a.time - b.time);

  // Deduplicate / bucket by timestamp so map and HUD stay smooth
  const points = [];
  for (const pt of sorted) {
    const prev = points[points.length - 1];
    if (prev && Math.abs(pt.time - prev.time) < bucketSec) {
      // Merge any missing fields into the existing bucketed point
      if (prev.alt === null && pt.alt !== null) prev.alt = pt.alt;
      if (prev.sats === null && pt.sats !== null) prev.sats = pt.sats;
      if (prev.speedKmh === null && pt.speedKmh !== null) prev.speedKmh = pt.speedKmh;
      if (prev.vSpeedMs == null && pt.vSpeedMs != null) prev.vSpeedMs = pt.vSpeedMs;
      if (prev.distM == null && pt.distM != null) prev.distM = pt.distM;
      if (prev.gForce == null && pt.gForce != null) prev.gForce = pt.gForce;
      if (prev.gyroDegS == null && pt.gyroDegS != null) prev.gyroDegS = pt.gyroDegS;
      if (prev.gpsDop == null && pt.gpsDop != null) prev.gpsDop = pt.gpsDop;
      if (prev.aperture == null && pt.aperture != null) prev.aperture = pt.aperture;
      if (prev.shutter == null && pt.shutter != null) prev.shutter = pt.shutter;
      if (prev.iso == null && pt.iso != null) prev.iso = pt.iso;
      if (prev.ev == null && pt.ev != null) prev.ev = pt.ev;
      if (prev.colorTemp == null && pt.colorTemp != null) prev.colorTemp = pt.colorTemp;
      if (prev.luminance == null && pt.luminance != null) prev.luminance = pt.luminance;
      if (prev.scene == null && pt.scene != null) prev.scene = pt.scene;
    } else {
      points.push({ ...pt });
    }
  }

  // Compute missing speed from consecutive GPS points + timestamps, and compute route summary
  let totalDistanceM = 0;
  let maxAltM = null;
  let maxSpeedKmh = null;
  let maxDistHomeM = null;
  let prevGps = null;

  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    const currHasGps = isValidCoordinate(curr.lat, curr.lon);

    if (currHasGps) {
      if (prevGps) {
        const segDistM = haversineMeters(prevGps.lat, prevGps.lon, curr.lat, curr.lon);
        totalDistanceM += segDistM;

        if (curr.headingDeg == null) {
          if (segDistM >= 0.3) {
            curr.headingDeg = computeBearingDeg(prevGps.lat, prevGps.lon, curr.lat, curr.lon);
            curr.headingSource = 'gps-bearing';
          } else if (prevGps.headingDeg != null) {
            curr.headingDeg = prevGps.headingDeg;
            curr.headingSource = prevGps.headingSource;
          }
        }
      }
      prevGps = curr;
    }

    if (curr.alt !== null && (maxAltM === null || curr.alt > maxAltM)) {
      maxAltM = curr.alt;
    }
    if (curr.speedKmh !== null && (maxSpeedKmh === null || curr.speedKmh > maxSpeedKmh)) {
      maxSpeedKmh = curr.speedKmh;
    }
    if (curr.distM != null && (maxDistHomeM === null || curr.distM > maxDistHomeM)) {
      maxDistHomeM = curr.distM;
    }
  }

  // Backfill initial points' heading if still null by looking ahead to the first moving point
  const firstWithHeading = points.find((p) => p.headingDeg != null);
  if (firstWithHeading) {
    for (const p of points) {
      if (p.headingDeg != null) break;
      p.headingDeg = firstWithHeading.headingDeg;
      p.headingSource = firstWithHeading.headingSource;
    }
  }

  const durationSec = points.length > 1 ? points[points.length - 1].time - points[0].time : 0;
  const firstWithLens = points.find((p) => p.hfovDeg != null);
  const hasGps = points.some((p) => isValidCoordinate(p.lat, p.lon));
  const hasRealHeading = points.some((p) => p.headingSource === 'sensor');
  const hasVerticalSpeed = points.some((p) => p.vSpeedMs != null);
  const hasCameraExif = points.some(
    (p) => p.iso != null || p.aperture != null || p.shutter != null || p.ev != null || p.colorTemp != null
  );
  const hasGForce = points.some((p) => p.gForce != null);
  const hasGyro = points.some((p) => p.gyroDegS != null);
  const hasGpsDop = points.some((p) => p.gpsDop != null);

  return {
    points,
    summary: {
      hasGps,
      totalDistanceM,
      maxAltM,
      maxSpeedKmh,
      maxDistHomeM,
      durationSec,
      hasRealHeading,
      hasVerticalSpeed,
      hasCameraExif,
      hasGForce,
      hasGyro,
      hasGpsDop,
      detectedFocalMm: firstWithLens ? firstWithLens.focalMm : null,
      detectedHfovDeg: firstWithLens ? firstWithLens.hfovDeg : null,
    },
  };
}

/**
 * Detect dwell/hover zones where the camera/drone stays within `radiusM` meters
 * for at least `minDurationSec` seconds.
 *
 * @param {Array<object>} points
 * @param {number} radiusM
 * @param {number} minDurationSec
 * @returns {Array<{ lat: number, lon: number, startTime: number, endTime: number, durationSec: number }>}
 */
export function detectDwellZones(points, radiusM = 2.5, minDurationSec = 3.0) {
  if (!Array.isArray(points) || points.length < 2) return [];

  const dwells = [];
  let startIdx = 0;

  while (startIdx < points.length) {
    const anchor = points[startIdx];
    let endIdx = startIdx;

    while (endIdx + 1 < points.length) {
      const next = points[endIdx + 1];
      const dist = haversineMeters(anchor.lat, anchor.lon, next.lat, next.lon);
      if (dist <= radiusM) {
        endIdx++;
      } else {
        break;
      }
    }

    const dur = points[endIdx].time - points[startIdx].time;
    if (dur >= minDurationSec) {
      let sumLat = 0;
      let sumLon = 0;
      const count = endIdx - startIdx + 1;
      for (let k = startIdx; k <= endIdx; k++) {
        sumLat += points[k].lat;
        sumLon += points[k].lon;
      }
      dwells.push({
        lat: sumLat / count,
        lon: sumLon / count,
        startTime: points[startIdx].time,
        endTime: points[endIdx].time,
        durationSec: dur,
      });
    }

    startIdx = endIdx + 1;
  }

  return dwells;
}

/**
 * Parse a .GPX XML file into normalized telemetry points.
 * Uses relative time from the first <time> element (or 1s intervals if <time> is absent).
 *
 * @param {string} gpxContent
 * @returns {{ points: Array<object>, summary: object }}
 */
export function parseGpxContent(gpxContent) {
  if (!gpxContent || typeof gpxContent !== 'string') {
    return normalizeTelemetryPoints([]);
  }

  const rawPoints = [];
  let baseTimeMs = null;

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(gpxContent, 'application/xml');
    const trkpts = Array.from(doc.querySelectorAll('trkpt, rtept, wpt'));

    trkpts.forEach((ptEl, idx) => {
      const lat = parseFloat(ptEl.getAttribute('lat'));
      const lon = parseFloat(ptEl.getAttribute('lon'));
      if (!isValidCoordinate(lat, lon)) return;

      const eleEl = ptEl.querySelector('ele');
      const alt = eleEl ? parseFloat(eleEl.textContent) : null;

      const speedEl = ptEl.querySelector('speed');
      const speedMs = speedEl ? parseFloat(speedEl.textContent) : null;

      const satEl = ptEl.querySelector('sat');
      const sats = satEl ? parseInt(satEl.textContent, 10) : null;

      const timeEl = ptEl.querySelector('time');
      let timeSec = idx;
      if (timeEl && timeEl.textContent) {
        const ms = Date.parse(timeEl.textContent.trim());
        if (Number.isFinite(ms)) {
          if (baseTimeMs === null) baseTimeMs = ms;
          timeSec = Math.max(0, (ms - baseTimeMs) / 1000);
        }
      }

      rawPoints.push({
        time: timeSec,
        lat,
        lon,
        alt: Number.isFinite(alt) ? alt : null,
        sats: Number.isFinite(sats) ? sats : null,
        speedKmh: Number.isFinite(speedMs) ? speedMs * 3.6 : null,
        distM: null,
        format: 'gpx',
      });
    });
  } else {
    // Lightweight regex fallback for non-DOM environments
    const trkptRegex = /<(?:trkpt|rtept|wpt)\b[^>]*lat=["']([^"']+)["'][^>]*lon=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:trkpt|rtept|wpt)>/gi;
    let match;
    let idx = 0;
    while ((match = trkptRegex.exec(gpxContent)) !== null) {
      const lat = parseFloat(match[1]);
      const lon = parseFloat(match[2]);
      if (!isValidCoordinate(lat, lon)) continue;

      const body = match[3] || '';
      const eleMatch = body.match(/<ele>([^<]+)<\/ele>/i);
      const timeMatch = body.match(/<time>([^<]+)<\/time>/i);
      const speedMatch = body.match(/<speed>([^<]+)<\/speed>/i);

      let timeSec = idx++;
      if (timeMatch) {
        const ms = Date.parse(timeMatch[1].trim());
        if (Number.isFinite(ms)) {
          if (baseTimeMs === null) baseTimeMs = ms;
          timeSec = Math.max(0, (ms - baseTimeMs) / 1000);
        }
      }

      const alt = eleMatch ? parseFloat(eleMatch[1]) : null;
      const speedMs = speedMatch ? parseFloat(speedMatch[1]) : null;

      rawPoints.push({
        time: timeSec,
        lat,
        lon,
        alt: Number.isFinite(alt) ? alt : null,
        sats: null,
        speedKmh: Number.isFinite(speedMs) ? speedMs * 3.6 : null,
        distM: null,
        format: 'gpx',
      });
    }
  }

  return normalizeTelemetryPoints(rawPoints);
}
