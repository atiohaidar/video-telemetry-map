/**
 * Main Application Controller
 */

import { extractTelemetryFromMp4 } from './mp4Extractor.js';
import { parseSrtContent, parseGpxContent } from './telemetryParser.js';
import { FlightMapSync, formatTimestamp } from './mapSync.js';

// DOM Elements
const videoInput = document.getElementById('videoInput');
const srtInput = document.getElementById('srtInput');
const videoPlayer = document.getElementById('videoPlayer');
const emptyState = document.getElementById('emptyState');

const dropZone = document.getElementById('dropZone');
const dropOverlay = document.getElementById('dropOverlay');

const statusPill = document.getElementById('statusPill');
const statusText = document.getElementById('statusText');
const progressBarTrack = document.getElementById('progressBarTrack');
const progressBarFill = document.getElementById('progressBarFill');

const alertBanner = document.getElementById('alertBanner');
const alertTitle = document.getElementById('alertTitle');
const alertMessage = document.getElementById('alertMessage');

const trackMeta = document.getElementById('trackMeta');
const hudLat = document.getElementById('hudLat');
const hudLon = document.getElementById('hudLon');
const hudAlt = document.getElementById('hudAlt');
const hudSpeed = document.getElementById('hudSpeed');
const hudHeading = document.getElementById('hudHeading');
const hudSats = document.getElementById('hudSats');
const hudTime = document.getElementById('hudTime');

const btnFollow = document.getElementById('btnFollow');
const btnFitBounds = document.getElementById('btnFitBounds');
const mapLayerSelect = document.getElementById('mapLayerSelect');
const routeColorSelect = document.getElementById('routeColorSelect');
const routeSummary = document.getElementById('routeSummary');
const sumPoints = document.getElementById('sumPoints');
const sumMaxAlt = document.getElementById('sumMaxAlt');
const sumMaxSpeed = document.getElementById('sumMaxSpeed');
const sumDistance = document.getElementById('sumDistance');
const sumPace = document.getElementById('sumPace');

let currentObjectUrl = null;
let currentAbortController = null;

// Initialize Map & Video Sync
const mapSync = new FlightMapSync({
  mapElementId: 'map',
  videoElement: videoPlayer,
  onTelemetryUpdate: updateHud,
});

// UI Helpers
function setStatus(state, message) {
  statusPill.className = `status-pill status-${state}`;
  statusText.textContent = message;
}

function setProgress(percent) {
  if (percent === null) {
    progressBarTrack.classList.add('hidden');
    progressBarFill.style.width = '0%';
    return;
  }
  progressBarTrack.classList.remove('hidden');
  progressBarFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

function showAlert(title, message) {
  alertTitle.textContent = title;
  alertMessage.textContent = message;
  alertBanner.classList.remove('hidden');
}

function hideAlert() {
  alertBanner.classList.add('hidden');
}

function resetHud() {
  hudLat.textContent = '—';
  hudLon.textContent = '—';
  hudAlt.textContent = '—';
  hudSpeed.textContent = '—';
  hudHeading.textContent = '—';
  hudSats.textContent = '—';
  hudTime.textContent = '00:00.0';
  trackMeta.textContent = 'No telemetry loaded';
  routeSummary.classList.add('hidden');
  btnFitBounds.disabled = true;
}

function formatCompass(deg) {
  if (!Number.isFinite(deg)) return '—';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return `${Math.round(deg)}° ${dirs[idx]}`;
}

function updateHud(pt) {
  if (!pt) return;
  hudLat.textContent = pt.lat.toFixed(6);
  hudLon.textContent = pt.lon.toFixed(6);
  hudAlt.textContent = pt.alt !== null ? `${pt.alt.toFixed(1)} m` : '—';
  hudSpeed.textContent = pt.speedKmh !== null ? `${pt.speedKmh.toFixed(1)} km/h` : '—';
  hudHeading.textContent = pt.headingDeg != null ? formatCompass(pt.headingDeg) : '—';
  hudSats.textContent = pt.sats !== null ? String(pt.sats) : '—';
  hudTime.textContent = formatTimestamp(pt.time);
}

function applyTelemetryResult(points, summary, sourceLabel) {
  if (!points || points.length === 0) {
    mapSync.clearRoute();
    resetHud();
    setStatus('warn', 'No valid GPS coordinates found');
    showAlert(
      'No valid GPS coordinates found',
      'A subtitle track or SRT was read, but no valid non-zero GPS coordinates could be parsed. You can try loading a different .SRT file.'
    );
    return;
  }

  hideAlert();
  const routeStats = mapSync.setRoute(points, summary);

  btnFitBounds.disabled = false;
  trackMeta.textContent = `${sourceLabel} • ${points.length.toLocaleString()} pts`;

  sumPoints.textContent = points.length.toLocaleString();
  sumMaxAlt.textContent = summary.maxAltM !== null ? `${summary.maxAltM.toFixed(1)} m` : '—';
  sumMaxSpeed.textContent = summary.maxSpeedKmh !== null ? `${summary.maxSpeedKmh.toFixed(1)} km/h` : '—';
  sumDistance.textContent =
    summary.totalDistanceM >= 1000
      ? `${(summary.totalDistanceM / 1000).toFixed(2)} km`
      : `${Math.round(summary.totalDistanceM)} m`;
  sumPace.textContent = `Dots ${routeStats.dotIntervalSec}s • ${routeStats.dwellCount} hover`;
  routeSummary.classList.remove('hidden');

  setStatus('ready', `Loaded ${points.length.toLocaleString()} GPS points`);
}

// Handle Video File (.MP4 / .MOV)
async function handleVideoFile(file) {
  if (!file) return;

  if (currentAbortController) {
    currentAbortController.abort();
  }
  currentAbortController = new AbortController();

  // Revoke previous object URL to avoid memory leaks
  if (currentObjectUrl) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }

  hideAlert();
  mapSync.clearRoute();
  resetHud();

  currentObjectUrl = URL.createObjectURL(file);
  videoPlayer.src = currentObjectUrl;
  videoPlayer.classList.remove('hidden');
  emptyState.classList.add('hidden');

  const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
  setStatus('working', `Parsing ${file.name} (${sizeMb} MB)...`);
  setProgress(1);

  try {
    const result = await extractTelemetryFromMp4(file, {
      signal: currentAbortController.signal,
      onProgress: (pct, msg) => {
        setProgress(pct);
        setStatus('working', `${msg} (${pct}%)`);
      },
    });

    setProgress(null);

    if (result.noSubtitleTrack) {
      setStatus('warn', 'No embedded GPS track found');
      showAlert(
        'No embedded GPS/telemetry track found',
        'Camera GPS or DJI "Video Caption" may have been disabled during recording. You can load a companion .SRT or .GPX file manually.'
      );
      return;
    }

    const codecLabel = result.trackInfo?.codec ? `MP4 (${result.trackInfo.codec})` : 'MP4';
    applyTelemetryResult(result.points, result.summary, codecLabel);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error(err);
    setProgress(null);
    setStatus('error', 'Failed to parse MP4');
    showAlert(
      'MP4 Telemetry Extraction Error',
      err.message || 'Could not parse the MP4 container. Try loading a companion .SRT file instead.'
    );
  }
}

// Handle .SRT or .GPX Sidecar File
async function handleSidecarFile(file) {
  if (!file) return;

  hideAlert();
  setStatus('working', `Parsing ${file.name}...`);

  try {
    const text = await file.text();
    const isGpx = /\.gpx$/i.test(file.name) || text.trimStart().startsWith('<');
    const { points, summary } = isGpx ? parseGpxContent(text) : parseSrtContent(text);
    const label = isGpx ? `GPX (${file.name})` : `SRT (${file.name})`;
    applyTelemetryResult(points, summary, label);
  } catch (err) {
    console.error(err);
    setStatus('error', 'Failed to read telemetry file');
    showAlert('Telemetry Read Error', err.message || 'Could not read the selected .SRT or .GPX file.');
  }
}

// File Input Listeners
videoInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleVideoFile(file);
  e.target.value = '';
});

srtInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) handleSidecarFile(file);
  e.target.value = '';
});

// Drag & Drop Support
let dragCounter = 0;

window.addEventListener('dragover', (e) => {
  e.preventDefault();
});

window.addEventListener('drop', (e) => {
  e.preventDefault();
});

dropZone.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragCounter++;
  dropOverlay.classList.remove('hidden');
});

dropZone.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) {
    dropOverlay.classList.add('hidden');
  }
});

dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dragCounter = 0;
  dropOverlay.classList.add('hidden');

  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;

  // Allow dropping both an MP4 and an SRT/GPX together, or one at a time
  const videoFile = files.find((f) => /\.(mp4|mov)$/i.test(f.name) || f.type.startsWith('video/'));
  const sidecarFile = files.find((f) => /\.(srt|gpx)$/i.test(f.name));

  if (videoFile && sidecarFile) {
    handleVideoFile(videoFile).then(() => handleSidecarFile(sidecarFile));
  } else if (videoFile) {
    handleVideoFile(videoFile);
  } else if (sidecarFile) {
    handleSidecarFile(sidecarFile);
  } else {
    setStatus('warn', 'Unsupported file type');
    showAlert('Unsupported file', 'Please drop an .MP4/.MOV video file or an .SRT / .GPX telemetry file.');
  }
});

// Map Controls
btnFollow.addEventListener('click', () => {
  const next = !mapSync.followDrone;
  mapSync.setFollowDrone(next);
  btnFollow.classList.toggle('active', next);
  btnFollow.textContent = `Follow Drone: ${next ? 'ON' : 'OFF'}`;
});

btnFitBounds.addEventListener('click', () => {
  mapSync.fitBounds();
});

mapLayerSelect.addEventListener('change', (e) => {
  mapSync.setBaseLayer(e.target.value);
});

routeColorSelect.addEventListener('change', (e) => {
  mapSync.setRouteColorMode(e.target.value);
});
