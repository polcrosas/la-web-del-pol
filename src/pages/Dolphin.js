import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { database } from '../firebase';
import { ref, onValue, push, remove } from 'firebase/database';

// ─── Constants ────────────────────────────────────────────────────────────────
const BEACH_SPZ_URL    = 'https://cati-eclipse.s3.eu-west-2.amazonaws.com/full_res.spz';
const DOLPHIN_GLB_URL  = 'https://cati-eclipse.s3.eu-west-2.amazonaws.com/dolphin.glb';
const GRAFFITI_CANVAS_SIZE = 1024;
const FIREBASE_PATH    = 'dolphin/strokes';
// ─── Helpers ──────────────────────────────────────────────────────────────────
function uvToCanvas(u, v, size) {
  return { x: u * size, y: (1 - v) * size };
}

/** Parse any CSS colour to [r,g,b] via a tiny offscreen canvas (cached). */
const _rgbCache = {};
function cssToRgb(color) {
  if (_rgbCache[color]) return _rgbCache[color];
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  const x = c.getContext('2d');
  x.fillStyle = color;
  x.fillRect(0, 0, 1, 1);
  const d = x.getImageData(0, 0, 1, 1).data;
  return (_rgbCache[color] = [d[0], d[1], d[2]]);
}

/**
 * Paint one radial-gradient blob — opaque at centre, transparent at edge.
 * Single canvas operation: fast, smooth, vectorial.
 */
function paintBlob(ctx, x, y, radiusPx, color) {
  const [r, g, b] = cssToRgb(color);
  const grad = ctx.createRadialGradient(x, y, 0, x, y, radiusPx);
  grad.addColorStop(0,   `rgba(${r},${g},${b},0.85)`);
  grad.addColorStop(0.4, `rgba(${r},${g},${b},0.55)`);
  grad.addColorStop(1,   `rgba(${r},${g},${b},0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radiusPx, 0, Math.PI * 2);
  ctx.fill();
}

/** Replay a stored spray stroke onto ctx */
function paintStroke(ctx, stroke, size) {
  const { points, color, radius } = stroke;
  if (!points || points.length === 0) return;
  for (const pt of points) {
    const { x, y } = uvToCanvas(pt.u, pt.v, size);
    paintBlob(ctx, x, y, radius * size, color);
  }
}

// ─── Colour-wheel picker ──────────────────────────────────────────────────────
const WHEEL_SIZE = 200;

/** Convert hex string (#rrggbb or #rgb) to rgb() string */
function hexToRgb(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
  const n = parseInt(h, 16);
  return `rgb(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255})`;
}

/** Convert rgb(r,g,b) string to #rrggbb */
function rgbToHex(rgb) {
  const m = rgb.match(/\d+/g);
  if (!m || m.length < 3) return '#ffffff';
  return '#' + m.slice(0,3).map(n => parseInt(n).toString(16).padStart(2,'0')).join('');
}

function ColorWheel({ color, onChange }) {
  const canvasRef  = useRef(null);
  const isDragging = useRef(false);
  const [pinPos, setPinPos] = React.useState({ x: WHEEL_SIZE / 2, y: WHEEL_SIZE / 2 });
  const [hexInput, setHexInput] = React.useState(() => rgbToHex(color));

  // Keep hex input in sync when color changes from wheel pick
  React.useEffect(() => { setHexInput(rgbToHex(color)); }, [color]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const size = WHEEL_SIZE;
    const ctx  = canvas.getContext('2d');
    const cx = size / 2, cy = size / 2, r = size / 2;

    // Pixel-by-pixel HSL fill — no moiré, smooth hue ring + saturation/lightness
    const imgData = ctx.createImageData(size, size);
    const data    = imgData.data;
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const dx = px - cx, dy = py - cy;
        const dist = Math.sqrt(dx*dx + dy*dy);
        if (dist > r) continue; // outside circle
        const hue = ((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360;
        const sat = dist / r;                    // 0 = centre (white), 1 = edge (pure hue)
        const lit = 1 - (dist / r) * 0.5;       // 1 at centre → 0.5 at edge (no black)
        // HSL → RGB
        const c = (1 - Math.abs(2*lit - 1)) * sat;
        const x = c * (1 - Math.abs((hue/60) % 2 - 1));
        const m = lit - c/2;
        let rr=0, gg=0, bb=0;
        if      (hue < 60)  { rr=c; gg=x; }
        else if (hue < 120) { rr=x; gg=c; }
        else if (hue < 180) { gg=c; bb=x; }
        else if (hue < 240) { gg=x; bb=c; }
        else if (hue < 300) { rr=x; bb=c; }
        else                { rr=c; bb=x; }
        const idx = (py * size + px) * 4;
        data[idx]   = Math.round((rr+m)*255);
        data[idx+1] = Math.round((gg+m)*255);
        data[idx+2] = Math.round((bb+m)*255);
        data[idx+3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }, []);

  const pickColor = useCallback((e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect    = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    const cx = Math.max(0, Math.min(WHEEL_SIZE - 1, Math.round((clientX - rect.left) * (WHEEL_SIZE / rect.width))));
    const cy = Math.max(0, Math.min(WHEEL_SIZE - 1, Math.round((clientY - rect.top)  * (WHEEL_SIZE / rect.height))));
    const px = canvas.getContext('2d').getImageData(cx, cy, 1, 1).data;
    setPinPos({ x: cx, y: cy });
    onChange(`rgb(${px[0]},${px[1]},${px[2]})`);
  }, [onChange]);

  const pinLeft = `${(pinPos.x / WHEEL_SIZE) * 100}%`;
  const pinTop  = `${(pinPos.y / WHEEL_SIZE) * 100}%`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
      <div style={{ position: 'relative', width: WHEEL_SIZE, height: WHEEL_SIZE }}>
        <canvas
          ref={canvasRef}
          width={WHEEL_SIZE}
          height={WHEEL_SIZE}
          style={{
            borderRadius: '50%', cursor: 'crosshair', display: 'block',
            width: '100%', height: '100%',
            boxShadow: '0 2px 12px rgba(0,0,0,0.15)',
          }}
          onMouseDown={(e) => { isDragging.current = true; pickColor(e); }}
          onMouseMove={(e) => { if (isDragging.current) pickColor(e); }}
          onMouseUp={() => { isDragging.current = false; }}
          onMouseLeave={() => { isDragging.current = false; }}
          onTouchStart={(e) => { isDragging.current = true; pickColor(e); }}
          onTouchMove={(e) => { if (isDragging.current) pickColor(e); }}
          onTouchEnd={() => { isDragging.current = false; }}
        />
        {/* Crosshair pin */}
        <div style={{
          position: 'absolute',
          left: pinLeft, top: pinTop,
          transform: 'translate(-50%, -50%)',
          width: 14, height: 14, borderRadius: '50%',
          background: color,
          border: '2px solid #fff',
          boxShadow: '0 0 0 1px rgba(0,0,0,0.4), 0 2px 5px rgba(0,0,0,0.25)',
          pointerEvents: 'none',
          zIndex: 2,
        }} />
      </div>

      {/* Colour swatch + editable hex input */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <div style={{
          width: 26, height: 26, borderRadius: 5,
          background: color,
          border: '1.5px solid rgba(0,0,0,0.15)',
          flexShrink: 0,
        }} />
        <input
          type="text"
          value={hexInput}
          onChange={(e) => setHexInput(e.target.value)}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v)) {
              onChange(hexToRgb(v));
            } else {
              setHexInput(rgbToHex(color)); // revert invalid
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.target.blur();
          }}
          style={{
            flex: 1, fontFamily: 'monospace', fontSize: 12,
            border: '1px solid rgba(0,0,0,0.15)', borderRadius: 5,
            padding: '4px 7px', outline: 'none', color: '#333',
            background: '#fafafa', letterSpacing: '0.05em',
          }}
          spellCheck={false}
        />
      </div>
    </div>
  );
}

// ─── Icon button with hover tooltip ──────────────────────────────────────────
function IconBtn({ title, active, onClick, children }) {
  const [hovered, setHovered] = React.useState(false);
  return (
    <div style={{ position: 'relative' }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        onClick={onClick}
        style={{
          width: 44, height: 44,
          border: active ? '2px solid #000' : '1.5px solid #ccc',
          borderRadius: 10,
          background: active ? '#000' : '#fff',
          color: active ? '#fff' : '#333',
          fontSize: 20,
          cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 1px 4px rgba(0,0,0,0.12)',
          transition: 'all 0.15s',
        }}
      >
        {children}
      </button>
      {hovered && (
        <div style={{
          position: 'absolute', right: 52, top: '50%', transform: 'translateY(-50%)',
          background: '#000', color: '#fff',
          fontFamily: 'monospace', fontSize: 11, letterSpacing: '0.05em',
          padding: '5px 9px', borderRadius: 6, whiteSpace: 'nowrap',
          pointerEvents: 'none',
          boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
        }}>
          {title}
        </div>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────
const Dolphin = () => {
  const mountRef           = useRef(null);
  const rendererRef        = useRef(null);
  const sparkRef           = useRef(null);
  const sceneRef           = useRef(null);
  const cameraRef          = useRef(null);
  const controlsRef        = useRef(null);
  const animFrameRef       = useRef(null);
  const dolphinMeshRef     = useRef(null);
  const graffitiCanvasRef  = useRef(null);
  const graffitiCtxRef     = useRef(null);
  const graffitiTextureRef = useRef(null);
  const raycasterRef       = useRef(new THREE.Raycaster());
  const isPaintingRef      = useRef(false);
  const currentStrokeRef   = useRef(null);  // { points, color, radius }
  const strokesRef         = useRef({});    // keyed by Firebase push id
  const undoStackRef       = useRef([]);    // Firebase keys pushed this session
  const localStrokesRef    = useRef([]);    // unsaved strokes (pushed on Save)
  const lastMoveRef        = useRef(0);     // throttle timestamp
  const textureDirtyRef    = useRef(false); // batched texture upload flag

  const [mode, setMode]           = useState('orbit');  // 'orbit' | 'spray'
  const [color, setColor]         = useState('rgb(255,255,255)'); // centre of wheel = white
  const [brushSize, setBrushSize] = useState(0.015);    // spray radius as fraction of canvas
  const [loading, setLoading]     = useState(true);
  const [statusMsg, setStatusMsg] = useState('connecting…');
  const [showPalette, setShowPalette] = useState(false); // palette visible toggle

  // ── Redraw entire graffiti canvas from stored strokes ──────────────────────
  const redrawCanvas = useCallback((strokes) => {
    const ctx  = graffitiCtxRef.current;
    const size = GRAFFITI_CANVAS_SIZE;
    if (!ctx) return;
    ctx.clearRect(0, 0, size, size);
    for (const id of Object.keys(strokes)) {
      paintStroke(ctx, strokes[id], size);
    }
    textureDirtyRef.current = true;
  }, []);

  // ── Firebase: listen for remote strokes ───────────────────────────────────
  useEffect(() => {
    const dbRef = ref(database, FIREBASE_PATH);
    const unsub = onValue(dbRef, (snapshot) => {
      const data = snapshot.val() || {};
      strokesRef.current = data;
      redrawCanvas(data);
      // Re-paint any unsaved local strokes on top so they don't disappear
      const ctx  = graffitiCtxRef.current;
      const size = GRAFFITI_CANVAS_SIZE;
      if (ctx) {
        for (const s of localStrokesRef.current) paintStroke(ctx, s, size);
      }
      textureDirtyRef.current = true;
    });
    return () => unsub();
  }, [redrawCanvas]);

  // ── Main Three.js / Spark setup ───────────────────────────────────────────
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0xffffff, 1);
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    let needsRender = true;
    const spark = new SparkRenderer({ renderer, onDirty: () => { needsRender = true; } });
    sparkRef.current = spark;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xffffff);
    sceneRef.current = scene;

    // SparkRenderer must be in the scene so Three.js fires its onBeforeRender hook
    // (which triggers autoUpdate — splat sorting/GPU upload)
    scene.add(spark);

    const camera = new THREE.PerspectiveCamera(60, container.clientWidth / container.clientHeight, 0.01, 500);
    camera.position.set(0, 1.0, 7);
    cameraRef.current = camera;

    scene.add(new THREE.AmbientLight(0xffffff, 0.5));
    // General sun light
    const sun = new THREE.DirectionalLight(0xfff5e0, 0.8);
    sun.position.set(5, 8, 5);
    scene.add(sun);
    // Warm yellow key light — north-west of dolphin's face (front-left-above)
    const keyLight = new THREE.DirectionalLight(0xffdd55, 1.6);
    keyLight.position.set(4, 5, -4); // left (+X), above (+Y), in front (-Z)
    scene.add(keyLight);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.5;
    controls.maxDistance = 40;
    controls.maxPolarAngle = Math.PI / 2 - 0.05; // prevent going below the mesh
    controls.target.set(0, 0.2, 0); // look at dolphin centre
    controlsRef.current = controls;

    const grafCanvas = document.createElement('canvas');
    grafCanvas.width  = GRAFFITI_CANVAS_SIZE;
    grafCanvas.height = GRAFFITI_CANVAS_SIZE;
    const grafCtx = grafCanvas.getContext('2d');
    graffitiCanvasRef.current = grafCanvas;
    graffitiCtxRef.current    = grafCtx;

    const grafTexture = new THREE.CanvasTexture(grafCanvas);
    grafTexture.colorSpace = THREE.SRGBColorSpace;
    graffitiTextureRef.current = grafTexture;

    // ── Load assets ───────────────────────────────────────────────────────
    let splatLoaded = false, gltfLoaded = false;
    const checkAllLoaded = () => {
      if (splatLoaded && gltfLoaded) { setLoading(false); setStatusMsg(''); }
    };

    setStatusMsg('fetching beach scene…');
    let splatMesh;
    (async () => {
      try {
        const resp = await fetch(BEACH_SPZ_URL);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        setStatusMsg('downloading splat data…');
        const reader = resp.body.getReader();
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        setStatusMsg('assembling point cloud…');
        const fileBytes = new Uint8Array(chunks.reduce((a, c) => a + c.byteLength, 0));
        let off = 0;
        for (const c of chunks) { fileBytes.set(c, off); off += c.byteLength; }
        setStatusMsg('decoding gaussian splats…');
        splatMesh = new SplatMesh({ fileBytes, fileName: 'full_res.spz' });
        scene.add(splatMesh);
        // SplatMesh.initialized is a Promise that resolves when decoding is done
        await splatMesh.initialized;
        splatLoaded = true;
        setStatusMsg('loading dolphin model…');
        checkAllLoaded();
      } catch (err) {
        console.error('Splat load error:', err);
        splatLoaded = true;
        setStatusMsg('loading dolphin model…');
        checkAllLoaded();
      }
    })();

    // Use fetch() instead of GLTFLoader.load() — avoids XHR CORS issues on mobile Safari/Android
    (async () => {
      try {
        setStatusMsg('fetching dolphin model…');
        const resp = await fetch(DOLPHIN_GLB_URL);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        setStatusMsg('downloading dolphin model…');
        const arrayBuffer = await resp.arrayBuffer();
        setStatusMsg('parsing mesh geometry…');
        const gltfLoader = new GLTFLoader();
        gltfLoader.parse(arrayBuffer, '',
          (gltf) => {
            const model = gltf.scene;

            // Scale up, rotate to face left, lower to sit on the splat mesh
            model.scale.setScalar(3);
            model.rotation.y = Math.PI / 2;
            model.position.set(0, 0.2, 0);

            const meshes = [];
            model.traverse((child) => { if (child.isMesh) meshes.push(child); });
            meshes.forEach((child) => {
              const origMap = child.material?.map || null;
              child.material = new THREE.MeshStandardMaterial({ map: origMap, roughness: 0.6, metalness: 0.05 });
              const overlayMat = new THREE.MeshBasicMaterial({
                map: grafTexture, transparent: true, depthWrite: false, blending: THREE.NormalBlending,
              });
              const overlayMesh = new THREE.Mesh(child.geometry, overlayMat);
              overlayMesh.renderOrder = 1;
              child.add(overlayMesh);
              dolphinMeshRef.current = child;
            });
            setStatusMsg('building graffiti texture…');
            scene.add(model);
            gltfLoaded = true;
            checkAllLoaded();
          },
          (err) => {
            console.error('GLTFLoader parse error', err);
            setStatusMsg(`GLB parse failed: ${err?.message || err}`);
            gltfLoaded = true;
            checkAllLoaded();
          }
        );
      } catch (err) {
        console.error('GLB fetch error', err);
        setStatusMsg(`GLB fetch failed: ${err?.message || err}`);
        gltfLoaded = true;
        checkAllLoaded();
      }
    })();

    const animate = () => {
      animFrameRef.current = requestAnimationFrame(animate);
      controls.update();
      // Flush texture upload once per frame (not per pointer event)
      if (textureDirtyRef.current && graffitiTextureRef.current) {
        graffitiTextureRef.current.needsUpdate = true;
        textureDirtyRef.current = false;
      }
      // spark.update is handled automatically via onBeforeRender (autoUpdate:true)
      // since spark is added to the scene above
      spark.render(scene, camera);
    };
    animate();

    const onResize = () => {
      const w = container.clientWidth, h = container.clientHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      needsRender = true;
    };
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(animFrameRef.current);
      controls.dispose();
      renderer.dispose();
      spark.dispose?.();
      if (container.contains(renderer.domElement)) container.removeChild(renderer.domElement);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── OrbitControls mouse button config per mode ────────────────────────────
  useEffect(() => {
    const c = controlsRef.current;
    if (!c) return;
    c.enabled = true;
    if (mode === 'spray') {
      // Mouse: right click = rotate, left = painting (blocked)
      c.mouseButtons = {
        LEFT:   null,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT:  THREE.MOUSE.ROTATE,
      };
      // Touch: 1 finger = painting (we handle it), 2 fingers = rotate+zoom
      c.touches = {
        ONE:  null,                   // single finger blocked — we paint
        TWO:  THREE.TOUCH.DOLLY_ROTATE,
      };
      c.enablePan = false;
    } else {
      // Orbit mode defaults
      c.mouseButtons = {
        LEFT:   THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT:  THREE.MOUSE.PAN,
      };
      c.touches = {
        ONE:  THREE.TOUCH.ROTATE,
        TWO:  THREE.TOUCH.DOLLY_PAN,
      };
      c.enablePan = true;
    }
  }, [mode]);

  // ── Pointer helpers ───────────────────────────────────────────────────────
  const getPointerNDC = useCallback((e) => {
    const rect    = mountRef.current.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return new THREE.Vector2(
      ((clientX - rect.left) / rect.width)  * 2 - 1,
      -((clientY - rect.top)  / rect.height) * 2 + 1
    );
  }, []);

  const lastHitPosRef = useRef(null); // world-space position of last valid hit

  const sprayAtPointer = useCallback((ndc) => {
    const raycaster = raycasterRef.current;
    raycaster.setFromCamera(ndc, cameraRef.current);
    const dolphin = dolphinMeshRef.current;
    if (!dolphin) return;
    dolphin.updateWorldMatrix(true, false);
    const hits = raycaster.intersectObject(dolphin, false);
    if (hits.length === 0) return;
    const hit = hits[0];
    if (!hit.uv) return;

    const pt = { u: hit.uv.x, v: hit.uv.y };
    const worldPos = hit.point.clone();

    if (!currentStrokeRef.current) {
      currentStrokeRef.current = { points: [], color, radius: brushSize };
    } else if (lastHitPosRef.current) {
      // Seam detection: if the 3D hit point jumped far between frames,
      // it's a UV seam artifact — skip this blob.
      // A real drag at normal speed won't move more than ~1 world unit per frame.
      const worldDist = worldPos.distanceTo(lastHitPosRef.current);
      if (worldDist > 1.0) {
        lastHitPosRef.current = worldPos; // update position but don't paint
        return;
      }
    }
    lastHitPosRef.current = worldPos;
    currentStrokeRef.current.points.push(pt);

    // Paint immediately
    const ctx  = graffitiCtxRef.current;
    const size = GRAFFITI_CANVAS_SIZE;
    const { x, y } = uvToCanvas(pt.u, pt.v, size);
    paintBlob(ctx, x, y, brushSize * size, color);
    textureDirtyRef.current = true;
  }, [color, brushSize]);

  // ── Pointer events ────────────────────────────────────────────────────────
  const handlePointerDown = useCallback((e) => {
    if (mode !== 'spray') return;
    // Touch: only single-finger paints; 2+ fingers = orbit/pinch (pass to OrbitControls)
    if (e.touches && e.touches.length > 1) return;
    // Mouse: only left click paints; right click = OrbitControls rotate
    if (!e.touches && e.button !== 0) return;
    // Block OrbitControls from receiving this single-finger/left-click
    e.nativeEvent?.stopImmediatePropagation();
    // Any tap/click on the canvas hides the palette
    setShowPalette(false);
    // Raycast — only start stroke if we hit the dolphin
    const ndc = getPointerNDC(e);
    const raycaster = raycasterRef.current;
    raycaster.setFromCamera(ndc, cameraRef.current);
    const dolphin = dolphinMeshRef.current;
    if (dolphin) {
      dolphin.updateWorldMatrix(true, false);
      const hits = raycaster.intersectObject(dolphin, false);
      if (hits.length > 0 && hits[0].uv) {
        isPaintingRef.current = true;
        currentStrokeRef.current = null;
        lastHitPosRef.current = null;
        sprayAtPointer(ndc);
      }
    }
  }, [mode, sprayAtPointer, getPointerNDC]);

  const handlePointerMove = useCallback((e) => {
    if (mode !== 'spray' || !isPaintingRef.current) return;
    // Touch: if a second finger appears mid-stroke, stop painting and let OrbitControls take over
    if (e.touches && e.touches.length > 1) {
      isPaintingRef.current = false;
      return;
    }
    const now = performance.now();
    if (now - lastMoveRef.current < 8) return;
    lastMoveRef.current = now;
    sprayAtPointer(getPointerNDC(e));
  }, [mode, sprayAtPointer, getPointerNDC]);

  const handlePointerUp = useCallback((e) => {
    if (mode !== 'spray') return;
    // If remaining touches > 0 (finger lifted but another still down), don't end stroke
    if (e.touches && e.touches.length > 0) return;
    isPaintingRef.current = false;
    lastHitPosRef.current = null;
    // Queue locally — don't push to Firebase yet
    if (currentStrokeRef.current && currentStrokeRef.current.points.length > 0) {
      localStrokesRef.current.push(currentStrokeRef.current);
    }
    currentStrokeRef.current = null;
  }, [mode]);

  // ── Undo last local stroke (before save: just drop from queue + redraw) ──
  const handleUndo = useCallback(() => {
    if (localStrokesRef.current.length > 0) {
      // Unsaved stroke — just remove from queue and redraw from Firebase state
      localStrokesRef.current.pop();
      redrawCanvas(strokesRef.current);
      // Re-paint remaining local strokes on top
      const ctx  = graffitiCtxRef.current;
      const size = GRAFFITI_CANVAS_SIZE;
      for (const s of localStrokesRef.current) paintStroke(ctx, s, size);
      textureDirtyRef.current = true;
    } else {
      // All saved — undo last pushed key from Firebase
      const key = undoStackRef.current.pop();
      if (!key) return;
      remove(ref(database, `${FIREBASE_PATH}/${key}`)).catch(console.error);
    }
  }, [redrawCanvas]);

  // ── Save — push all queued local strokes to Firebase ─────────────────────
  const handleSave = useCallback(async () => {
    const strokes = localStrokesRef.current.splice(0); // drain queue
    if (strokes.length === 0) return;
    const dbRef = ref(database, FIREBASE_PATH);
    for (const stroke of strokes) {
      const snap = await push(dbRef, stroke).catch(console.error);
      if (snap) undoStackRef.current.push(snap.key);
    }
  }, []);

  // ── Erase all ─────────────────────────────────────────────────────────────
  const handleErase = useCallback(async () => {
    if (!window.confirm('Erase all graffiti? This clears everyone\'s tags.')) return;
    await remove(ref(database, FIREBASE_PATH)).catch(console.error);
    undoStackRef.current = [];
    localStrokesRef.current = [];
    const ctx = graffitiCtxRef.current;
    if (ctx) ctx.clearRect(0, 0, GRAFFITI_CANVAS_SIZE, GRAFFITI_CANVAS_SIZE);
    if (graffitiTextureRef.current) graffitiTextureRef.current.needsUpdate = true;
  }, []);

  // ── Brush button: enter spray + open palette; if already spraying toggle palette;
  //    if palette is open and clicked again → exit spray mode entirely ──
  const handlePaletteToggle = useCallback(() => {
    if (mode === 'spray') {
      setShowPalette((v) => {
        if (v) {
          // palette was open → close it and exit spray
          setMode('orbit');
          return false;
        }
        // palette was hidden → re-open it
        return true;
      });
    } else {
      setMode('spray');
      setShowPalette(true);
    }
  }, [mode]);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div style={{ width: '100vw', height: '100vh', background: '#fff', position: 'relative', overflow: 'hidden' }}>

      {/* Loading overlay */}
      {loading && (
        <div style={{
          position: 'absolute', inset: 0, zIndex: 100,
          background: '#fff', display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: '20px',
        }}>
          <video autoPlay loop muted playsInline
            style={{ width: '75px', height: '75px' }}
            onLoadedData={(e) => e.target.play().catch(() => {})}
          >
            <source src="/charging_gif.mp4" type="video/mp4" />
          </video>
          <div style={{ color: '#000', fontFamily: 'monospace', fontSize: '13px', letterSpacing: '0.1em' }}>
            {statusMsg}
          </div>
        </div>
      )}

      {/* Three.js canvas mount */}
      <div
        ref={mountRef}
        onMouseDown={handlePointerDown}
        onMouseMove={handlePointerMove}
        onMouseUp={handlePointerUp}
        onMouseLeave={handlePointerUp}
        onTouchStart={handlePointerDown}
        onTouchMove={handlePointerMove}
        onTouchEnd={handlePointerUp}
        onContextMenu={(e) => { if (mode === 'spray') e.preventDefault(); }}
        style={{ width: '100%', height: '100%', cursor: mode === 'spray' ? 'crosshair' : 'grab' }}
      />

      {/* Top-right vertical toolbar */}
      {!loading && (
        <div style={{
          position: 'absolute', top: 20, right: 20,
          display: 'flex', flexDirection: 'column', gap: 10,
          zIndex: 10, userSelect: 'none',
        }}>
          <IconBtn title="paint the dolphin" active={mode === 'spray'} onClick={handlePaletteToggle}>
            ✦
          </IconBtn>
          <IconBtn title="undo last stroke" active={false} onClick={handleUndo}>
            ↺
          </IconBtn>
          <IconBtn title="save your tags to the wall" active={false} onClick={handleSave}>
            ⊞
          </IconBtn>
          <IconBtn title="erase all graffiti (everyone's)" active={false} onClick={handleErase}>
            ⊟
          </IconBtn>
        </div>
      )}

      {/* Colour wheel + size — shown when spray mode is active and palette is open */}
      {!loading && mode === 'spray' && showPalette && (
        <div style={{
          position: 'absolute', top: 20, right: 80,
          zIndex: 10, userSelect: 'none',
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16,
          background: 'rgba(255,255,255,0.96)',
          borderRadius: 18,
          padding: '18px 18px 16px',
          boxShadow: '0 8px 32px rgba(0,0,0,0.16), 0 1px 4px rgba(0,0,0,0.08)',
          border: '1px solid rgba(0,0,0,0.07)',
        }}>
          <ColorWheel color={color} onChange={setColor} />

          {/* Brush size slider */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
            <span style={{ fontFamily: 'monospace', fontSize: 11, color: '#888', whiteSpace: 'nowrap' }}>size</span>
            <input
              type="range" min="0.004" max="0.035" step="0.001"
              value={brushSize}
              onChange={(e) => setBrushSize(parseFloat(e.target.value))}
              style={{ flex: 1, accentColor: '#000' }}
            />
          </div>
        </div>
      )}

    </div>
  );
};

export default Dolphin;
