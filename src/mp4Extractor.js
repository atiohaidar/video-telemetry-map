/**
 * Client-side Chunked MP4 Telemetry Extractor using mp4box.js
 * Supports DJI subtitles (tx3g/subt/sbtl/text), GoPro GPMF (gpmd), and NMEA/text metadata tracks.
 * Streams File.slice() chunks (4 MB) so multi-GB 4K videos do not crash browser RAM.
 */

import { parseTelemetryText, normalizeTelemetryPoints } from './telemetryParser.js';
import { parseGpmfSample } from './gpmfParser.js';

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks
const utf8Decoder = new TextDecoder('utf-8');

/**
 * Decode a single MP4 tx3g / timed-text sample buffer into a UTF-8 string.
 * Handles the 2-byte big-endian uint16 length prefix common in tx3g samples.
 *
 * @param {Uint8Array} data
 * @returns {string}
 */
export function decodeSampleText(data) {
  if (!data || data.byteLength === 0) return '';

  if (data.byteLength >= 2) {
    try {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const len = view.getUint16(0, false); // big-endian uint16
      if (len > 0 && 2 + len <= data.byteLength) {
        const textSlice = data.subarray(2, 2 + len);
        return utf8Decoder.decode(textSlice);
      }
    } catch {
      // Fallback below
    }
  }

  return utf8Decoder.decode(data);
}

/**
 * Find the embedded telemetry track (GoPro gpmd, subtitle/timed-text, or metadata) in mp4box info.
 */
function findTelemetryTrack(info) {
  if (!info) return null;

  const allTracks = Array.isArray(info.tracks) ? info.tracks : [];

  // 1. Check for GoPro GPMF metadata track ('gpmd')
  const gpmdTrack = allTracks.find((track) => {
    const codec = (track.codec || '').toLowerCase();
    return codec.includes('gpmd');
  });
  if (gpmdTrack) {
    return { track: gpmdTrack, mode: 'gpmf' };
  }

  // 2. Check subtitleTracks (DJI tx3g, SRT-in-MP4, etc.)
  if (Array.isArray(info.subtitleTracks) && info.subtitleTracks.length > 0) {
    return { track: info.subtitleTracks[0], mode: 'text' };
  }

  // 3. Check general tracks for subtitle / timed-text / metadata codecs
  const textTrack = allTracks.find((track) => {
    const type = (track.type || '').toLowerCase();
    const codec = (track.codec || '').toLowerCase();
    const name = (track.name || '').toLowerCase();
    return (
      type === 'subtitles' ||
      type === 'subtitle' ||
      type === 'text' ||
      /tx3g|subt|sbtl|text|wvtt|stpp/.test(codec) ||
      name.includes('subtitle') ||
      name.includes('text')
    );
  });
  if (textTrack) {
    return { track: textTrack, mode: 'text' };
  }

  // 4. Fallback: generic metadata track (e.g. NMEA/JSON embedded in meta track)
  const metaTrack = allTracks.find((track) => {
    const type = (track.type || '').toLowerCase();
    return type === 'metadata' || type === 'meta';
  });
  if (metaTrack) {
    return { track: metaTrack, mode: 'text' };
  }

  return null;
}

/**
 * Extract DJI GPS telemetry from an MP4/MOV File in chunks.
 *
 * @param {File} file
 * @param {object} options
 * @param {(progress: number, message: string) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{
 *   points: Array<object>,
 *   summary: object,
 *   trackInfo: object | null,
 *   noSubtitleTrack?: boolean
 * }>}
 */
export async function extractTelemetryFromMp4(file, { onProgress, signal } = {}) {
  if (typeof window.MP4Box === 'undefined') {
    throw new Error('mp4box.js failed to load. Please check your internet connection.');
  }

  const mp4file = window.MP4Box.createFile();
  const rawPoints = [];

  let isReady = false;
  let telemetryTrack = null;
  let trackMode = 'text';
  let noSubtitleTrack = false;
  let totalSamplesSeen = 0;

  mp4file.onError = (err) => {
    console.warn('MP4Box warning/error:', err);
  };

  mp4file.onReady = (info) => {
    isReady = true;
    const found = findTelemetryTrack(info);

    if (!found) {
      noSubtitleTrack = true;
      return;
    }

    telemetryTrack = found.track;
    trackMode = found.mode;

    mp4file.setExtractionOptions(telemetryTrack.id, null, { nbSamples: 1000 });
    mp4file.start();
  };

  mp4file.onSamples = (id, _user, samples) => {
    if (!samples || samples.length === 0) return;

    for (const sample of samples) {
      if (!sample.data || !sample.timescale) continue;

      const rawTs = sample.cts != null ? sample.cts : sample.dts;
      const timestampSec = rawTs / sample.timescale;
      const durationSec = sample.duration ? sample.duration / sample.timescale : 1.0;

      if (trackMode === 'gpmf') {
        const pts = parseGpmfSample(sample.data, timestampSec, durationSec);
        for (const pt of pts) {
          rawPoints.push(pt);
        }
      } else {
        const text = decodeSampleText(sample.data);
        const pt = parseTelemetryText(text, timestampSec);
        if (pt) {
          rawPoints.push(pt);
        }
      }
      totalSamplesSeen++;
    }

    if (typeof mp4file.releaseUsedSamples === 'function') {
      mp4file.releaseUsedSamples(id, totalSamplesSeen);
    }
  };

  const fileSize = file.size;
  let offset = 0;
  let jumpedForMoov = false;
  let restartedForMdat = false;

  while (offset < fileSize) {
    if (signal?.aborted) {
      throw new DOMException('Extraction aborted', 'AbortError');
    }

    if (noSubtitleTrack) {
      break;
    }

    const end = Math.min(offset + CHUNK_SIZE, fileSize);
    const blob = file.slice(offset, end);
    const buffer = await blob.arrayBuffer();
    buffer.fileStart = offset;

    const nextOffset = mp4file.appendBuffer(buffer);

    if (noSubtitleTrack) {
      break;
    }

    if (!isReady && typeof nextOffset === 'number' && nextOffset > end && nextOffset < fileSize) {
      // moov atom is likely at the end of the file; jump to locate it
      jumpedForMoov = true;
      offset = nextOffset;
    } else if (isReady && jumpedForMoov && !restartedForMdat) {
      // moov was found after jumping; now stream from the start so mdat samples are extracted
      restartedForMdat = true;
      offset = 0;
    } else {
      offset = end;
    }

    if (onProgress) {
      const pct = Math.min(99, Math.round((offset / fileSize) * 100));
      onProgress(pct, isReady ? 'Extracting GPS telemetry...' : 'Scanning MP4 atoms...');
    }

    // Yield briefly to keep UI responsive
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  if (!noSubtitleTrack) {
    mp4file.flush();
  }

  if (onProgress) {
    onProgress(100, 'Finalizing telemetry...');
  }

  if (noSubtitleTrack || !telemetryTrack) {
    return {
      points: [],
      summary: { totalDistanceM: 0, maxAltM: null, maxSpeedKmh: null, durationSec: 0 },
      trackInfo: null,
      noSubtitleTrack: true,
    };
  }

  const normalized = normalizeTelemetryPoints(rawPoints);

  return {
    ...normalized,
    trackInfo: {
      id: telemetryTrack.id,
      codec: telemetryTrack.codec || trackMode,
      mode: trackMode,
      name: telemetryTrack.name || 'Telemetry Track',
      nbSamples: telemetryTrack.nb_samples || totalSamplesSeen,
    },
    noSubtitleTrack: false,
  };
}
