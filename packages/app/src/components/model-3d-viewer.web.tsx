import { Box, Grid3x3, Moon, RotateCcw, RotateCw, Sparkles, Sun } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type * as ThreeTypes from "three";
import type { OrbitControls as OrbitControlsType } from "three/examples/jsm/controls/OrbitControls.js";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { isAllowedGltfResourceUrl, MAX_MODEL_3D_CLIENT_BYTES } from "./model-3d-url";
import type { Model3dLightingPreset, Model3dViewerProps } from "./model-3d-viewer";

export type { Model3dLightingPreset, Model3dViewerProps };

const ThemedBox = withUnistyles(Box);
const ThemedGrid = withUnistyles(Grid3x3);
const ThemedSun = withUnistyles(Sun);
const ThemedMoon = withUnistyles(Moon);
const ThemedSparkles = withUnistyles(Sparkles);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedRotateCcw = withUnistyles(RotateCcw);

const LIGHTING_ORDER: readonly Model3dLightingPreset[] = ["studio", "daylight", "dark"];
const LIGHTING_LABELS: Record<Model3dLightingPreset, string> = {
  studio: "Studio",
  daylight: "Daylight",
  dark: "Dark",
};

interface LightingPalette {
  background: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  keyColor: number;
  keyIntensity: number;
  fillColor: number;
  fillIntensity: number;
  rimColor: number;
  rimIntensity: number;
}

const LIGHTING_PALETTES: Record<Model3dLightingPreset, LightingPalette> = {
  studio: {
    background: 0x161922,
    hemiSky: 0xf4f7ff,
    hemiGround: 0x262c3a,
    hemiIntensity: 1.0,
    keyColor: 0xffffff,
    keyIntensity: 2.2,
    fillColor: 0xdbeafe,
    fillIntensity: 1.0,
    rimColor: 0x93c5fd,
    rimIntensity: 1.1,
  },
  daylight: {
    background: 0xe8edf5,
    hemiSky: 0xffffff,
    hemiGround: 0x94a3b8,
    hemiIntensity: 1.25,
    keyColor: 0xfff7ed,
    keyIntensity: 2.4,
    fillColor: 0xe0f2fe,
    fillIntensity: 0.9,
    rimColor: 0xffffff,
    rimIntensity: 0.7,
  },
  dark: {
    background: 0x090b10,
    hemiSky: 0x64748b,
    hemiGround: 0x0f172a,
    hemiIntensity: 0.55,
    keyColor: 0xf8fafc,
    keyIntensity: 1.9,
    fillColor: 0x38bdf8,
    fillIntensity: 0.75,
    rimColor: 0xa78bfa,
    rimIntensity: 1.4,
  },
};

interface ViewerRig {
  THREE: typeof ThreeTypes;
  scene: ThreeTypes.Scene;
  camera: ThreeTypes.PerspectiveCamera;
  controls: OrbitControlsType;
  hemi: ThreeTypes.HemisphereLight;
  keyLight: ThreeTypes.DirectionalLight;
  fillLight: ThreeTypes.DirectionalLight;
  rimLight: ThreeTypes.DirectionalLight;
  grid: ThreeTypes.GridHelper | null;
  modelRoot: ThreeTypes.Object3D | null;
  defaultCameraPos: ThreeTypes.Vector3;
  defaultTarget: ThreeTypes.Vector3;
  requestRender: () => void;
}

const hudIcon = () => ({ color: "#F8FAFC" });
const hudActiveIcon = () => ({ color: "#38BDF8" });
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function applyLightingPalette(rig: ViewerRig, preset: Model3dLightingPreset): void {
  const palette = LIGHTING_PALETTES[preset];
  rig.scene.background = new rig.THREE.Color(palette.background);
  rig.hemi.color.setHex(palette.hemiSky);
  rig.hemi.groundColor.setHex(palette.hemiGround);
  rig.hemi.intensity = palette.hemiIntensity;
  rig.keyLight.color.setHex(palette.keyColor);
  rig.keyLight.intensity = palette.keyIntensity;
  rig.fillLight.color.setHex(palette.fillColor);
  rig.fillLight.intensity = palette.fillIntensity;
  rig.rimLight.color.setHex(palette.rimColor);
  rig.rimLight.intensity = palette.rimIntensity;
}

function applyModelWireframe(root: ThreeTypes.Object3D | null, enabled: boolean): void {
  if (!root) return;
  root.traverse((node) => {
    const mesh = node as ThreeTypes.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of materials) {
      if ("wireframe" in mat) {
        (mat as ThreeTypes.MeshStandardMaterial).wireframe = enabled;
      }
    }
  });
}

function disposeObject3D(root: ThreeTypes.Object3D | null): void {
  if (!root) return;
  root.traverse((node) => {
    const candidate = node as ThreeTypes.Object3D & {
      isMesh?: boolean;
      isLine?: boolean;
      isPoints?: boolean;
      geometry?: ThreeTypes.BufferGeometry;
      material?: ThreeTypes.Material | ThreeTypes.Material[];
    };
    if (!candidate.isMesh && !candidate.isLine && !candidate.isPoints) return;
    candidate.geometry?.dispose();
    if (!candidate.material) return;
    const materials = Array.isArray(candidate.material) ? candidate.material : [candidate.material];
    for (const mat of materials) {
      if (!mat) continue;
      for (const value of Object.values(mat as unknown as Record<string, unknown>)) {
        if (value && typeof value === "object" && "isTexture" in value) {
          (value as ThreeTypes.Texture).dispose();
        }
      }
      mat.dispose();
    }
  });
}

function frameLoadedModel(rig: ViewerRig, root: ThreeTypes.Object3D, showGrid: boolean): void {
  const { THREE, camera, controls, scene } = rig;
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  root.position.x -= center.x;
  root.position.z -= center.z;
  root.position.y -= box.min.y;

  const framedBox = new THREE.Box3().setFromObject(root);
  const sphere = framedBox.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.25);
  const fovRad = (camera.fov * Math.PI) / 180;
  const fitDistance = (radius / Math.sin(fovRad / 2)) * 1.15;

  const target = new THREE.Vector3(0, Math.max(size.y * 0.45, 0.01), 0);
  const direction = new THREE.Vector3(1.1, 0.68, 1.35).normalize();
  const cameraPos = target.clone().addScaledVector(direction, fitDistance);

  camera.near = Math.max(radius / 500, 0.005);
  camera.far = Math.max(radius * 100, 500);
  camera.position.copy(cameraPos);
  camera.updateProjectionMatrix();

  controls.target.copy(target);
  controls.minDistance = radius * 0.35;
  controls.maxDistance = radius * 12;
  controls.update();

  rig.defaultCameraPos.copy(cameraPos);
  rig.defaultTarget.copy(target);

  const gridSize = Math.max(Math.ceil(radius * 4), 4);
  const grid = new THREE.GridHelper(gridSize, 12, 0x475569, 0x334155);
  grid.visible = showGrid;
  scene.add(grid);
  rig.grid = grid;
}

function LightingIcon({ preset }: { preset: Model3dLightingPreset }) {
  if (preset === "daylight") return <ThemedSun size={13} uniProps={hudIcon} />;
  if (preset === "dark") return <ThemedMoon size={13} uniProps={hudIcon} />;
  return <ThemedSparkles size={13} uniProps={hudIcon} />;
}

function ViewerControlsBar({
  compact,
  lighting,
  wireframe,
  showGrid,
  autoSpin,
  onCycleLighting,
  onToggleWireframe,
  onToggleGrid,
  onToggleSpin,
  onResetCamera,
}: {
  compact: boolean;
  lighting: Model3dLightingPreset;
  wireframe: boolean;
  showGrid: boolean;
  autoSpin: boolean;
  onCycleLighting: () => void;
  onToggleWireframe: () => void;
  onToggleGrid: () => void;
  onToggleSpin: () => void;
  onResetCamera: () => void;
}) {
  return (
    <View style={styles.controlsBar} testID="model-3d-controls">
      <PressHighlight
        onPress={onCycleLighting}
        style={styles.controlChip}
        accessibilityRole="button"
        accessibilityLabel={`Lighting: ${LIGHTING_LABELS[lighting]}`}
        testID="model-3d-lighting"
      >
        <LightingIcon preset={lighting} />
        {!compact ? <Text style={styles.controlText}>{LIGHTING_LABELS[lighting]}</Text> : null}
      </PressHighlight>
      <PressHighlight
        onPress={onToggleWireframe}
        style={[styles.controlChip, wireframe && styles.controlChipActive]}
        accessibilityRole="button"
        accessibilityLabel={wireframe ? "Disable wireframe" : "Enable wireframe"}
        testID="model-3d-wireframe"
      >
        <ThemedBox size={13} uniProps={wireframe ? hudActiveIcon : hudIcon} />
        {!compact ? <Text style={styles.controlText}>Wire</Text> : null}
      </PressHighlight>
      <PressHighlight
        onPress={onToggleGrid}
        style={[styles.controlChip, showGrid && styles.controlChipActive]}
        accessibilityRole="button"
        accessibilityLabel={showGrid ? "Hide floor grid" : "Show floor grid"}
        testID="model-3d-grid"
      >
        <ThemedGrid size={13} uniProps={showGrid ? hudActiveIcon : hudIcon} />
        {!compact ? <Text style={styles.controlText}>Grid</Text> : null}
      </PressHighlight>
      <PressHighlight
        onPress={onToggleSpin}
        style={[styles.controlChip, autoSpin && styles.controlChipActive]}
        accessibilityRole="button"
        accessibilityLabel={autoSpin ? "Pause turntable rotation" : "Auto-rotate model"}
        testID="model-3d-spin"
      >
        <ThemedRotateCw size={13} uniProps={autoSpin ? hudActiveIcon : hudIcon} />
        {!compact ? <Text style={styles.controlText}>Spin</Text> : null}
      </PressHighlight>
      <PressHighlight
        onPress={onResetCamera}
        style={styles.controlChip}
        accessibilityRole="button"
        accessibilityLabel="Reset camera framing"
        testID="model-3d-reset"
      >
        <ThemedRotateCcw size={13} uniProps={hudIcon} />
        {!compact ? <Text style={styles.controlText}>Reset</Text> : null}
      </PressHighlight>
    </View>
  );
}

/**
 * Interactive WebGL glTF/GLB viewer powered by lazy-loaded Three.js. Supports touch orbit,
 * pinch-zoom, lighting presets, wireframe inspection, ground grid, and auto-fit framing.
 */
export function Model3dViewer({ uri, label, compact = false, height, testID }: Model3dViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const rigRef = useRef<ViewerRig | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [lighting, setLighting] = useState<Model3dLightingPreset>("studio");
  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(!compact);
  const [autoSpin, setAutoSpin] = useState(false);

  const lightingRef = useRef(lighting);
  const wireframeRef = useRef(wireframe);
  const showGridRef = useRef(showGrid);
  const autoSpinRef = useRef(autoSpin);
  lightingRef.current = lighting;
  wireframeRef.current = wireframe;
  showGridRef.current = showGrid;
  autoSpinRef.current = autoSpin;

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let cancelled = false;
    let failed = false;
    let contextLost = false;
    let rafId = 0;
    let observer: ResizeObserver | null = null;
    let renderer: ThreeTypes.WebGLRenderer | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let stopAutoSpinListener: (() => void) | null = null;
    let controlsChangeListener: (() => void) | null = null;
    let handleVisibilityChange: (() => void) | null = null;
    let handleContextLost: ((event: Event) => void) | null = null;
    let handleContextRestored: (() => void) | null = null;
    const abort = new AbortController();

    const releaseGpu = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      observer?.disconnect();
      observer = null;
      if (handleVisibilityChange) {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
        handleVisibilityChange = null;
      }
      if (canvas) {
        if (handleContextLost) canvas.removeEventListener("webglcontextlost", handleContextLost);
        if (handleContextRestored)
          canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      }
      const rig = rigRef.current;
      if (rig) {
        if (stopAutoSpinListener) rig.controls.removeEventListener("start", stopAutoSpinListener);
        if (controlsChangeListener)
          rig.controls.removeEventListener("change", controlsChangeListener);
        rig.controls.dispose();
        disposeObject3D(rig.modelRoot);
        if (rig.grid) {
          rig.grid.geometry.dispose();
          if (Array.isArray(rig.grid.material)) {
            for (const m of rig.grid.material) m.dispose();
          } else {
            rig.grid.material.dispose();
          }
        }
        rigRef.current = null;
      }
      if (renderer) {
        renderer.forceContextLoss();
        renderer.dispose();
        renderer = null;
      }
      canvas?.remove();
      canvas = null;
    };

    setStatus("loading");
    setErrorText(null);

    void (async () => {
      try {
        const [THREE, { GLTFLoader }, { OrbitControls }] = await Promise.all([
          import("three"),
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          import("three/examples/jsm/controls/OrbitControls.js"),
        ]);
        if (cancelled) return;

        const width = Math.max(container.clientWidth, 180);
        const initialHeight = Math.max(container.clientHeight, compact ? 180 : 280);

        renderer = new THREE.WebGLRenderer({
          antialias: true,
          alpha: false,
          powerPreference: "high-performance",
        });
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, initialHeight, false);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = 1.05;

        canvas = renderer.domElement;
        canvas.style.width = "100%";
        canvas.style.height = "100%";
        canvas.style.display = "block";
        canvas.style.touchAction = compact ? "pan-y" : "none";
        container.replaceChildren(canvas);

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(42, width / initialHeight, 0.01, 500);
        const controls = new OrbitControls(camera, canvas);
        controls.enableDamping = false;
        controls.enableZoom = !compact;
        controls.autoRotate = autoSpinRef.current;
        controls.autoRotateSpeed = 2.0;

        const canRender = () =>
          !cancelled &&
          !failed &&
          !contextLost &&
          Boolean(renderer) &&
          document.visibilityState === "visible" &&
          container.clientWidth > 0 &&
          container.clientHeight > 0;

        const renderFrame = () => {
          rafId = 0;
          if (!canRender() || !renderer) return;
          controls.update();
          renderer.render(scene, camera);
          if (autoSpinRef.current) {
            rafId = window.requestAnimationFrame(renderFrame);
          }
        };

        const requestRender = () => {
          if (rafId || !canRender()) return;
          rafId = window.requestAnimationFrame(renderFrame);
        };

        stopAutoSpinListener = () => {
          if (controls.autoRotate) {
            controls.autoRotate = false;
            setAutoSpin(false);
          }
        };
        controlsChangeListener = () => requestRender();
        controls.addEventListener("start", stopAutoSpinListener);
        controls.addEventListener("change", controlsChangeListener);

        handleVisibilityChange = () => {
          if (document.visibilityState === "hidden") {
            if (rafId) {
              window.cancelAnimationFrame(rafId);
              rafId = 0;
            }
          } else {
            requestRender();
          }
        };
        document.addEventListener("visibilitychange", handleVisibilityChange);

        handleContextLost = (event: Event) => {
          event.preventDefault();
          contextLost = true;
          if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
          setErrorText("3D graphics context was paused by the browser.");
          setStatus("error");
        };
        handleContextRestored = () => {
          contextLost = false;
          setErrorText(null);
          setStatus("ready");
          requestRender();
        };
        canvas.addEventListener("webglcontextlost", handleContextLost);
        canvas.addEventListener("webglcontextrestored", handleContextRestored);

        const hemi = new THREE.HemisphereLight(0xf4f7ff, 0x262c3a, 1.0);
        const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
        keyLight.position.set(5, 8, 6);
        const fillLight = new THREE.DirectionalLight(0xdbeafe, 1.0);
        fillLight.position.set(-5, 3, 4);
        const rimLight = new THREE.DirectionalLight(0x93c5fd, 1.1);
        rimLight.position.set(-2, 5, -6);
        scene.add(hemi, keyLight, fillLight, rimLight);

        const rig: ViewerRig = {
          THREE,
          scene,
          camera,
          controls,
          hemi,
          keyLight,
          fillLight,
          rimLight,
          grid: null,
          modelRoot: null,
          defaultCameraPos: new THREE.Vector3(2, 1.5, 2.5),
          defaultTarget: new THREE.Vector3(0, 0, 0),
          requestRender,
        };
        applyLightingPalette(rig, lightingRef.current);
        rigRef.current = rig;

        const resize = () => {
          if (!renderer || !container) return;
          const nextW = container.clientWidth;
          const nextH = container.clientHeight;
          if (nextW <= 0 || nextH <= 0) {
            if (rafId) {
              window.cancelAnimationFrame(rafId);
              rafId = 0;
            }
            return;
          }
          camera.aspect = nextW / nextH;
          camera.updateProjectionMatrix();
          renderer.setSize(nextW, nextH, false);
          requestRender();
        };
        observer = new ResizeObserver(resize);
        observer.observe(container);

        const response = await fetch(uri, { signal: abort.signal, credentials: "omit" });
        if (!response.ok) {
          throw new Error(`Could not load 3D model (HTTP ${response.status}).`);
        }
        const declaredSize = Number(response.headers.get("content-length"));
        if (Number.isFinite(declaredSize) && declaredSize > MAX_MODEL_3D_CLIENT_BYTES) {
          throw new Error("3D model exceeds the 50 MB inline preview limit.");
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > MAX_MODEL_3D_CLIENT_BYTES) {
          throw new Error("3D model exceeds the 50 MB inline preview limit.");
        }
        if (cancelled) return;

        const baseUrl = uri.slice(0, uri.lastIndexOf("/") + 1);
        const manager = new THREE.LoadingManager();
        manager.setURLModifier((resourceUrl) => {
          if (!isAllowedGltfResourceUrl(resourceUrl, baseUrl)) {
            throw new Error(`Blocked external 3D resource URL: ${resourceUrl}`);
          }
          return resourceUrl;
        });
        const loader = new GLTFLoader(manager);
        const gltf = await loader.parseAsync(buffer, baseUrl);
        if (cancelled) {
          disposeObject3D(gltf.scene);
          return;
        }

        scene.add(gltf.scene);
        rig.modelRoot = gltf.scene;
        frameLoadedModel(rig, gltf.scene, showGridRef.current);
        applyModelWireframe(gltf.scene, wireframeRef.current);
        setStatus("ready");
        requestRender();
      } catch (err) {
        if (cancelled || abort.signal.aborted) return;
        failed = true;
        releaseGpu();
        setErrorText(err instanceof Error ? err.message : "Could not render this 3D model.");
        setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
      abort.abort();
      releaseGpu();
    };
  }, [uri, compact]);

  useEffect(() => {
    if (!rigRef.current) return;
    applyLightingPalette(rigRef.current, lighting);
    rigRef.current.requestRender();
  }, [lighting]);

  useEffect(() => {
    if (!rigRef.current) return;
    applyModelWireframe(rigRef.current.modelRoot, wireframe);
    rigRef.current.requestRender();
  }, [wireframe]);

  useEffect(() => {
    if (!rigRef.current?.grid) return;
    rigRef.current.grid.visible = showGrid;
    rigRef.current.requestRender();
  }, [showGrid]);

  useEffect(() => {
    if (!rigRef.current) return;
    rigRef.current.controls.autoRotate = autoSpin;
    rigRef.current.requestRender();
  }, [autoSpin]);

  const cycleLighting = useCallback(() => {
    setLighting((prev) => {
      const idx = LIGHTING_ORDER.indexOf(prev);
      return LIGHTING_ORDER[(idx + 1) % LIGHTING_ORDER.length] ?? "studio";
    });
  }, []);
  const toggleWireframe = useCallback(() => setWireframe((v) => !v), []);
  const toggleGrid = useCallback(() => setShowGrid((v) => !v), []);
  const toggleSpin = useCallback(() => setAutoSpin((v) => !v), []);
  const resetCamera = useCallback(() => {
    const rig = rigRef.current;
    if (!rig) return;
    rig.camera.position.copy(rig.defaultCameraPos);
    rig.controls.target.copy(rig.defaultTarget);
    rig.controls.update();
    rig.requestRender();
  }, []);

  const heightStyle = useMemo(() => (height ? inlineUnistylesStyle({ height }) : null), [height]);

  return (
    <View
      style={[styles.shell, compact ? styles.compactShell : styles.fullShell, heightStyle]}
      accessibilityLabel={`Interactive 3D model: ${label}`}
      testID={testID ?? "model-3d-viewer"}
    >
      <div ref={hostRef} aria-label={`3D viewport for ${label}`} style={CANVAS_HOST_STYLE} />

      <View style={styles.badge} pointerEvents="none">
        <ThemedBox size={11} uniProps={hudActiveIcon} />
        <Text style={styles.badgeText}>3D</Text>
      </View>

      {status === "loading" ? (
        <View style={styles.overlay} pointerEvents="none">
          <ActivityIndicator size="small" />
          <Text style={styles.overlayText}>Loading 3D model…</Text>
        </View>
      ) : null}

      {status === "error" ? (
        <View style={styles.overlay}>
          <ThemedBox size={24} uniProps={mutedIcon} />
          <Text style={styles.errorText}>{errorText ?? "Could not render this 3D model."}</Text>
        </View>
      ) : null}

      {status === "ready" ? (
        <ViewerControlsBar
          compact={compact}
          lighting={lighting}
          wireframe={wireframe}
          showGrid={showGrid}
          autoSpin={autoSpin}
          onCycleLighting={cycleLighting}
          onToggleWireframe={toggleWireframe}
          onToggleGrid={toggleGrid}
          onToggleSpin={toggleSpin}
          onResetCamera={resetCamera}
        />
      ) : null}
    </View>
  );
}

const CANVAS_HOST_STYLE: React.CSSProperties = {
  width: "100%",
  height: "100%",
  position: "relative",
  overflow: "hidden",
  cursor: "grab",
};

const styles = StyleSheet.create((theme) => ({
  shell: {
    width: "100%",
    position: "relative",
    overflow: "hidden",
    borderRadius: theme.borderRadius.md,
    backgroundColor: "#161922",
  },
  compactShell: {
    height: 220,
  },
  fullShell: {
    flex: 1,
    minHeight: 360,
    height: "100%",
  },
  badge: {
    position: "absolute",
    top: theme.spacing[2],
    left: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: "rgba(9, 11, 16, 0.72)",
  },
  badgeText: {
    fontSize: 11,
    fontWeight: theme.fontWeight.semibold,
    color: "#F8FAFC",
    letterSpacing: 0.4,
  },
  overlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[4],
    backgroundColor: "rgba(15, 18, 26, 0.82)",
  },
  overlayText: {
    fontSize: theme.fontSize.sm,
    color: "#E2E8F0",
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: "#FCA5A5",
    textAlign: "center",
  },
  controlsBar: {
    position: "absolute",
    left: theme.spacing[2],
    bottom: theme.spacing[2],
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  controlChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: theme.borderRadius.full,
    backgroundColor: "rgba(9, 11, 16, 0.76)",
    borderWidth: 1,
    borderColor: "rgba(248, 250, 252, 0.14)",
  },
  controlChipActive: {
    borderColor: "rgba(56, 189, 248, 0.75)",
    backgroundColor: "rgba(12, 74, 110, 0.75)",
  },
  controlText: {
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
    color: "#F8FAFC",
  },
}));
