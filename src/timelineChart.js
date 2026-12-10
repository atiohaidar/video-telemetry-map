/**
 * Interactive Canvas Altitude & Speed Timeline Chart
 * Plots only sensor-provided Altitude and Speed data; click/drag seeks video.
 */

import { formatTimestamp } from './mapSync.js';

export class TimelineChart {
  /**
   * @param {object} options
   * @param {HTMLCanvasElement} options.canvas
   * @param {HTMLElement} options.container
   * @param {HTMLElement} options.hoverReadout
   * @param {(timeSec: number) => void} options.onSeek
   */
  constructor({ canvas, container, hoverReadout, onSeek }) {
    this.canvas = canvas;
    this.container = container;
    this.hoverReadout = hoverReadout;
    this.onSeek = onSeek;
    this.ctx = canvas.getContext('2d');

    this.points = [];
    this.hasAlt = false;
    this.hasSpeed = false;
    this.hasGForce = false;
    this.minTime = 0;
    this.maxTime = 1;
    this.currentTime = 0;
    this.isDragging = false;

    this._bindEvents();
  }

  _bindEvents() {
    const getTimeAtClientX = (clientX) => {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0) return this.minTime;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return this.minTime + ratio * (this.maxTime - this.minTime);
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      if (this.points.length < 2) return;
      this.isDragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      const t = getTimeAtClientX(e.clientX);
      if (this.onSeek) this.onSeek(t);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (this.points.length < 2) return;
      const t = getTimeAtClientX(e.clientX);
      this._updateHoverReadout(t);
      if (this.isDragging && this.onSeek) {
        this.onSeek(t);
      }
    });

    this.canvas.addEventListener('pointerup', (e) => {
      if (this.isDragging) {
        this.isDragging = false;
        this.canvas.releasePointerCapture(e.pointerId);
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      if (!this.isDragging && this.hoverReadout) {
        this.hoverReadout.textContent = 'Click chart to seek';
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.draw());
      this._ro.observe(this.canvas);
    }
  }

  _updateHoverReadout(timeSec) {
    if (!this.hoverReadout || this.points.length === 0) return;
    // Nearest point lookup
    let lo = 0;
    let hi = this.points.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (this.points[mid].time <= timeSec) lo = mid;
      else hi = mid;
    }
    const pt =
      Math.abs(this.points[hi].time - timeSec) < Math.abs(timeSec - this.points[lo].time)
        ? this.points[hi]
        : this.points[lo];

    const parts = [`t=${formatTimestamp(timeSec)}`];
    if (this.hasAlt && pt.alt != null) parts.push(`Alt ${pt.alt.toFixed(1)}m`);
    if (this.hasSpeed && pt.speedKmh != null) parts.push(`Spd ${pt.speedKmh.toFixed(1)} km/h`);
    if (this.hasGForce && pt.gForce != null) parts.push(`${pt.gForce.toFixed(2)} G`);
    this.hoverReadout.textContent = parts.join(' | ');
  }

  setData(points) {
    this.points = Array.isArray(points) ? points : [];
    this.hasAlt = this.points.some((p) => p.alt != null);
    this.hasSpeed = this.points.some((p) => p.speedKmh != null);
    this.hasGForce = this.points.some((p) => p.gForce != null);

    if (this.points.length < 2 || (!this.hasAlt && !this.hasSpeed && !this.hasGForce)) {
      this.container.classList.add('hidden');
      return;
    }

    this.minTime = this.points[0].time;
    this.maxTime = Math.max(this.minTime + 0.1, this.points[this.points.length - 1].time);
    this.container.classList.remove('hidden');
    this.draw();
  }

  clear() {
    this.points = [];
    this.hasAlt = false;
    this.hasSpeed = false;
    this.hasGForce = false;
    this.currentTime = 0;
    this.container.classList.add('hidden');
  }

  setPlayhead(timeSec) {
    if (!Number.isFinite(timeSec)) return;
    this.currentTime = timeSec;
    if (!this.container.classList.contains('hidden')) {
      this.draw();
    }
  }

  draw() {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || this.points.length < 2) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    const width = rect.width;
    const height = rect.height;
    const padTop = 8;
    const padBottom = 6;
    const plotH = Math.max(10, height - padTop - padBottom);
    const spanT = this.maxTime - this.minTime;

    ctx.clearRect(0, 0, width, height);

    // Subtle horizontal gridlines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75]) {
      const y = padTop + plotH * frac;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    const toX = (t) => ((t - this.minTime) / spanT) * width;

    // 1. Altitude Area + Line
    if (this.hasAlt) {
      const alts = this.points.filter((p) => p.alt != null).map((p) => p.alt);
      const minAlt = Math.min(...alts);
      const maxAlt = Math.max(...alts);
      const altRange = Math.max(1, maxAlt - minAlt);
      const toYAlt = (alt) => padTop + plotH - ((alt - minAlt) / altRange) * plotH;

      ctx.beginPath();
      let started = false;
      let lastX = 0;
      for (const p of this.points) {
        if (p.alt == null) continue;
        const x = toX(p.time);
        const y = toYAlt(p.alt);
        if (!started) {
          ctx.moveTo(x, padTop + plotH);
          ctx.lineTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
      }
      if (started) {
        ctx.lineTo(lastX, padTop + plotH);
        ctx.closePath();
        ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
        ctx.fill();
      }

      ctx.beginPath();
      started = false;
      for (const p of this.points) {
        if (p.alt == null) continue;
        const x = toX(p.time);
        const y = toYAlt(p.alt);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.75;
      ctx.stroke();
    }

    // 2. Speed Line
    if (this.hasSpeed) {
      const spds = this.points.filter((p) => p.speedKmh != null).map((p) => p.speedKmh);
      const maxSpd = Math.max(1, ...spds);
      const toYSpd = (spd) => padTop + plotH - (spd / maxSpd) * plotH;

      ctx.beginPath();
      let started = false;
      for (const p of this.points) {
        if (p.speedKmh == null) continue;
        const x = toX(p.time);
        const y = toYSpd(p.speedKmh);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // 3. G-Force Line (shown when G-Force exists and no Alt/Speed, or alongside)
    if (this.hasGForce && !this.hasAlt && !this.hasSpeed) {
      const gs = this.points.filter((p) => p.gForce != null).map((p) => p.gForce);
      const minG = Math.min(0, ...gs);
      const maxG = Math.max(2, ...gs);
      const gRange = Math.max(0.5, maxG - minG);
      const toYG = (g) => padTop + plotH - ((g - minG) / gRange) * plotH;

      ctx.beginPath();
      let started = false;
      for (const p of this.points) {
        if (p.gForce == null) continue;
        const x = toX(p.time);
        const y = toYG(p.gForce);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // 4. Playhead Line
    const playX = Math.max(0, Math.min(width, toX(this.currentTime)));
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playX, 0);
    ctx.lineTo(playX, height);
    ctx.stroke();

    ctx.restore();
  }
}
