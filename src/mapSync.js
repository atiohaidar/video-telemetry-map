/**
 * Leaflet Map & Smooth Video-Telemetry Synchronization
 */

import { detectDwellZones } from './telemetryParser.js';

function lerpColorRgb(c1, c2, t) {
  const r = Math.round(c1[0] + (c2[0] - c1[0]) * t);
  const g = Math.round(c1[1] + (c2[1] - c1[1]) * t);
  const b = Math.round(c1[2] + (c2[2] - c1[2]) * t);
  return `rgb(${r},${g},${b})`;
}

function getSpeedColor(speedKmh, maxSpeedKmh) {
  if (speedKmh == null || !maxSpeedKmh || maxSpeedKmh <= 0) return '#38bdf8';
  const ratio = Math.max(0, Math.min(1, speedKmh / maxSpeedKmh));
  // Blue -> Green -> Amber -> Red
  if (ratio < 0.35) return lerpColorRgb([59, 130, 246], [34, 197, 94], ratio / 0.35);
  if (ratio < 0.7) return lerpColorRgb([34, 197, 94], [245, 158, 11], (ratio - 0.35) / 0.35);
  return lerpColorRgb([245, 158, 11], [239, 68, 68], (ratio - 0.7) / 0.3);
}

function getTimeColor(ratio) {
  const r = Math.max(0, Math.min(1, ratio));
  // Green -> Cyan -> Purple
  if (r < 0.5) return lerpColorRgb([34, 197, 94], [56, 189, 248], r / 0.5);
  return lerpColorRgb([56, 189, 248], [168, 85, 247], (r - 0.5) / 0.5);
}

function chooseDotIntervalSec(durationSec) {
  const niceIntervals = [1, 2, 5, 10, 15, 30, 60, 120];
  for (const iv of niceIntervals) {
    if (durationSec / iv <= 100) return iv;
  }
  return Math.max(60, Math.ceil(durationSec / 100));
}

const EARTH_RADIUS_M = 6371000;

function projectPointMeters(lat, lon, distM, bearingDeg) {
  const brg = (bearingDeg * Math.PI) / 180;
  const latRad = (lat * Math.PI) / 180;
  const dLat = (distM * Math.cos(brg)) / EARTH_RADIUS_M;
  const dLon = (distM * Math.sin(brg)) / (EARTH_RADIUS_M * Math.cos(latRad));
  return [lat + (dLat * 180) / Math.PI, lon + (dLon * 180) / Math.PI];
}

/**
 * Project a 16:9 camera's 4 corners and center sightline onto the ground plane.
 */
export function computeGroundFootprint({ lat, lon, altM, headingDeg, hfovDeg, tiltDeg }) {
  const effAlt = altM != null && altM > 1.5 ? altM : 30;
  const maxDist = Math.min(600, effAlt * 12);

  const halfH = (hfovDeg * Math.PI) / 360;
  const vfovRad = 2 * Math.atan(Math.tan(halfH) * (9 / 16));
  const halfV = vfovRad / 2;
  const tiltRad = (tiltDeg * Math.PI) / 180;

  const projectRay = (yawOffRad, pitchRad) => {
    // Clamp pitch below -4 deg so rays near horizon don't shoot to infinity
    const clampedPitch = Math.min((-4 * Math.PI) / 180, pitchRad);
    const forwardDist = Math.max(0.5, Math.min(maxDist, effAlt / Math.tan(-clampedPitch)));
    const lateralDist = forwardDist * Math.tan(yawOffRad);
    const range = Math.min(maxDist, Math.hypot(forwardDist, lateralDist));
    const bearing = headingDeg + (Math.atan2(lateralDist, forwardDist) * 180) / Math.PI;
    return projectPointMeters(lat, lon, range, bearing);
  };

  const corners = [
    projectRay(-halfH, tiltRad + halfV), // top-left (far left)
    projectRay(halfH, tiltRad + halfV),  // top-right (far right)
    projectRay(halfH, tiltRad - halfV),  // bottom-right (near right)
    projectRay(-halfH, tiltRad - halfV), // bottom-left (near left)
  ];
  const center = projectRay(0, tiltRad);

  return { corners, center };
}

export class FlightMapSync {
  /**
   * @param {object} options
   * @param {string} options.mapElementId
   * @param {HTMLVideoElement} options.videoElement
   * @param {(telemetry: object) => void} options.onTelemetryUpdate
   */
  constructor({ mapElementId, videoElement, onTelemetryUpdate }) {
    this.video = videoElement;
    this.onTelemetryUpdate = onTelemetryUpdate;

    this.points = [];
    this.summary = null;
    this.dwellMarkers = [];
    this.hasRealHeading = false;
    this.showEstimatedHeading = false;
    this.followDrone = true;
    this.routeColorMode = 'solid';
    this.projectionEnabled = true;
    this.projectionHfovDeg = 82; // 'auto' uses point.hfovDeg when available
    this.projectionUseAuto = true;
    this.projectionTiltDeg = -35;
    this.footprintPolygon = null;
    this.sightLine = null;
    this.reticleMarker = null;
    this.accuracyCircle = null;
    this.homeMarker = null;
    this.rafId = null;

    // Initialize Leaflet Map
    this.map = L.map(mapElementId, {
      center: [-2.5, 118.0],
      zoom: 5,
      zoomControl: true,
    });

    this.baseLayers = {
      osm: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxNativeZoom: 19,
        maxZoom: 21,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }),
      satellite: L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          maxNativeZoom: 18,
          maxZoom: 21,
          attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics',
        }
      ),
      hybrid: L.layerGroup([
        L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          {
            maxNativeZoom: 18,
            maxZoom: 21,
            attribution: 'Tiles &copy; Esri',
          }
        ),
        L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
          {
            maxNativeZoom: 18,
            maxZoom: 21,
          }
        ),
      ]),
      topo: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
        maxNativeZoom: 17,
        maxZoom: 21,
        attribution: 'Map data: &copy; OpenStreetMap, SRTM | Style: &copy; OpenTopoMap',
      }),
    };

    this.activeBaseLayerKey = 'osm';
    this.baseLayers.osm.addTo(this.map);

    this.routeLayerGroup = L.layerGroup().addTo(this.map);
    this.polyline = null;
    this.droneMarker = null;

    this._bindVideoEvents();
  }

  _bindVideoEvents() {
    this._onPlay = () => this._startRafLoop();
    this._onPauseOrEnd = () => {
      this._stopRafLoop();
      this.syncAtTime(this.video.currentTime || 0);
    };
    this._onSeekOrUpdate = () => {
      this.syncAtTime(this.video.currentTime || 0);
    };

    this.video.addEventListener('play', this._onPlay);
    this.video.addEventListener('pause', this._onPauseOrEnd);
    this.video.addEventListener('ended', this._onPauseOrEnd);
    this.video.addEventListener('timeupdate', this._onSeekOrUpdate);
    this.video.addEventListener('seeked', this._onSeekOrUpdate);
  }

  _startRafLoop() {
    this._stopRafLoop();
    const tick = () => {
      if (!this.video.paused && !this.video.ended) {
        this.syncAtTime(this.video.currentTime || 0);
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _stopRafLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setFollowDrone(enabled) {
    this.followDrone = Boolean(enabled);
  }

  isHeadingActive() {
    return this.hasRealHeading || this.showEstimatedHeading;
  }

  setShowEstimatedHeading(enabled) {
    this.showEstimatedHeading = Boolean(enabled);
    if (this.points.length > 0) {
      this.syncAtTime(this.video.currentTime || 0);
    }
  }

  setBaseLayer(key) {
    const nextLayer = this.baseLayers[key];
    if (!nextLayer || key === this.activeBaseLayerKey) return;
    const prevLayer = this.baseLayers[this.activeBaseLayerKey];
    if (prevLayer && this.map.hasLayer(prevLayer)) {
      this.map.removeLayer(prevLayer);
    }
    nextLayer.addTo(this.map);
    this.activeBaseLayerKey = key;
  }

  setRouteColorMode(mode) {
    this.routeColorMode = mode || 'solid';
    if (this.points.length > 0) {
      this._renderRouteLayers(false);
    }
  }

  setProjectionSettings({ enabled, hfovDeg, useAuto, tiltDeg }) {
    if (enabled !== undefined) this.projectionEnabled = Boolean(enabled);
    if (useAuto !== undefined) this.projectionUseAuto = Boolean(useAuto);
    if (hfovDeg !== undefined && Number.isFinite(hfovDeg)) this.projectionHfovDeg = hfovDeg;
    if (tiltDeg !== undefined && Number.isFinite(tiltDeg)) this.projectionTiltDeg = tiltDeg;

    if (this.points.length > 0) {
      this.syncAtTime(this.video.currentTime || 0);
    }
  }

  fitBounds() {
    if (this.polyline) {
      const bounds = this.polyline.getBounds();
      if (bounds.isValid()) {
        this.map.fitBounds(bounds, { padding: [36, 36], maxZoom: 18 });
      }
    }
  }

  clearRoute() {
    this._stopRafLoop();
    this.points = [];
    this.summary = null;
    this.dwellMarkers = [];
    this.routeLayerGroup.clearLayers();
    this.polyline = null;
    this.droneMarker = null;
    this.footprintPolygon = null;
    this.sightLine = null;
    this.reticleMarker = null;
    this.accuracyCircle = null;
    this.homeMarker = null;
  }

  /**
   * Load telemetry points onto the map, draw polyline, time-spaced markers, dwell bubbles, and live drone marker.
   *
   * @param {Array<object>} points
   * @param {object} [summary]
   * @returns {{ dotIntervalSec: number, dwellCount: number }}
   */
  setRoute(points, summary = null) {
    this.clearRoute();
    if (!Array.isArray(points) || points.length === 0) {
      return { dotIntervalSec: 0, dwellCount: 0 };
    }

    this.points = points;
    this.summary = summary;
    this.hasRealHeading = Boolean(summary?.hasRealHeading);
    return this._renderRouteLayers(true);
  }

  _renderRouteLayers(shouldFitBounds) {
    this.routeLayerGroup.clearLayers();
    this.polyline = null;
    this.droneMarker = null;
    this.footprintPolygon = null;
    this.sightLine = null;
    this.reticleMarker = null;
    this.accuracyCircle = null;
    this.homeMarker = null;
    this.dwellMarkers = [];

    const points = this.points;
    if (points.length === 0) return { dotIntervalSec: 0, dwellCount: 0 };

    const latLngs = points.map((p) => [p.lat, p.lon]);

    // Invisible/base polyline for bounds calculation
    this.polyline = L.polyline(latLngs, {
      color: '#38bdf8',
      weight: 3.5,
      opacity: this.routeColorMode === 'solid' ? 0.85 : 0,
      smoothFactor: 1.2,
    }).addTo(this.routeLayerGroup);

    // Colored segments when mode is 'time' or 'speed'
    if (this.routeColorMode !== 'solid' && points.length > 1) {
      const startTime = points[0].time;
      const totalDur = Math.max(0.001, points[points.length - 1].time - startTime);
      const maxSpeed = this.summary?.maxSpeedKmh || Math.max(...points.map((p) => p.speedKmh || 0));
      const hasSpeed = points.some((p) => p.speedKmh != null);

      // Downsample segments if huge so SVG stays fast
      const segStep = Math.max(1, Math.floor(points.length / 400));
      for (let i = 0; i < points.length - 1; i += segStep) {
        const nextIdx = Math.min(points.length - 1, i + segStep);
        const a = points[i];
        const b = points[nextIdx];
        let color = '#38bdf8';

        if (this.routeColorMode === 'speed' && hasSpeed) {
          const avgSpd = ((a.speedKmh ?? 0) + (b.speedKmh ?? 0)) / 2;
          color = getSpeedColor(avgSpd, maxSpeed);
        } else if (this.routeColorMode === 'time') {
          const ratio = (a.time - startTime) / totalDur;
          color = getTimeColor(ratio);
        }

        L.polyline(
          [
            [a.lat, a.lon],
            [b.lat, b.lon],
          ],
          { color, weight: 4, opacity: 0.9 }
        ).addTo(this.routeLayerGroup);
      }
    }

    // 1. Hover / Dwell Bubbles with Radial Progress Fill (stayed within 2.5m for >= 3s)
    const dwells = detectDwellZones(points, 2.5, 3.0);
    const pieRadius = 9;
    const circumference = 2 * Math.PI * pieRadius;

    for (const d of dwells) {
      const size = Math.round(Math.min(44, 22 + Math.sqrt(d.durationSec) * 4.4));
      const dwellIcon = L.divIcon({
        className: 'dwell-marker-icon',
        html: `
          <div class="dwell-wrap" style="width:${size}px;height:${size}px;">
            <svg viewBox="0 0 40 40" width="${size}" height="${size}">
              <circle cx="20" cy="20" r="18" fill="rgba(245, 158, 11, 0.12)" stroke="#f59e0b" stroke-width="2" />
              <circle
                class="dwell-pie-arc"
                cx="20"
                cy="20"
                r="${pieRadius}"
                fill="none"
                stroke="rgba(245, 158, 11, 0.52)"
                stroke-width="18"
                stroke-dasharray="${circumference.toFixed(2)}"
                stroke-dashoffset="${circumference.toFixed(2)}"
                transform="rotate(-90 20 20)"
              />
            </svg>
          </div>
        `,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });

      const dwellMarker = L.marker([d.lat, d.lon], {
        icon: dwellIcon,
        zIndexOffset: 500,
      }).addTo(this.routeLayerGroup);

      dwellMarker.bindTooltip(
        `Hover / Stayed ${d.durationSec.toFixed(1)}s (${formatTimestamp(d.startTime)} → ${formatTimestamp(d.endTime)})`,
        { direction: 'top', offset: [0, -(size / 2 + 2)] }
      );

      dwellMarker.on('click', () => {
        if (this.video) {
          this.video.currentTime = d.startTime;
          this.video.play().catch(() => {});
        }
      });

      this.dwellMarkers.push({ dwell: d, marker: dwellMarker, circumference });
    }

    // 2. Time-Spaced Clickable Dots (fixed time interval so fast = wide gaps, slow = tight clusters)
    const startT = points[0].time;
    const endT = points[points.length - 1].time;
    const durationSec = Math.max(0, endT - startT);
    const dotIntervalSec = durationSec > 0 ? chooseDotIntervalSec(durationSec) : 1;

    this._addClickableMarker(points[0], true, false);
    if (durationSec > 0) {
      for (let t = startT + dotIntervalSec; t < endT - 0.25; t += dotIntervalSec) {
        const pt = this.interpolateAt(t);
        if (pt) this._addClickableMarker(pt, false, false);
      }
    }
    if (points.length > 1) {
      this._addClickableMarker(points[points.length - 1], false, true);
    }

    // Live moving drone/camera marker with directional FOV cone
    const first = points[0];
    const initialHeading = first.headingDeg ?? 0;
    const droneIcon = L.divIcon({
      className: 'drone-marker-icon',
      html: `
        <div class="drone-dot-wrap">
          <div class="drone-pulse"></div>
          <div class="drone-heading-rotor" style="transform: rotate(${initialHeading}deg)">
            <svg class="drone-fov-svg" width="64" height="64" viewBox="0 0 64 64">
              <defs>
                <linearGradient id="fovGrad" x1="0" y1="1" x2="0" y2="0">
                  <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.55" />
                  <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02" />
                </linearGradient>
              </defs>
              <!-- Translucent camera FOV cone pointing North (0 deg) -->
              <path d="M32 32 L16 6 A28 28 0 0 1 48 6 Z" fill="url(#fovGrad)" />
              <!-- Direction arrow tip -->
              <polygon points="32,16 27,25 32,22 37,25" fill="#ffffff" stroke="#0284c7" stroke-width="1" />
            </svg>
          </div>
          <div class="drone-core"></div>
        </div>
      `,
      iconSize: [64, 64],
      iconAnchor: [32, 32],
    });

    this.droneMarker = L.marker([first.lat, first.lon], {
      icon: droneIcon,
      zIndexOffset: 1000,
    }).addTo(this.routeLayerGroup);

    // Ground Footprint Polygon + Sightline + Center Reticle
    this.footprintPolygon = L.polygon([], {
      color: '#38bdf8',
      weight: 1.5,
      dashArray: '5, 5',
      fillColor: '#38bdf8',
      fillOpacity: 0.12,
      interactive: false,
    }).addTo(this.routeLayerGroup);

    this.sightLine = L.polyline([], {
      color: '#7dd3fc',
      weight: 1.5,
      dashArray: '3, 5',
      opacity: 0.7,
      interactive: false,
    }).addTo(this.routeLayerGroup);

    this.reticleMarker = L.circleMarker([first.lat, first.lon], {
      radius: 3.5,
      color: '#ffffff',
      weight: 1.5,
      fillColor: '#38bdf8',
      fillOpacity: 0.9,
      interactive: false,
    }).addTo(this.routeLayerGroup);

    // GoPro GPS Accuracy Ring (shown only when GPSP DOP is present)
    this.accuracyCircle = L.circle([first.lat, first.lon], {
      radius: 0,
      color: '#38bdf8',
      weight: 1,
      opacity: 0,
      fillColor: '#38bdf8',
      fillOpacity: 0,
      interactive: false,
    }).addTo(this.routeLayerGroup);

    // Home Point ('H') marker when Distance-from-Home ('D') is present in telemetry
    if (this.summary?.maxDistHomeM != null) {
      let homePt = first;
      for (const p of points) {
        if (p.distM != null && (homePt.distM == null || p.distM < homePt.distM)) {
          homePt = p;
        }
      }
      const homeIcon = L.divIcon({
        className: 'home-marker-icon',
        html: '<div class="home-badge" title="Home / Takeoff">H</div>',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      });
      this.homeMarker = L.marker([homePt.lat, homePt.lon], {
        icon: homeIcon,
        zIndexOffset: 600,
      })
        .bindTooltip(`Home / Takeoff (D = ${(homePt.distM ?? 0).toFixed(1)}m)`, { direction: 'top' })
        .addTo(this.routeLayerGroup);
    }

    if (shouldFitBounds) {
      this.fitBounds();
    }
    this.syncAtTime(this.video.currentTime || 0);
    return { dotIntervalSec, dwellCount: dwells.length, hasRealHeading: this.hasRealHeading };
  }

  _addClickableMarker(pt, isStart = false, isEnd = false) {
    const marker = L.circleMarker([pt.lat, pt.lon], {
      radius: isStart || isEnd ? 5.5 : 4,
      color: isStart ? '#22c55e' : isEnd ? '#ef4444' : '#7dd3fc',
      weight: 1.5,
      fillColor: isStart ? '#22c55e' : isEnd ? '#ef4444' : '#0284c7',
      fillOpacity: 0.85,
    }).addTo(this.routeLayerGroup);

    const timeLabel = formatTimestamp(pt.time);
    const altLabel = pt.alt !== null ? `${pt.alt.toFixed(1)} m` : '—';
    marker.bindTooltip(`t = ${timeLabel} • Alt: ${altLabel}`, {
      direction: 'top',
      offset: [0, -6],
    });

    marker.on('click', () => {
      if (this.video && Number.isFinite(pt.time)) {
        this.video.currentTime = pt.time;
        this.video.play().catch(() => {
          // Ignore autoplay restriction if video isn't ready
        });
      }
    });
  }

  /**
   * Binary search + linear interpolation of telemetry at `timeSec`.
   */
  interpolateAt(timeSec) {
    const pts = this.points;
    if (pts.length === 0) return null;
    if (pts.length === 1 || timeSec <= pts[0].time) {
      return { ...pts[0], time: timeSec };
    }
    const last = pts[pts.length - 1];
    if (timeSec >= last.time) {
      return { ...last, time: timeSec };
    }

    // Binary search for largest index `lo` with pts[lo].time <= timeSec
    let lo = 0;
    let hi = pts.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].time <= timeSec) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const a = pts[lo];
    const b = pts[hi];
    const span = b.time - a.time;
    const t = span > 1e-6 ? Math.max(0, Math.min(1, (timeSec - a.time) / span)) : 0;

    const lerp = (v1, v2) => {
      if (v1 === null && v2 === null) return null;
      if (v1 === null) return v2;
      if (v2 === null) return v1;
      return v1 + (v2 - v1) * t;
    };

    const lerpAngle = (a1, a2) => {
      if (a1 == null && a2 == null) return null;
      if (a1 == null) return a2;
      if (a2 == null) return a1;
      const diff = ((((a2 - a1) % 360) + 540) % 360) - 180;
      return (a1 + diff * t + 360) % 360;
    };

    return {
      time: timeSec,
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
      alt: lerp(a.alt, b.alt),
      speedKmh: lerp(a.speedKmh, b.speedKmh),
      vSpeedMs: lerp(a.vSpeedMs ?? null, b.vSpeedMs ?? null),
      distM: lerp(a.distM ?? null, b.distM ?? null),
      gForce: lerp(a.gForce ?? null, b.gForce ?? null),
      gpsDop: lerp(a.gpsDop ?? null, b.gpsDop ?? null),
      headingDeg: lerpAngle(a.headingDeg, b.headingDeg),
      headingSource: a.headingSource || b.headingSource || null,
      hfovDeg: lerp(a.hfovDeg ?? null, b.hfovDeg ?? null),
      aperture: t < 0.5 ? a.aperture : b.aperture,
      shutter: t < 0.5 ? a.shutter : b.shutter,
      iso: t < 0.5 ? a.iso : b.iso,
      ev: t < 0.5 ? a.ev : b.ev,
      colorTemp: t < 0.5 ? a.colorTemp : b.colorTemp,
      colorMode: t < 0.5 ? a.colorMode : b.colorMode,
      sats: t < 0.5 ? a.sats : b.sats,
    };
  }

  /**
   * Update live marker position, heading cone, and notify HUD at a given video timestamp.
   */
  syncAtTime(timeSec) {
    const interp = this.interpolateAt(timeSec);
    if (!interp) return;

    const showHeading = this.isHeadingActive() && interp.headingDeg != null;

    if (this.droneMarker) {
      this.droneMarker.setLatLng([interp.lat, interp.lon]);

      const markerEl = this.droneMarker.getElement();
      if (markerEl) {
        const rotor = markerEl.querySelector('.drone-heading-rotor');
        if (rotor) {
          if (showHeading) {
            rotor.style.opacity = '1';
            rotor.style.transform = `rotate(${interp.headingDeg.toFixed(1)}deg)`;
          } else {
            rotor.style.opacity = '0';
          }
        }
      }

      if (this.followDrone && !this.video.paused) {
        const bounds = this.map.getBounds();
        if (!bounds.pad(-0.2).contains([interp.lat, interp.lon])) {
          this.map.panTo([interp.lat, interp.lon], { animate: true, duration: 0.25 });
        }
      }
    }

    // Update Ground Footprint Projection
    if (this.footprintPolygon && this.sightLine && this.reticleMarker) {
      if (this.projectionEnabled && showHeading) {
        const activeHfov =
          this.projectionUseAuto && interp.hfovDeg != null
            ? interp.hfovDeg
            : this.projectionHfovDeg;

        const { corners, center } = computeGroundFootprint({
          lat: interp.lat,
          lon: interp.lon,
          altM: interp.alt,
          headingDeg: interp.headingDeg,
          hfovDeg: activeHfov,
          tiltDeg: this.projectionTiltDeg,
        });

        this.footprintPolygon.setLatLngs(corners);
        this.footprintPolygon.setStyle({ opacity: 0.85, fillOpacity: 0.12 });
        this.sightLine.setLatLngs([[interp.lat, interp.lon], center]);
        this.sightLine.setStyle({ opacity: 0.7 });
        this.reticleMarker.setLatLng(center);
        this.reticleMarker.setStyle({ opacity: 0.95, fillOpacity: 0.9 });
      } else {
        this.footprintPolygon.setStyle({ opacity: 0, fillOpacity: 0 });
        this.sightLine.setStyle({ opacity: 0 });
        this.reticleMarker.setStyle({ opacity: 0, fillOpacity: 0 });
      }
    }

    // Update GoPro GPS Accuracy Ring (GPSP DOP)
    if (this.accuracyCircle) {
      if (interp.gpsDop != null) {
        this.accuracyCircle.setLatLng([interp.lat, interp.lon]);
        this.accuracyCircle.setRadius(Math.max(1, interp.gpsDop * 2.5));
        this.accuracyCircle.setStyle({ opacity: 0.45, fillOpacity: 0.08 });
      } else {
        this.accuracyCircle.setStyle({ opacity: 0, fillOpacity: 0 });
      }
    }

    // Update radial progress fill for hover/dwell zones
    for (const item of this.dwellMarkers) {
      const el = item.marker.getElement();
      if (!el) continue;
      const arc = el.querySelector('.dwell-pie-arc');
      if (!arc) continue;

      const { startTime, endTime } = item.dwell;
      let progress = 0;
      if (timeSec >= endTime) {
        progress = 1;
      } else if (timeSec > startTime && endTime > startTime) {
        progress = (timeSec - startTime) / (endTime - startTime);
      }

      arc.style.strokeDashoffset = (item.circumference * (1 - progress)).toFixed(2);
      el.classList.toggle('dwell-active', progress > 0 && progress < 1);
      el.classList.toggle('dwell-complete', progress >= 1);
    }

    if (this.onTelemetryUpdate) {
      this.onTelemetryUpdate({
        ...interp,
        headingVisible: showHeading,
      });
    }
  }
}

export function formatTimestamp(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const mins = Math.floor(sec / 60);
  const secs = sec % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}
