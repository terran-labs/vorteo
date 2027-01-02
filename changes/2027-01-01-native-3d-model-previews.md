### Features

- Added native interactive 3D model previews (`.glb` and `.gltf`) in Open Question option media (both inline on option tiles and full-screen in the Question Gallery) and in Artifacts via `publish_artifact` with `kind: "model"` (supporting full-screen inspection and side-by-side version comparison).
- Built a lazy-loaded Three.js interactive WebGL 3D viewer (`model-3d-viewer.web.tsx` with native fallback) featuring touch-friendly orbit, pinch-zoom, auto-fit camera framing, Studio/Daylight/Dark lighting presets, wireframe inspection, floor grid toggle, turntable spin, and camera reset.

## Maintenance review

Added `model3dMimeTypes`, `model3dMime`, and `isModel3dMime` to `@getpaseo/protocol/agent-questions`, extended `PreviewKindSchema` with `"model"`, and gated `"model"` gallery responses on `CLIENT_CAPS.previewModels` (`preview_models`) and `server_info.features.previewModels` so older clients never see unknown enum kinds. Added binary glTF 2.0 header (`glTF` magic + version 2) and `.gltf` JSON `asset.version` verification in `PreviewStore.detectModel3dMime`, froze `.glb`/`.gltf` option media (50 MB cap) and model artifacts with cross-origin headers in `packages/server/src/server/previews/`, and extended `question-media.test.ts` with valid and spoofed 3D payload tests. Updated `docs/protocol-compatibility.md` and `docs/vorteo-customizations.md`; README overview and onboarding are unaffected.
