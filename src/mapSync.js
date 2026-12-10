/**
 * Leaflet Map & Smooth Video-Telemetry Synchronization
 */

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
    this.followDrone = true;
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
    this.routeLayerGroup.clearLayers();
    this.polyline = null;
    this.droneMarker = null;
  }

  /**
   * Load telemetry points onto the map, draw polyline, clickable markers, and live drone marker.
   *
   * @param {Array<object>} points
   */
  setRoute(points) {
    this.clearRoute();
    if (!Array.isArray(points) || points.length === 0) return;

    this.points = points;
    const latLngs = points.map((p) => [p.lat, p.lon]);

    // Full flight path polyline
    this.polyline = L.polyline(latLngs, {
      color: '#38bdf8',
      weight: 3.5,
      opacity: 0.85,
      smoothFactor: 1.2,
    }).addTo(this.routeLayerGroup);

    // Clickable route markers (downsample to <= 120 markers for crisp performance)
    const maxClickable = 120;
    const step = Math.max(1, Math.floor(points.length / maxClickable));

    for (let i = 0; i < points.length; i += step) {
      this._addClickableMarker(points[i], i === 0);
    }

    // Ensure final point is also clickable
    if ((points.length - 1) % step !== 0) {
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

    this.fitBounds();
    this.syncAtTime(this.video.currentTime || 0);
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
      headingDeg: lerpAngle(a.headingDeg, b.headingDeg),
      headingSource: a.headingSource || b.headingSource || null,
      sats: t < 0.5 ? a.sats : b.sats,
    };
  }

  /**
   * Update live marker position, heading cone, and notify HUD at a given video timestamp.
   */
  syncAtTime(timeSec) {
    const interp = this.interpolateAt(timeSec);
    if (!interp) return;

    if (this.droneMarker) {
      this.droneMarker.setLatLng([interp.lat, interp.lon]);

      const markerEl = this.droneMarker.getElement();
      if (markerEl) {
        const rotor = markerEl.querySelector('.drone-heading-rotor');
        if (rotor) {
          if (interp.headingDeg != null) {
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

    if (this.onTelemetryUpdate) {
      this.onTelemetryUpdate(interp);
    }
  }
}

export function formatTimestamp(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const mins = Math.floor(sec / 60);
  const secs = sec % 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}
