# Video Telemetry Map

100% client-side **Video + Live GPS & Sensor Telemetry Map** built with vanilla HTML/CSS/JavaScript, **Leaflet.js**, and **mp4box.js** — zero backend, zero FFmpeg/WASM.

## Features

- **Chunked MP4/MOV Streaming:** Reads multi-gigabyte 4K videos in 4 MB `File.slice()` chunks without crashing browser memory.
- **Multi-Source Telemetry Extraction:**
  - **DJI** embedded subtitles (`tx3g`, `text`, `subt`, `sbtl`) — Classic (`GPS (lon, lat, sats)`, `H`, `D`, `H.S`, `V.S`, exposure) & Newer bracket format (`[latitude]`, `[longitude]`, `[rel_alt]`, `[focal_len]`, exposure).
  - **GoPro GPMF (`gpmd`)** binary KLV parser — `GPS5` / `GPS9`, `GPSP` (DOP accuracy ring), `ACCL` (G-Force), `GYRO` (`°/s`), `ISOE`, `SHUT`, `WBAL`, `YAVG`, `SCEN`. Also displays Camera EXIF & IMU sensors even when GPS is off.
  - **NMEA 0183** (`$GPGGA`, `$GPRMC`) & generic labeled text.
  - **Sidecar Files:** Drag-and-drop `.SRT` or `.GPX` files.
- **Interactive Map & Sync:**
  - Switchable free map layers: OpenStreetMap, Esri Satellite, Satellite + Labels, OpenTopoMap.
  - Route coloring: By Speed, By Time, or Solid.
  - Time-spaced clickable route dots + radial-fill hover/dwell bubbles.
  - Sensor-only heading & optional GPS-movement direction prediction (`Est. Heading`) with Ground Footprint projection.
  - Interactive Canvas **Flight Profile** chart (Altitude, Speed, G-Force) with click/drag scrubbing.

## Running Locally

Because the app uses ES modules (`<script type="module">`), serve the directory over HTTP:

```bash
npx serve .
# or
python -m http.server 8080
```

Then open `http://localhost:8080` in your browser and drop a video or `.SRT` / `.GPX` file.
