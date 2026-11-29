// 3D view (MapLibre + three.js), moved out of app.js and loaded before it.
// Only its own state and the 2D/3D toggle run at load; everything else is
// called by app.js at run time (tracks, raceTime, marks, …).

// ---------- 3D MapLibre view ----------
// Toggle that switches the map area between the existing 2D Leaflet view
// and a 3D MapLibre view (tilted, rotatable, perspective-projected).
// The 2D Leaflet map and all its existing logic stay untouched; the 3D
// view mirrors the same data — tracks, marks, start/finish lines, boat
// markers — and rides on the same race-time clock so playback works
// identically.
let _mlMap = null;
let _mlReady = false;
const _mlBoatMarkers = new Map();   // trackId -> maplibregl.Marker
const _mlMarkMarkers = [];          // all course-mark markers
const _mlLineMarkers = [];          // start/finish line geometry markers

function init3DMap() {
  if (_mlMap) return;
  const c = map.getCenter();
  const z = Math.max(11, map.getZoom() - 1);
  _mlMap = new maplibregl.Map({
    container: "map3d",
    style: {
      version: 8,
      sources: {
        // Esri World Imagery — free satellite tiles, no API key, looks
        // dramatic at tilted angles.
        sat: {
          type: "raster",
          tiles: [
            "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
          ],
          tileSize: 256,
          maxzoom: 19,
          attribution: "Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics",
        },
        // Optional faint OSM labels overlay so place names are readable
        // over the satellite (dimmed via opacity).
        labels: {
          type: "raster",
          tiles: ["https://stamen-tiles.a.ssl.fastly.net/toner-labels/{z}/{x}/{y}.png"],
          tileSize: 256,
          maxzoom: 17,
        },
        seamarks: {
          type: "raster",
          tiles: ["https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png"],
          tileSize: 256,
          maxzoom: 18,
        },
      },
      layers: [
        { id: "sat", type: "raster", source: "sat" },
        { id: "seamarks", type: "raster", source: "seamarks", paint: { "raster-opacity": 0.9 } },
      ],
    },
    center: [c.lng, c.lat],
    zoom: z,
    pitch: 55,
    bearing: 0,
    maxPitch: 85,
  });
  _mlMap.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
  _mlMap.on("load", () => {
    _mlReady = true;
    refresh3DScene();
  });
}

function trackToGeoJSON(track) {
  return {
    type: "Feature",
    geometry: {
      type: "LineString",
      coordinates: track.latlngs.map(([lat, lon]) => [lon, lat]),
    },
    properties: { color: track.color, id: track.id },
  };
}

// Wipe and rebuild all dynamic layers (tracks, marks, lines, boats).
function refresh3DScene() {
  if (!_mlMap || !_mlReady) return;
  // Track lines: remove existing then add per-visible-track.
  const style = _mlMap.getStyle();
  for (const layer of style.layers) {
    if (layer.id.startsWith("track-line-")) _mlMap.removeLayer(layer.id);
  }
  for (const sourceId of Object.keys(style.sources)) {
    if (sourceId.startsWith("track-source-")) _mlMap.removeSource(sourceId);
  }
  for (const t of tracks) {
    if (t.removed || !t.visible) continue;
    const sId = `track-source-${t.id}`;
    const lId = `track-line-${t.id}`;
    // Start with just the first point — trail will grow during playback.
    _mlMap.addSource(sId, {
      type: "geojson",
      data: {
        type: "Feature",
        geometry: { type: "LineString", coordinates: [[t.latlngs[0][1], t.latlngs[0][0]]] },
        properties: {},
      },
    });
    _mlMap.addLayer({
      id: lId, type: "line", source: sId,
      paint: {
        "line-color": t.color,
        "line-width": 2,
        "line-dasharray": [1, 3],
        "line-opacity": 0.9,
      },
    });
  }
  // Boat meshes are rendered by the Three.js custom layer below — no
  // HTML markers needed. Initialize the layer (idempotent) and rebuild
  // its boat meshes for whatever tracks are visible.
  init3DBoats();
  refresh3DBoatMeshes();
  // Course marks (from the active race)
  for (const m of _mlMarkMarkers) m.remove();
  _mlMarkMarkers.length = 0;
  const activeRaceName = visibleRaceForMarks();
  if (activeRaceName) {
    const marks = effectiveMarksFor(activeRaceName);
    for (const mk of marks) {
      const el = document.createElement("div");
      el.className = "m3d-mark";
      el.textContent = mk.label;
      const m = new maplibregl.Marker({ element: el, anchor: "center" })
        .setLngLat([mk.lon, mk.lat])
        .addTo(_mlMap);
      _mlMarkMarkers.push(m);
    }
  }
  // Start + finish lines
  for (const m of _mlLineMarkers) m.remove();
  _mlLineMarkers.length = 0;
  for (const layer of _mlMap.getStyle().layers) {
    if (layer.id === "start-line" || layer.id === "finish-line") _mlMap.removeLayer(layer.id);
  }
  for (const sourceId of Object.keys(_mlMap.getStyle().sources)) {
    if (sourceId === "start-line-source" || sourceId === "finish-line-source") _mlMap.removeSource(sourceId);
  }
  // Build lines from any visible track in the active race that has marks pinged.
  if (activeRaceName) {
    const t = tracks.find((x) => !x.removed && x.visible && x.meta?.race?.name === activeRaceName);
    const sm = t?.meta?.startMarks;
    if (sm?.rc && sm?.pin) {
      _mlMap.addSource("start-line-source", {
        type: "geojson",
        data: { type: "Feature", geometry: { type: "LineString",
          coordinates: [[sm.rc.lon, sm.rc.lat], [sm.pin.lon, sm.pin.lat]] }, properties: {} },
      });
      _mlMap.addLayer({ id: "start-line", type: "line", source: "start-line-source",
        paint: { "line-color": "#fff", "line-width": 2.5, "line-dasharray": [3, 2], "line-opacity": 0.9 } });
    }
    const fl = raceFinishLines.get(activeRaceName);
    if (fl) {
      _mlMap.addSource("finish-line-source", {
        type: "geojson",
        data: { type: "Feature", geometry: { type: "LineString",
          coordinates: [[fl.rc.lon, fl.rc.lat], [fl.pin.lon, fl.pin.lat]] }, properties: {} },
      });
      _mlMap.addLayer({ id: "finish-line", type: "line", source: "finish-line-source",
        paint: { "line-color": "#a78bfa", "line-width": 2.5, "line-dasharray": [4, 2], "line-opacity": 0.95 } });
    }
  }
  // Initial fit
  fit3DToTracks();
  update3DBoats(raceTime);
}

function fit3DToTracks() {
  if (!_mlMap) return;
  const live = tracks.filter((t) => !t.removed && t.visible);
  if (!live.length) return;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const t of live) {
    for (const [lat, lon] of t.latlngs) {
      if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon; if (lon > maxLon) maxLon = lon;
    }
  }
  _mlMap.fitBounds([[minLon, minLat], [maxLon, maxLat]],
    { padding: 60, pitch: 55, duration: 600 });
}

// ---------- Three.js procedural boat meshes ----------
// Custom MapLibre layer that hosts a Three.js scene with one Group per
// visible boat. Each Group contains:
//   - hull   (extruded boat-shape, low-poly, coloured to the boat)
//   - mast   (cylinder, vertical)
//   - boom   (cylinder, horizontal at deck height)
//   - sail   (triangular plane; rotates around the mast based on TWA)
//
// Each boat's world-space position is its (lat, lon) offset in metres
// from a fixed reference point at the HK racing area; the layer's
// `render()` ties the scene into the map's projection matrix. The
// race-time clock drives position / heading / sail trim every frame.
const _3D_REF_LAT = 22.21, _3D_REF_LON = 114.18;
let _three = null; // { scene, camera, renderer, layer, boats: Map }

function makeBoatMesh(colorHex) {
  const HULL_LEN = 7.5, HULL_BEAM = 2.6, HULL_DEPTH = 0.9;
  const halfL = HULL_LEN / 2, halfB = HULL_BEAM / 2;

  const group = new THREE.Group();

  // Hull — extruded shape, top-down boat outline. Bow at +X, stern at -X.
  const hullShape = new THREE.Shape();
  hullShape.moveTo(halfL, 0);
  hullShape.bezierCurveTo(halfL * 0.7,  halfB,
                          -halfL * 0.5, halfB * 0.95,
                          -halfL * 0.95, halfB * 0.7);
  hullShape.lineTo(-halfL,  halfB * 0.4);
  hullShape.lineTo(-halfL, -halfB * 0.4);
  hullShape.lineTo(-halfL * 0.95, -halfB * 0.7);
  hullShape.bezierCurveTo(-halfL * 0.5, -halfB * 0.95,
                          halfL * 0.7, -halfB,
                          halfL, 0);
  const hullGeom = new THREE.ExtrudeGeometry(hullShape, {
    steps: 1, depth: HULL_DEPTH,
    bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.18, bevelSegments: 2,
  });
  hullGeom.rotateX(-Math.PI / 2);          // lay flat (Y up)
  hullGeom.translate(0, -HULL_DEPTH / 2, 0); // sit waterline at Y=0
  const hullMat = new THREE.MeshLambertMaterial({ color: colorHex });
  group.add(new THREE.Mesh(hullGeom, hullMat));

  // White deck cap
  const deckShape = hullShape.clone();
  const deckGeom = new THREE.ShapeGeometry(deckShape);
  deckGeom.rotateX(-Math.PI / 2);
  deckGeom.translate(0, HULL_DEPTH * 0.45, 0);
  const deckMat = new THREE.MeshLambertMaterial({ color: 0xeeeeee });
  group.add(new THREE.Mesh(deckGeom, deckMat));

  // Mast: vertical cylinder (J/80 ~6 m tall above deck)
  const mastMat = new THREE.MeshLambertMaterial({ color: 0x555555 });
  const mastGeom = new THREE.CylinderGeometry(0.07, 0.07, 6, 8);
  const mast = new THREE.Mesh(mastGeom, mastMat);
  mast.position.set(0.4, HULL_DEPTH * 0.45 + 3, 0);
  group.add(mast);

  // Sail group — pivots at the gooseneck (mast base on deck).
  // Children: boom + triangular mainsail.
  const sailGroup = new THREE.Group();
  sailGroup.position.set(0.4, HULL_DEPTH * 0.45 + 0.5, 0);

  // Boom (along local -X by default)
  const boomGeom = new THREE.CylinderGeometry(0.05, 0.05, 3.2, 6);
  boomGeom.rotateZ(Math.PI / 2);
  const boom = new THREE.Mesh(boomGeom, mastMat);
  boom.position.set(-1.5, 0, 0);
  sailGroup.add(boom);

  // Mainsail — triangle in the X-Y plane, attached at:
  //   tack (0, 0)        = gooseneck (mast base + boom)
  //   head (0, 5.5)      = top of mast
  //   clew (-3.0, 0.15)  = boom end (stern direction in local frame)
  const sailShape = new THREE.Shape();
  sailShape.moveTo(0, 0);
  sailShape.lineTo(0, 5.5);
  sailShape.lineTo(-3, 0.15);
  sailShape.lineTo(0, 0);
  const sailGeom = new THREE.ShapeGeometry(sailShape);
  // Slight billowing: bend the centre by displacing vertices a touch in -Z.
  const pos = sailGeom.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    if (x < -0.1 && y > 0.3 && y < 5) {
      pos.setZ(i, -0.25 * Math.sin(Math.PI * y / 5.5)); // gentle curve
    }
  }
  pos.needsUpdate = true;
  sailGeom.computeVertexNormals();
  const sailMat = new THREE.MeshLambertMaterial({
    color: 0xfafafa, side: THREE.DoubleSide,
  });
  const mainsailMesh = new THREE.Mesh(sailGeom, sailMat);
  // Cache the resting vertex positions so the flapping animation can
  // start from a known baseline each frame.
  const baseSailPositions = new Float32Array(sailGeom.attributes.position.array);
  mainsailMesh.userData.baseSailPositions = baseSailPositions;
  sailGroup.add(mainsailMesh);

  group.add(sailGroup);
  group.userData.sailGroup = sailGroup;
  group.userData.mainsailMesh = mainsailMesh;

  // ---------- Spinnaker (visible only downwind, |TWA| > 90°) ----------
  // Asymmetric J/80-style spinnaker: a curved triangular sail flying
  // forward of the mast on the leeward side. Color = a lighter tint of
  // the hull color so each boat has a recognisable kite.
  const spinGroup = new THREE.Group();
  spinGroup.position.set(0.4, HULL_DEPTH * 0.45 + 0.5, 0);
  const spinShape = new THREE.Shape();
  spinShape.moveTo(0, 0);                     // tack at deck (gooseneck)
  spinShape.bezierCurveTo(2.0, 1.5, 3.0, 4.0, 1.5, 5.4); // curved leech
  spinShape.lineTo(0, 5.4);                   // head at masthead
  spinShape.lineTo(0, 0);                     // luff (along mast)
  const spinGeom = new THREE.ShapeGeometry(spinShape);
  // Bulge outward (negative Z = away from mast — boat's forward+windward)
  const spinPos = spinGeom.attributes.position;
  for (let i = 0; i < spinPos.count; i++) {
    const x = spinPos.getX(i), y = spinPos.getY(i);
    const bulge = -0.7 * Math.max(0, Math.sin(Math.PI * x / 3))
                       * Math.max(0, Math.sin(Math.PI * y / 5.5));
    spinPos.setZ(i, bulge);
  }
  spinPos.needsUpdate = true;
  spinGeom.computeVertexNormals();
  // Lighter tint of the hull color
  const tint = new THREE.Color(colorHex).lerp(new THREE.Color(0xffffff), 0.55);
  const spinMat = new THREE.MeshLambertMaterial({
    color: tint, side: THREE.DoubleSide, transparent: true, opacity: 0.92,
  });
  spinGroup.add(new THREE.Mesh(spinGeom, spinMat));
  spinGroup.visible = false;
  group.add(spinGroup);
  group.userData.spinGroup = spinGroup;
  group.userData.spinBaseGeom = new Float32Array(spinPos.array);

  // ---------- Wake spray (bow particles drifting backward) ----------
  // 14 white blobs that move from the bow toward the stern in boat-local
  // frame; they recycle when they pass the stern. Opacity & size scale
  // with SOG so a stalled boat has no spray.
  const wakeGroup = new THREE.Group();
  const wakeCount = 14;
  const wakeBaseMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false,
  });
  const wakeGeom = new THREE.SphereGeometry(0.22, 6, 6);
  const wakeParts = [];
  for (let i = 0; i < wakeCount; i++) {
    const p = new THREE.Mesh(wakeGeom, wakeBaseMat.clone());
    p.userData.life = i / wakeCount; // staggered phase
    wakeGroup.add(p);
    wakeParts.push(p);
  }
  group.add(wakeGroup);
  group.userData.wakeParts = wakeParts;
  group.userData.bowX = halfL;

  // Scale the whole boat 3× so the meshes are clearly visible against
  // the satellite imagery. 7.5 m × 3 = ~22 m on screen — visually
  // expressive without being absurd at typical race-zoom levels.
  group.scale.setScalar(3);

  return group;
}

function init3DBoats() {
  if (_three || typeof THREE === "undefined" || !_mlMap) return;
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  const sun = new THREE.DirectionalLight(0xffffff, 0.9);
  sun.position.set(0.4, 1, 0.6).normalize();
  scene.add(sun);
  const camera = new THREE.Camera();

  const layer = {
    id: "three-boats",
    type: "custom",
    renderingMode: "3d",
    onAdd(map, gl) {
      _three.renderer = new THREE.WebGLRenderer({
        canvas: map.getCanvas(), context: gl, antialias: true,
      });
      _three.renderer.autoClear = false;
    },
    render(gl, matrix) {
      const ref = maplibregl.MercatorCoordinate.fromLngLat(
        [_3D_REF_LON, _3D_REF_LAT], 0);
      const scale = ref.meterInMercatorCoordinateUnits();
      const m = new THREE.Matrix4().fromArray(matrix);
      const l = new THREE.Matrix4()
        .makeTranslation(ref.x, ref.y, ref.z)
        .scale(new THREE.Vector3(scale, -scale, scale))
        .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
      camera.projectionMatrix = m.multiply(l);
      _three.renderer.resetState();
      _three.renderer.render(scene, camera);
      _mlMap.triggerRepaint();
    },
  };
  _three = { scene, camera, renderer: null, layer, boats: new Map() };
  if (_mlReady) _mlMap.addLayer(layer);
  else _mlMap.on("load", () => _mlMap.addLayer(layer));
}

function refresh3DBoatMeshes() {
  if (!_three) return;
  for (const [, mesh] of _three.boats) _three.scene.remove(mesh);
  _three.boats.clear();
  for (const t of tracks) {
    if (t.removed || !t.visible) continue;
    const colorHex = parseInt(t.color.replace("#", ""), 16);
    const mesh = makeBoatMesh(colorHex);
    _three.scene.add(mesh);
    _three.boats.set(t.id, mesh);
  }
}

// Same shape as the 2D boatIcon, exposed as a string for MapLibre HTML
// markers. Hull pointed-bow up, mast at (0,-3), sail group rotates each
// frame from update3DBoats based on TWA.
function sailboatSvg(color) {
  return `<svg viewBox="-12 -14 24 24" class="m3d-svg" overflow="visible">
    <path class="hull" d="M 0,-11 C 4,-6 4.5,3 3.5,7 L 0,8.5 L -3.5,7 C -4.5,3 -4,-6 0,-11 Z"
      fill="${color}" stroke="#fff" stroke-width="1.1" stroke-linejoin="round"/>
    <circle cx="0" cy="-3" r="0.8" fill="#fff"/>
    <g class="boat-sail" transform="rotate(0 0 -3)">
      <path d="M 0,-3 Q 1.4,3 0.4,9" fill="none"
        stroke="rgba(255,255,255,0.92)" stroke-width="1.5" stroke-linecap="round"/>
    </g>
  </svg>`;
}

// Update Three.js boats each frame: position (lat/lon → metres from ref),
// heading (rotation around vertical axis = COG), sail trim (rotation
// around mast = TWA-derived angle), heel (roll on bow-stern axis from
// VTK quaternion / Vakaros heel column).
function update3DBoats(t) {
  if (!_three || t == null) return;
  const cosRef = Math.cos(_3D_REF_LAT * Math.PI / 180);
  for (const tr of tracks) {
    if (tr.removed) continue;
    const mesh = _three.boats.get(tr.id);
    if (!mesh) continue;
    const clamped = Math.max(tr.tStart, Math.min(tr.tEnd, t));
    const s = sampleAt(tr, clamped);

    // Position relative to reference (X = east, Z = south, Y = sea level)
    mesh.position.x = (s.lon - _3D_REF_LON) * 111_320 * cosRef;
    mesh.position.z = -(s.lat - _3D_REF_LAT) * 111_320;
    mesh.position.y = 0;

    // Grow the 3D trail polyline up to the boat's current point. Same
    // binary-search trick as the 2D version. Throttled implicitly by
    // the playback tick rate; setData on a small GeoJSON is cheap.
    if (_mlReady) {
      const src = _mlMap.getSource(`track-source-${tr.id}`);
      if (src) {
        const pts = tr.points;
        let lo = 0, hi = pts.length - 1;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (pts[mid].t <= clamped) lo = mid; else hi = mid;
        }
        // Same window as the 2D trail (pre-start trim, last-5-min, none).
        const from = trailStartTime(tr, clamped);
        let first = 0, fhi = lo + 1; // first index with t ≥ from
        while (first < fhi) {
          const mid = (first + fhi) >> 1;
          if (pts[mid].t < from) first = mid + 1; else fhi = mid;
        }
        if (trailMode === "none" || clamped < from) first = lo + 1;
        // Only redraw if the trail's ends moved (avoids per-frame churn).
        const idxKey = `${first}:${lo}`;
        if (tr.userData_lastTrailIdx !== idxKey) {
          tr.userData_lastTrailIdx = idxKey;
          const coords = [];
          for (let i = first; i <= lo; i++) coords.push([pts[i].lon, pts[i].lat]);
          if (first <= lo) coords.push([s.lon, s.lat]); // include interpolated tip
          src.setData({
            type: "Feature",
            geometry: { type: "LineString", coordinates: coords },
            properties: {},
          });
        }
      }
    }

    // Heading: bow at boat-local +X. To make bow point along COG (CW from
    // north), rotate around Y by (90° - COG).
    const headingRad = (90 - s.cog) * Math.PI / 180;

    // Heel from Velocitek/Vakaros (degrees, port −, starboard +). Convert
    // to a roll about the boat's local forward axis, then combine with
    // heading in a quaternion.
    let heelDeg = 0;
    if (typeof s.heel === "number" && isFinite(s.heel)) {
      heelDeg = Math.max(-50, Math.min(50, s.heel));
    } else if (tr.points.length) {
      // Interpolate heel between adjacent samples if available.
      const i = tr.points.findIndex((p) => p.t >= clamped);
      const a = tr.points[Math.max(0, i - 1)], b = tr.points[Math.max(0, i)];
      if (a && b && typeof a.heel === "number" && typeof b.heel === "number") {
        const f = b.t === a.t ? 0 : (clamped - a.t) / (b.t - a.t);
        heelDeg = Math.max(-50, Math.min(50, a.heel + (b.heel - a.heel) * f));
      }
    }
    // Build orientation: yaw (heading) then roll about local +X (bow axis).
    mesh.rotation.set(0, headingRad, 0);
    mesh.rotateX(heelDeg * Math.PI / 180);

    // Wind / TWA at the boat's position+time.
    const w = windAtBoatFn ? windAtBoatFn(s.t, s.lat, s.lon) : null;
    let twa = null;
    if (w && w.deg != null) {
      twa = w.deg - s.cog;
      while (twa > 180) twa -= 360; while (twa < -180) twa += 360;
    }
    const sa = sailAngleFromTwa(twa);

    // Mainsail trim — rotate around mast. Negate so the sail ends up on
    // the leeward side in Three.js' right-handed coords (matches the 2D
    // SVG convention where positive sailAngle puts the boom to PORT).
    const sailGroup = mesh.userData.sailGroup;
    if (sailGroup) {
      sailGroup.rotation.y = sa != null ? -sa * Math.PI / 180 : 0;
    }

    // -------- Spinnaker visibility + trim (downwind only) --------
    const spinGroup = mesh.userData.spinGroup;
    if (spinGroup) {
      const downwind = twa != null && Math.abs(twa) > 95;
      spinGroup.visible = downwind && s.sog > 1;
      if (downwind) {
        // Spinnaker projects forward of the mast on the leeward side —
        // rotate so its body faces the wind. Use a fraction of sail
        // angle (it sits more orthogonal than the main).
        spinGroup.rotation.y = sa != null
          ? -Math.sign(sa) * Math.min(Math.abs(sa) * 1.1, 95) * Math.PI / 180
          : 0;
      }
    }

    // -------- Mainsail flapping (luffing) --------
    // Sails luff when |TWA| < ~30° (boat in irons during a tack) or
    // when SOG < 1 kn (no wind pressure on the sail). Apply a sinusoidal
    // ripple to the cached vertex positions; amplitude scales with how
    // luffy we are.
    const mainsailMesh = mesh.userData.mainsailMesh;
    if (mainsailMesh) {
      const aTwa = twa != null ? Math.abs(twa) : 999;
      const luffing = aTwa < 35 || s.sog < 1.2;
      const luffStrength = aTwa < 25 ? 1
                         : aTwa < 35 ? (35 - aTwa) / 10
                         : s.sog < 1.2 ? 0.6
                         : 0;
      const flapAmp = 0.05 + 0.55 * luffStrength;
      const phase = (s.t * (luffing ? 6 : 1.2)) % (Math.PI * 100);
      const pos = mainsailMesh.geometry.attributes.position;
      const base = mainsailMesh.userData.baseSailPositions;
      for (let i = 0; i < pos.count; i++) {
        const baseY = base[i * 3 + 1];
        const baseZ = base[i * 3 + 2];
        // Ripple grows toward the leech (away from mast) and toward the head.
        const ripple = baseY > 0.3
          ? flapAmp * Math.sin(phase + baseY * 0.9)
          : 0;
        pos.setZ(i, baseZ + ripple);
      }
      pos.needsUpdate = true;
      mainsailMesh.geometry.computeVertexNormals();
    }

    // -------- Wake spray --------
    // Each particle has a life ∈ [0,1]; it spawns at the bow and drifts
    // toward the stern in boat-local frame, fading out. Spray density
    // proportional to SOG (stalled boats produce nothing).
    const wakeParts = mesh.userData.wakeParts;
    const bowX = mesh.userData.bowX || 3.75;
    if (wakeParts) {
      const sogMps = s.sog * 0.5144;
      const spawnRate = Math.min(0.06, 0.02 + sogMps * 0.012);
      const opacityScale = Math.max(0, Math.min(1, (sogMps - 0.5) / 3));
      for (const p of wakeParts) {
        p.userData.life = (p.userData.life + spawnRate) % 1;
        const life = p.userData.life;
        // Position in boat-local: from +bowX (bow) trailing back to -hull length
        p.position.x = bowX - life * 9;
        // Spread sideways slightly as the wake widens behind
        const spread = (Math.sin(life * 17 + (mesh.id || 0)) * 0.4) * (0.4 + life * 0.7);
        p.position.z = spread;
        p.position.y = 0.06 + 0.05 * Math.sin(life * 12);
        // Scale + opacity falloff
        p.scale.setScalar(0.4 + life * 1.4);
        p.material.opacity = 0.55 * (1 - life) * opacityScale;
        p.visible = opacityScale > 0.05;
      }
    }
  }
}

const toggle3dBtn = document.getElementById("toggle3d");
toggle3dBtn?.addEventListener("click", () => {
  const on = !document.body.classList.contains("is-3d");
  document.body.classList.toggle("is-3d", on);
  toggle3dBtn.textContent = on ? "2D" : "3D";
  if (on) {
    init3DMap();
    setTimeout(() => { _mlMap?.resize(); refresh3DScene(); }, 100);
  }
});
