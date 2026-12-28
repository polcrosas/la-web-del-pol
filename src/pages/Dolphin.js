import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { database } from '../firebase';
import { ref, onValue, push, remove, get } from 'firebase/database';

// ─── Constants ────────────────────────────────────────────────────────────────
const BEACH_SPZ_URL = 'https://cati-eclipse.s3.eu-west-2.amazonaws.com/full_res.spz';
const DOLPHIN_GLB_URL = 'https://cati-eclipse.s3.eu-west-2.amazonaws.com/dolphin.glb';
const GRAFFITI_CANVAS_SIZE = 2048;
const SPRAY_RADIUS = 40;       // px on the graffiti canvas
const SPRAY_DENSITY = 60;      // dots per spray event
const FIREBASE_PATH = 'dolphin/strokes';

// ─── Colour palette ───────────────────────────────────────────────────────────
const COLORS = [
  '#ff2222', '#ff8800', '#ffee00', '#22ff44',
  '#00ccff', '#aa44ff', '#ffffff', '#000000',
];

// ─── Helpers ──────────────────────────────────────────────────────────────────
function uvToCanvas(u, v, size) {
  return { x: u * size, y: (1 - v) * size };
}

function paintStroke(ctx, stroke, size) {
  const { points, color, radius } = stroke;
  if (!points || points.length === 0) return;
  ctx.fillStyle = color;
  for (const pt of points) {
    const { x, y } = uvToCanvas(pt.u, pt.v, size);
    for (let i = 0; i < SPRAY_DENSITY; i++) {
      const angle = Math.random() * Math.PI * 2;
      const r = Math.random() * radius * size;
      ctx.beginPath();
      ctx.arc(x + Math.cos(angle) * r, y + Math.sin(angle) * r, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

// ─── Component ────────────────────────────────────────────────────────────────
const Dolphin = () => {
  const mountRef = useRef(null);
  const rendererRef = useRef(null);
  const sparkRef = useRef(null);
  const sceneRef = useRef(null);
  const cameraRef = useRef(null);
  const controlsRef = useRef(null);
  const animFrameRef = useRef(null);
  const dolphinMeshRef = useRef(null);       // THREE.Mesh (dolphin)
  const graffitiCanvasRef = useRef(null);    // HTMLCanvasElement
  const graffitiCtxRef = useRef(null);
  const graffitiTextureRef = useRef(null);   // THREE.CanvasTexture
  const raycasterRef = useRef(new THREE.Raycaster());
  const pointerRef = useRef(new THREE.Vector2());
  const isPaintingRef = useRef(false);
  const currentStrokeRef = useRef(null);     // { points, color, radius }
  const strokesRef = useRef({});             // keyed by Firebase push id

  const [mode, setMode] = useState('orbit');   // 'orbit' | 'spray'
  const [color, setColor] = useState('#ff2222');
  const [brushSize, setBrushSize] = useState(0.015); // fraction of canvas
  const [loading, setLoading] = useState(true);
  const [loadingProgress, setLoadingProgress] = useState(0);
  const [statusMsg, setStatusMsg] = useState('loading scene…');

  // ── Redraw entire graffiti canvas from stored strokes ──────────────────────
  const redrawCanvas = useCallback((strokes) => {
    const ctx = graffitiCtxRef.current;
    const size = GRAFFITI_CANVAS_SIZE;
    if (!ctx) return;
    ctx.clearRect(0, 0, size, size);
    for (const id of Object.keys(strokes)) {
      paintStroke(ctx, strokes[id], size);
    }
    if (graffitiTextureRef.current) graffitiTextureRef.current.needsUpdate = true;
  }, []);

  // ── Firebase: listen for remote strokes ───────────────────────────────────
  useEffect(() => {
    const dbRef = ref(database, FIREBASE_PATH);
    const unsub = onValue(dbRef, (snapshot) => {
      const data = snapshot.val() || {};
      strokesRef.current = data;
      redrawCanvas(data);
    });
    return () => unsub();
  }, [redrawCanvas]);

  // ── Main Three.js / Spark setup ───────────────────────────────────────────
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    // ── Renderer ──────────────────────────────────────────────────────────
    const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // ── Spark ─────────────────────────────────────────────────────────────
    const spark = new SparkRenderer({ renderer });
    sparkRef.current = spark;

    // ── Scene & Camera ────────────────────────────────────────────────────
    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(
      60,
      container.clientWidth / container.clientHeight,
      0.01,
      500
    );
    camera.position.set(0, 0.5, 3);
    cameraRef.current = camera;

    // ── Lighting (for the dolphin mesh) ───────────────────────────────────
    const ambient = new THREE.AmbientLight(0xffffff, 0.6);
    scene.add(ambient);
    const sun = new THREE.DirectionalLight(0xfff5e0, 1.2);
    sun.position.set(5, 8, 5);
    scene.add(sun);

    // ── OrbitControls ─────────────────────────────────────────────────────
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 0.5;
    controls.maxDistance = 20;
    controlsRef.current = controls;

    // ── Graffiti canvas texture ────────────────────────────────────────────
    const grafCanvas = document.createElement('canvas');
    grafCanvas.width = GRAFFITI_CANVAS_SIZE;
    grafCanvas.height = GRAFFITI_CANVAS_SIZE;
    const grafCtx = grafCanvas.getContext('2d');
    graffitiCanvasRef.current = grafCanvas;
    graffitiCtxRef.current = grafCtx;

    const grafTexture = new THREE.CanvasTexture(grafCanvas);
    grafTexture.colorSpace = THREE.SRGBColorSpace;
    graffitiTextureRef.current = grafTexture;

    // ── Load assets ───────────────────────────────────────────────────────
    let splatLoaded = false;
    let gltfLoaded = false;

    const checkAllLoaded = () => {
      if (splatLoaded && gltfLoaded) {
        setLoading(false);
        setStatusMsg('');
      }
    };

    // Beach splat — fetch bytes manually to avoid CORS issues in Spark's worker
    setStatusMsg('loading beach…');
    let splatMesh;
    (async () => {
      try {
        const resp = await fetch(BEACH_SPZ_URL);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const total = parseInt(resp.headers.get('content-length') || '0', 10);
        let loaded = 0;
        const reader = resp.body.getReader();
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.byteLength;
          if (total > 0) setLoadingProgress(Math.round((loaded / total) * 50));
        }
        const fileBytes = new Uint8Array(chunks.reduce((acc, c) => acc + c.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) { fileBytes.set(chunk, offset); offset += chunk.byteLength; }

        splatMesh = new SplatMesh({
          fileBytes,
          fileName: 'full_res.spz',
          onLoad: () => {
            splatLoaded = true;
            setLoadingProgress(prev => Math.max(prev, 50));
            setStatusMsg('loading dolphin…');
            checkAllLoaded();
          },
        });
        scene.add(splatMesh);
      } catch (err) {
        console.error('Splat load error:', err);
        // Still allow dolphin to show even if splat fails
        splatLoaded = true;
        checkAllLoaded();
      }
    })();

    // Dolphin GLB
    const gltfLoader = new GLTFLoader();
    gltfLoader.load(
      DOLPHIN_GLB_URL,
      (gltf) => {
        const model = gltf.scene;

        // Collect all meshes and apply graffiti texture as a decal overlay
        model.traverse((child) => {
          if (child.isMesh) {
            // Keep original material but add graffiti as an overlay via
            // a second material layer using MeshBasicMaterial blended on top.
            // We replace the material with a custom one that blends the original
            // albedo with the graffiti canvas.
            const origMap = child.material?.map || null;

            child.material = new THREE.MeshStandardMaterial({
              map: origMap,
              roughness: 0.6,
              metalness: 0.05,
            });

            // Graffiti overlay mesh (same geometry, transparent canvas texture)
            const overlayMat = new THREE.MeshBasicMaterial({
              map: grafTexture,
              transparent: true,
              depthWrite: false,
              blending: THREE.NormalBlending,
            });
            const overlayMesh = new THREE.Mesh(child.geometry, overlayMat);
            overlayMesh.renderOrder = 1;
            child.add(overlayMesh);

            dolphinMeshRef.current = child; // last mesh wins; fine for single-mesh GLBs
          }
        });

        scene.add(model);
        gltfLoaded = true;
        setLoadingProgress(100);
        checkAllLoaded();
      },
      (xhr) => {
        if (xhr.total > 0) {
          setLoadingProgress(50 + Math.round((xhr.loaded / xhr.total) * 50));
        }
      },
      (err) => {
        console.error('GLTFLoader error', err);
        gltfLoaded = true;
        checkAllLoaded();
      }
    );

    // ── Render loop ───────────────────────────────────────────────────────
    let needsRender = true;
    spark.onDirty = () => { needsRender = true; };

    const animate = () => {
      animFrameRef.current = requestAnimationFrame(animate);
      controls.update();
      if (needsRender || controls.enabled) {
        spark.render(scene, camera);
        needsRender = false;
      }
    };
    animate();

    // ── Resize ────────────────────────────────────────────────────────────
    const onResize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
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
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Toggle orbit vs spray ─────────────────────────────────────────────────
  useEffect(() => {
    if (!controlsRef.current) return;
    controlsRef.current.enabled = mode === 'orbit';
  }, [mode]);

  // ── Pointer helpers ───────────────────────────────────────────────────────
  const getPointerNDC = useCallback((e) => {
    const rect = mountRef.current.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
  }, []);

  const sprayAtPointer = useCallback((ndc) => {
    const raycaster = raycasterRef.current;
    raycaster.setFromCamera(ndc, cameraRef.current);
    const dolphin = dolphinMeshRef.current;
    if (!dolphin) return;

    // Build world matrix for raycasting
    dolphin.updateWorldMatrix(true, false);
    const hits = raycaster.intersectObject(dolphin, false);
    if (hits.length === 0) return;

    const hit = hits[0];
    if (!hit.uv) return;

    const pt = { u: hit.uv.x, v: hit.uv.y };

    // Accumulate into current stroke
    if (!currentStrokeRef.current) {
      currentStrokeRef.current = { points: [], color, radius: brushSize };
    }
    currentStrokeRef.current.points.push(pt);

    // Paint immediately on local canvas
    const ctx = graffitiCtxRef.current;
    const size = GRAFFITI_CANVAS_SIZE;
    const { x, y } = uvToCanvas(pt.u, pt.v, size);
    ctx.fillStyle = color;
    for (let i = 0; i < SPRAY_DENSITY; i++) {
      const angle = Math.random() * Math.PI * 2;
      const r = Math.random() * brushSize * size;
      ctx.beginPath();
      ctx.arc(x + Math.cos(angle) * r, y + Math.sin(angle) * r, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (graffitiTextureRef.current) graffitiTextureRef.current.needsUpdate = true;
  }, [color, brushSize]);

  // ── Pointer events ────────────────────────────────────────────────────────
  const handlePointerDown = useCallback((e) => {
    if (mode !== 'spray') return;
    isPaintingRef.current = true;
    currentStrokeRef.current = null;
    sprayAtPointer(getPointerNDC(e));
  }, [mode, sprayAtPointer, getPointerNDC]);

  const handlePointerMove = useCallback((e) => {
    if (mode !== 'spray' || !isPaintingRef.current) return;
    sprayAtPointer(getPointerNDC(e));
  }, [mode, sprayAtPointer, getPointerNDC]);

  const handlePointerUp = useCallback(() => {
    if (mode !== 'spray') return;
    isPaintingRef.current = false;
    // Persist stroke to Firebase
    if (currentStrokeRef.current && currentStrokeRef.current.points.length > 0) {
      const dbRef = ref(database, FIREBASE_PATH);
      push(dbRef, currentStrokeRef.current).catch(console.error);
    }
    currentStrokeRef.current = null;
  }, [mode]);

  // ── Buff (erase all) ──────────────────────────────────────────────────────
  const handleBuff = useCallback(async () => {
    if (!window.confirm('Buff all graffiti? This clears everyone\'s tags.')) return;
    const dbRef = ref(database, FIREBASE_PATH);
    await remove(dbRef).catch(console.error);
    const ctx = graffitiCtxRef.current;
    if (ctx) ctx.clearRect(0, 0, GRAFFITI_CANVAS_SIZE, GRAFFITI_CANVAS_SIZE);
    if (graffitiTextureRef.current) graffitiTextureRef.current.needsUpdate = true;
  }, []);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div style={{ width: '100vw', height: '100vh', background: '#000', position: 'relative', overflow: 'hidden' }}>

      {/* Loading overlay */}
      {loading && (
        <div style={{
          position: 'absolute', inset: 0, zIndex: 100,
          background: '#000', display: 'flex', flexDirection: 'column',
          alignItems: 'center', justifyContent: 'center', gap: '20px'
        }}>
          <video
            autoPlay loop muted playsInline
            style={{ width: '75px', height: '75px' }}
            onLoadedData={(e) => e.target.play().catch(() => {})}
          >
            <source src="/charging_gif.mp4" type="video/mp4" />
          </video>
          <div style={{ color: '#fff', fontFamily: 'monospace', fontSize: '13px', letterSpacing: '0.1em' }}>
            {statusMsg}
          </div>
          <div style={{
            width: '200px', height: '2px', background: '#333', borderRadius: '1px'
          }}>
            <div style={{
              width: `${loadingProgress}%`, height: '100%',
              background: '#fff', borderRadius: '1px',
              transition: 'width 0.3s ease'
            }} />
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
        style={{
          width: '100%', height: '100%',
          cursor: mode === 'spray' ? 'crosshair' : 'grab',
        }}
      />

      {/* UI overlay */}
      {!loading && (
        <div style={{
          position: 'absolute', bottom: '24px', left: '50%',
          transform: 'translateX(-50%)',
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px',
          userSelect: 'none',
        }}>
          {/* Mode toggle */}
          <div style={{ display: 'flex', gap: '8px' }}>
            {['orbit', 'spray'].map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                style={{
                  padding: '8px 20px',
                  border: '1px solid #fff',
                  background: mode === m ? '#fff' : 'transparent',
                  color: mode === m ? '#000' : '#fff',
                  fontFamily: 'monospace',
                  fontSize: '13px',
                  cursor: 'pointer',
                  letterSpacing: '0.08em',
                }}
              >
                {m === 'orbit' ? '⟳ orbit' : '✦ spray'}
              </button>
            ))}
            <button
              onClick={handleBuff}
              style={{
                padding: '8px 20px',
                border: '1px solid #ff4444',
                background: 'transparent',
                color: '#ff4444',
                fontFamily: 'monospace',
                fontSize: '13px',
                cursor: 'pointer',
                letterSpacing: '0.08em',
              }}
            >
              buff
            </button>
          </div>

          {/* Colour + size (only visible in spray mode) */}
          {mode === 'spray' && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
              <div style={{ display: 'flex', gap: '6px' }}>
                {COLORS.map((c) => (
                  <div
                    key={c}
                    onClick={() => setColor(c)}
                    style={{
                      width: '22px', height: '22px',
                      background: c,
                      border: color === c ? '2px solid #fff' : '2px solid transparent',
                      borderRadius: '50%',
                      cursor: 'pointer',
                      boxShadow: color === c ? '0 0 0 1px #000' : 'none',
                    }}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ color: '#aaa', fontFamily: 'monospace', fontSize: '11px' }}>size</span>
                <input
                  type="range" min="0.005" max="0.05" step="0.001"
                  value={brushSize}
                  onChange={(e) => setBrushSize(parseFloat(e.target.value))}
                  style={{ width: '100px', accentColor: '#fff' }}
                />
              </div>
            </div>
          )}

          {/* Title */}
          <div style={{
            color: 'rgba(255,255,255,0.4)',
            fontFamily: 'monospace', fontSize: '11px', letterSpacing: '0.12em',
            marginTop: '4px',
          }}>
            ecco aftermath — collaborative graffiti shrine
          </div>
        </div>
      )}
    </div>
  );
};

export default Dolphin;
