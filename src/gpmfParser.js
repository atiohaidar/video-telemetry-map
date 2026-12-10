/**
 * Pure-JS GoPro GPMF (gpmd) Binary KLV Parser
 * Extracts GPS5 / GPS9 telemetry from GoPro MP4 metadata tracks with zero dependencies.
 */

import { isValidCoordinate } from './telemetryParser.js';

const DEFAULT_GPS5_SCALE = [1e7, 1e7, 1e3, 1e3, 1e2];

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
  let samplePeakG = null;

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
          samplePeakG = sumG / countG;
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
  if (samplePeakG != null) {
    for (const pt of results) {
      pt.gForce = samplePeakG;
    }
  }
  return results;
}
