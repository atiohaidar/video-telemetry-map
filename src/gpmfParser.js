/**
 * Pure-JS GoPro GPMF (gpmd) Binary KLV Parser
 * Extracts GPS5 / GPS9 telemetry from GoPro MP4 metadata tracks with zero dependencies.
 */

import { isValidCoordinate } from './telemetryParser.js';

const DEFAULT_GPS5_SCALE = [1e7, 1e7, 1e3, 1e3, 1e2];

const SCENE_LABELS = {
  SNOW: 'Snow',
  URBA: 'Urban',
  INDO: 'Indoor',
  WATE: 'Water',
  VEGE: 'Vegetation',
  BEAC: 'Beach',
};

function readFourCC(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

function readNumericArray(view, offset, typeChar, structSize, repeat) {
  const values = [];
  const totalBytes = structSize * repeat;
  if (offset + totalBytes > view.byteLength) return values;

  if (typeChar === 'l') {
    for (let i = 0; i < totalBytes; i += 4) values.push(view.getInt32(offset + i, false));
  } else if (typeChar === 'L') {
    for (let i = 0; i < totalBytes; i += 4) values.push(view.getUint32(offset + i, false));
  } else if (typeChar === 's') {
    for (let i = 0; i < totalBytes; i += 2) values.push(view.getInt16(offset + i, false));
  } else if (typeChar === 'S') {
    for (let i = 0; i < totalBytes; i += 2) values.push(view.getUint16(offset + i, false));
  } else if (typeChar === 'f') {
    for (let i = 0; i < totalBytes; i += 4) values.push(view.getFloat32(offset + i, false));
  } else if (typeChar === 'd') {
    for (let i = 0; i < totalBytes; i += 8) values.push(view.getFloat64(offset + i, false));
  } else if (typeChar === 'b') {
    for (let i = 0; i < totalBytes; i += 1) values.push(view.getInt8(offset + i));
  } else if (typeChar === 'B') {
    for (let i = 0; i < totalBytes; i += 1) values.push(view.getUint8(offset + i));
  }
  return values;
}

/**
 * Parse a single MP4 `gpmd` sample buffer into an array of telemetry points.
 *
 * @param {Uint8Array} data
 * @param {number} sampleTimeSec
 * @param {number} sampleDurationSec
 * @returns {Array<object>}
 */
export function parseGpmfSample(data, sampleTimeSec, sampleDurationSec = 1.0) {
  if (!data || data.byteLength < 8) return [];

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const results = [];
  const meta = {
    gForce: null,
    gyroDegS: null,
    iso: null,
    shutter: null,
    colorTemp: null,
    luminance: null,
    scene: null,
  };

  function walk(start, end, ctx) {
    let offset = start;
    let localScale = ctx.scale;
    let localFix = ctx.fix;
    let localDop = ctx.dop;

    while (offset + 8 <= end) {
      const key = readFourCC(view, offset);
      const typeByte = view.getUint8(offset + 4);
      const typeChar = typeByte === 0 ? null : String.fromCharCode(typeByte);
      const structSize = view.getUint8(offset + 5);
      const repeat = view.getUint16(offset + 6, false);

      const payloadSize = structSize * repeat;
      const payloadStart = offset + 8;
      const payloadEnd = Math.min(end, payloadStart + payloadSize);
      const paddedSize = Math.ceil(payloadSize / 4) * 4;
      const nextOffset = offset + 8 + paddedSize;

      if (typeByte === 0) {
        // Nested KLV container (e.g., DEVC, STRM)
        walk(payloadStart, payloadEnd, { scale: localScale, fix: localFix, dop: localDop });
      } else if (key === 'SCAL' && payloadEnd > payloadStart) {
        const scales = readNumericArray(view, payloadStart, typeChar, structSize, repeat);
        if (scales.length > 0) {
          localScale = scales;
        }
      } else if (key === 'GPSF' && payloadSize >= 4) {
        localFix = view.getUint32(payloadStart, false);
      } else if (key === 'GPSP' && payloadSize >= 2) {
        const rawDop = view.getUint16(payloadStart, false);
        localDop = Number.isFinite(rawDop) && rawDop > 0 && rawDop < 9999 ? rawDop / 100 : null;
      } else if (key === 'ACCL' && structSize >= 6 && repeat > 0) {
        const sc = localScale && localScale.length > 0 ? localScale[0] : 418;
        const scaleVal = sc || 418;
        let sumG = 0;
        let countG = 0;
        for (let i = 0; i < repeat; i++) {
          const rowOff = payloadStart + i * structSize;
          if (rowOff + 6 > payloadEnd) break;
          const ax = view.getInt16(rowOff, false) / scaleVal;
          const ay = view.getInt16(rowOff + 2, false) / scaleVal;
          const az = view.getInt16(rowOff + 4, false) / scaleVal;
          const g = Math.hypot(ax, ay, az) / 9.80665;
          if (Number.isFinite(g) && g < 30) {
            sumG += g;
            countG++;
          }
        }
        if (countG > 0) {
          meta.gForce = sumG / countG;
        }
      } else if (key === 'GYRO' && structSize >= 6 && repeat > 0) {
        const sc = localScale && localScale.length > 0 ? localScale[0] : 1878;
        const scaleVal = sc || 1878;
        let sumRadS = 0;
        let countGyro = 0;
        for (let i = 0; i < repeat; i++) {
          const rowOff = payloadStart + i * structSize;
          if (rowOff + 6 > payloadEnd) break;
          const gx = view.getInt16(rowOff, false) / scaleVal;
          const gy = view.getInt16(rowOff + 2, false) / scaleVal;
          const gz = view.getInt16(rowOff + 4, false) / scaleVal;
          const mag = Math.hypot(gx, gy, gz);
          if (Number.isFinite(mag) && mag < 100) {
            sumRadS += mag;
            countGyro++;
          }
        }
        if (countGyro > 0) {
          meta.gyroDegS = (sumRadS / countGyro) * (180 / Math.PI);
        }
      } else if (key === 'ISOE' && payloadSize >= 4) {
        const isoVal = view.getUint32(payloadStart, false);
        if (isoVal > 0 && isoVal < 100000) meta.iso = isoVal;
      } else if (key === 'SHUT' && payloadSize >= 4) {
        const sec = view.getFloat32(payloadStart, false);
        if (Number.isFinite(sec) && sec > 0 && sec < 60) {
          meta.shutter = sec < 0.5 ? `1/${Math.round(1 / sec)}s` : `${sec.toFixed(2)}s`;
        }
      } else if (key === 'WBAL' && payloadSize >= 2) {
        const kelvin = view.getUint16(payloadStart, false);
        if (kelvin >= 1500 && kelvin <= 20000) meta.colorTemp = `${kelvin}K`;
      } else if (key === 'YAVG' && payloadSize >= 1) {
        meta.luminance = view.getUint8(payloadStart);
      } else if (key === 'SCEN' && structSize >= 8 && repeat > 0) {
        let bestTag = null;
        let bestProb = 0;
        for (let i = 0; i < repeat; i++) {
          const rowOff = payloadStart + i * structSize;
          if (rowOff + 8 > payloadEnd) break;
          const tag = readFourCC(view, rowOff);
          const prob = view.getFloat32(rowOff + 4, false);
          if (prob > bestProb) {
            bestProb = prob;
            bestTag = tag;
          }
        }
        if (bestTag && bestProb >= 0.25) {
          const label = SCENE_LABELS[bestTag] || bestTag;
          meta.scene = `${label} (${Math.round(bestProb * 100)}%)`;
        }
      } else if (key === 'GPS5' && structSize >= 20 && repeat > 0) {
        const s = localScale && localScale.length >= 5 ? localScale : DEFAULT_GPS5_SCALE;
        const dur = Number.isFinite(sampleDurationSec) && sampleDurationSec > 0 ? sampleDurationSec : 1.0;

        for (let i = 0; i < repeat; i++) {
          const rowOff = payloadStart + i * structSize;
          if (rowOff + 20 > payloadEnd) break;

          const lat = view.getInt32(rowOff, false) / (s[0] || 1e7);
          const lon = view.getInt32(rowOff + 4, false) / (s[1] || 1e7);
          const alt = view.getInt32(rowOff + 8, false) / (s[2] || 1e3);
          const speed2dMs = view.getInt32(rowOff + 12, false) / (s[3] || 1e3);

          if (!isValidCoordinate(lat, lon)) continue;
          if (localFix === 0) continue;

          const t = sampleTimeSec + (repeat > 1 ? (i / repeat) * dur : 0);
          results.push({
            time: t,
            lat,
            lon,
            alt: Number.isFinite(alt) ? alt : null,
            sats: null,
            speedKmh: Number.isFinite(speed2dMs) ? Math.abs(speed2dMs) * 3.6 : null,
            gpsDop: localDop,
            gForce: null,
            distM: null,
            format: 'gopro-gps5',
          });
        }
      } else if (key === 'GPS9' && structSize >= 32 && repeat > 0) {
        const s = localScale && localScale.length >= 5 ? localScale : DEFAULT_GPS5_SCALE;
        const dur = Number.isFinite(sampleDurationSec) && sampleDurationSec > 0 ? sampleDurationSec : 1.0;

        for (let i = 0; i < repeat; i++) {
          const rowOff = payloadStart + i * structSize;
          if (rowOff + 32 > payloadEnd) break;

          const lat = view.getInt32(rowOff, false) / (s[0] || 1e7);
          const lon = view.getInt32(rowOff + 4, false) / (s[1] || 1e7);
          const alt = view.getInt32(rowOff + 8, false) / (s[2] || 1e3);
          const speed2dMs = view.getInt32(rowOff + 12, false) / (s[3] || 1e3);
          const fix = structSize === 32 ? view.getUint16(rowOff + 30, false) : view.getInt32(rowOff + 32, false);

          if (!isValidCoordinate(lat, lon)) continue;
          if (fix === 0) continue;

          const t = sampleTimeSec + (repeat > 1 ? (i / repeat) * dur : 0);
          results.push({
            time: t,
            lat,
            lon,
            alt: Number.isFinite(alt) ? alt : null,
            sats: null,
            speedKmh: Number.isFinite(speed2dMs) ? Math.abs(speed2dMs) * 3.6 : null,
            gpsDop: localDop,
            gForce: null,
            distM: null,
            format: 'gopro-gps9',
          });
        }
      }

      if (nextOffset <= offset) break;
      offset = nextOffset;
    }
  }

  walk(0, view.byteLength, { scale: null, fix: null, dop: null });

  const hasAnyMeta =
    meta.gForce != null ||
    meta.gyroDegS != null ||
    meta.iso != null ||
    meta.shutter != null ||
    meta.colorTemp != null ||
    meta.luminance != null ||
    meta.scene != null;

  if (results.length > 0) {
    for (const pt of results) {
      Object.assign(pt, meta);
    }
  } else if (hasAnyMeta) {
    results.push({
      time: Number.isFinite(sampleTimeSec) && sampleTimeSec >= 0 ? sampleTimeSec : 0,
      lat: null,
      lon: null,
      alt: null,
      sats: null,
      speedKmh: null,
      gpsDop: null,
      distM: null,
      format: 'gopro-sensor',
      ...meta,
    });
  }
  return results;
}
