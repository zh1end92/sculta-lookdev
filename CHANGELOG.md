# Changelog

All notable changes to `sculta-lookdev` are documented in this file.

## [1.2.1] - 2026-12-26

### Input Hardening, Preflight Validation & Cache Override
- **Prototype-safe registries and own-property lookups (`lib/core/constants.mjs`, `lib/core/presets.mjs`, `lib/core/views.mjs`, `lib/core/recipe.mjs`, `lib/engine/studio-engine.mjs`)**:
  - Switched `MATERIAL_PRESETS`, `ENVIRONMENT_PRESETS`, `QUALITY_PRESETS`, `VIEW_PRESET_ALIASES`, and `STANDARD_VIEW_SPECS` to null-prototype frozen maps and routed all user-key lookups through shared `hasOwn` / `ownGet` helpers, preventing `Object.prototype` keys (`toString`, `constructor`, `valueOf`, `hasOwnProperty`, `__proto__`) from bypassing preset/environment/quality/view/camera validation.
- **Pre-fetch batch argument validation (`lib/runtime/workflows.mjs`)**:
  - Moved multi-view / turntable / contact-sheet validation (`resolveBatchRenderPlan`) into a `beforeAssetFetch` preflight inside `prepareSession` so invalid batch arguments fail immediately with `ERR_INVALID_ARGS` before any cache lookup or network download occurs.
- **Unified local-model contract, port bounds & non-cascading missing-model errors (`lib/core/recipe.mjs`, `lib/runtime/workflows.mjs`, `bin/cli.mjs`)**:
  - Rejected remote `http(s)://` `recipe.model` URLs consistently in both `validate` and `render` with `ERR_INVALID_RECIPE`.
  - Suppressed misleading cascading `defaultCamera` membership errors when the model file itself cannot be read.
  - Enforced `1..65535` port range validation on `serve --port` (`ERR_INVALID_ARGS`).
  - Emitted clean relative `model` paths (without leading `/`) in `init` output while keeping full backward compatibility with leading-slash recipes.
- **`SCULTA_CACHE_DIR` override & single-source version metadata (`lib/core/version.mjs`, `lib/core/cache.mjs`, `lib/runtime/server.mjs`, `lib/core/oidn.mjs`, `lib/core/polyhaven.mjs`, `lib/runtime/mcp-server.mjs`, `bin/cli.mjs`)**:
  - Added `SCULTA_CACHE_DIR` environment variable support for storing and serving OIDN / Poly Haven caches outside read-only package directories.
  - Consolidated `PKG_VERSION` and `USER_AGENT` into `lib/core/version.mjs` (read once from `package.json`).
- **Expanded verification**:
  - Added Test 16 in `test/core.test.mjs` (16/16 deterministic tests covering prototype keys, pre-fetch batch validation, remote URL rejection, port bounds, `SCULTA_CACHE_DIR` HTTP confinement, and a legacy Sculta `0.4.x` GLB fixture) and Case 8/8 (`--turntable 4 --contact-sheet`) in `test/gpu-smoke.mjs`.

## [1.2.0] - 2026-12-26

### Official-SDK MCP Server & Single-Session Multi-View / Turntable Batch Rendering
- **Official-SDK thin MCP server (`bin/mcp.mjs`, `lib/runtime/mcp-server.mjs`)**:
  - Re-introduced MCP support as a clean one-way facade built on `@modelcontextprotocol/sdk` + `zod` (zero hand-rolled JSON-RPC parsing, zero duplicated validation or cache logic), exposed via the `sculta-lookdev-mcp` binary entry.
  - Registers 6 structured tools (`lookdev_presets`, `lookdev_inspect`, `lookdev_init`, `lookdev_validate`, `lookdev_fetch`, `lookdev_render`) with read-only/idempotency annotations, Zod non-empty string & range validation, CLI-identical JSON envelopes, explicit `materials` object mapping, and optional inline base64 PNG responses (`includeImage: true`) for MCP clients without local file reads.
- **Single-session multi-view & 360° turntable batch rendering (`lib/core/views.mjs`, `lib/engine/studio-engine.mjs`, `studio/index.html`, `lib/runtime/server.mjs`, `lib/runtime/workflows.mjs`, `bin/cli.mjs`)**:
  - Added `--views <spec>` (`4`, `quad`, `hero4`, `all`, or comma-separated standard views `front`/`right`/`back`/`left`/`hero`/`top` & model/recipe cameras), `--turntable <N>` (`2..36` evenly spaced 360° orbit frames), and `--contact-sheet` (zero-dependency browser 2D `<canvas>` labeled grid stitcher).
  - Reuses one headless WebGPU browser session, compiled path-tracing shaders, and scene BVH across all views (~20s for a 4-view + 2×2 denoised contact sheet on integrated GPUs), with awaited `POST /__save?shot=...` + `POST /__done` disk-flush synchronization.
  - Added automatic `cyclorama` studio backdrop rotation via `WebGPUPathTracer#updateTransforms()` on camera preset switches so back and side views never clip behind the studio wall (in both interactive `serve` and headless batch `render`).
- **Verification & presets metadata**:
  - Exposed `standardViews`, `viewAliases`, and `turntableRange` in `presets --json` (`lib/core/presets.mjs`).
  - Expanded deterministic tests to 15/15 (`test/core.test.mjs`, including in-memory and real child-process `StdioClientTransport` MCP end-to-end tests) and strict real-GPU smoke tests to 7/7 (`test/gpu-smoke.mjs`, verifying 4-view + 2×2 contact sheet dimensions, cyclorama rotation across all 4 compass views, and repeated OIDN resets).

## [1.1.0] - 2026-12-26

### Preview Quality, Studio Staging & Curved UV Upgrade
- **Shared zero-dependency constants (`lib/core/constants.mjs`)**: Consolidated `VALID_UV_MODES`, `VALID_BACKDROP_STYLES`, `VALID_LIGHT_TYPES`, `VALID_MODEL_LIGHTS`, `VALID_MATERIAL_SOURCES`, and `VALID_MATERIAL_FIELDS` into a single browser-safe module imported by both Node validation and the browser engine.
- **Native physical PBR extensions & expanded preset catalog (17 → 28 presets)**:
  - Exposed native `three-gpu-pathtracer` physical material properties in schema validation and engine binding: cloth `sheen` / `sheenRoughness` / `sheenColor`, directional metal `anisotropy` / `anisotropyRotation`, and volumetric glass `attenuationColor` / `attenuationDistance`.
  - Added 3 pure-code seamless procedural PBR generators (`marble` with organic domain-warped ridged veins, `leather` pebbled Voronoi grain, and `weave` warp/weft textile) and refined `brushed_metal` (strictly periodic seamless micro-brushing) and `cedar_wood` straight-grain walnut controls.
  - Added 11 curated product/furniture/architecture presets (`plastic_gloss`, `plastic_matte`, `rubber`, `anodized_aluminum`, `chrome`, `copper`, `walnut`, `marble`, `leather`, `velvet`, `tinted_glass`), each supporting both zero-download `procedural` and verified CC0 `polyhaven` sources; upgraded `fabric` (`weave` + `cotton_jersey` + `sheen`) and `brushed_steel` (`anisotropy`).
- **Photography studio softbox environments & seamless `cyclorama` backdrop**:
  - Added pure-math 16-bit HDR photography softbox dome generator (`createProceduralStudioEnv` in `lib/engine/procedural-sky.mjs`) with calibrated key/fill/rim/canopy radiometry (`studio_softbox` and `studio_dark`), plus 2 verified CC0 Poly Haven studio HDRI presets (`photo_studio` / `studio_small_08` and `photo_studio_dramatic` / `studio_small_09`), bringing environments from 6 → 10.
  - Added `render.groundBackdrop.style: "cyclorama"` (auto-anchored at `bbox.min[1]`, sized to model footprint, oriented behind active camera, with wall clearance so overhead/rim lights illuminate flat metallic tops and curved silhouettes cleanly) and CLI `--backdrop none|plane|cyclorama` across `init`, `serve`, and `render`.
- **Seamless curved-surface UV projection (`cylindrical` & `spherical`)**:
  - Extended `lib/engine/box-uv.mjs` with `cylindrical` (integer circumferential wrapping, seam-triangle unwrapping, planar top/bottom cap fallback) and `spherical` (integer azimuthal wrapping, seam-triangle unwrapping, polar midpoint stabilization) modes.
- **Sculta `0.5.0` inherited-camera workflow fix & verification**:
  - Fixed `prepareSession` and `runFetch` to pass real GLB `inspection` into `validateRecipe` so recipes inheriting Sculta `0.5.0` exported `camera()` nodes (`defaultCamera: "sculta_hero"` without duplicating a `cameras` map) validate and execute cleanly.
  - Added zero-download studio showcase recipe `recipes/showcase050.studio.json`, expanded deterministic unit tests to 13/13 (`test/core.test.mjs`), and expanded real-GPU smoke tests to 6/6 (`test/gpu-smoke.mjs`) with visual QA verification across light studio, dark studio, velvet/chrome/walnut, and `nobita` architectural regression.

## [1.0.0] - 2026-12-25

### Architectural Refactor & Scope Convergence
- **Clean 3-layer modular architecture**: Separated domain logic & verified cache fetchers (`lib/core/*`), browser-safe WebGPU rendering (`lib/engine/*`), and local execution runtime (`lib/runtime/*`, splitting the monolithic `lib/commands.mjs` into `workspace-paths`, `server`, `browser`, and `workflows`).
- **Sculta `0.5.0` GLB contract support (`lib/core/sculta-glb.mjs`, `lib/engine/studio-engine.mjs`)**:
  - Preserves Sculta `0.5.0` embedded `baseColorTexture` / `emissiveTexture`, `COLOR_0` vertex colors, `alphaMode: "BLEND"`, `doubleSided`, `KHR_materials_transmission` / `ior` / `emissive_strength`, and `box_uv()` / `unwrap()` `TEXCOORD_0` UVs.
  - Imports glTF `cameras[]` (recovering unrolled world Y-up for smooth OrbitControls) and `KHR_lights_punctual` `light()` / `sun()` nodes with a single non-stacking directional sun rule (explicit CLI `--env` applies consistently for both `.glb` and `.json` inputs).
  - Computes accurate world bounding boxes and triangle counts across shared-mesh `inst()` nodes and `EXT_mesh_gpu_instancing` nodes.
  - Bare Sculta parts without `mat(...)` render natively and unconditionally emit `WARN_UNASSIGNED_PART`; invalid unnamed glTF materials fail fast with `ERR_UNNAMED_MATERIAL` (eliminating `@mat:` / `@mesh:` prefix workarounds).
- **AI-friendly 1–2 command workflow**:
  - Added `inspect <model.glb>` and `presets` commands.
  - `render` and `serve` accept either a Sculta `.glb` directly (zero recipe required, inline `--mat name=preset`, auto-fetching missing cache assets unless `--offline`) or a minimal `.json` recipe; `serve` also supports `--json` and `--no-denoise`.
  - Added `--quality fast|standard|high` tiers (`fast`: `800×600 @ 8 spp + OIDN`, default `maxBounces: 6`) and tuned volumetric `glass` preset (`transmission: 0.98`, `thickness: 0.12`, `ior: 1.52`).
  - Standardized `--json` output across all 7 commands (`{ ok, command, data, warnings }` / `{ ok: false, command, error: { code, message, hint } }`) with fixed `ERR_*` / `WARN_*` codes (including `ERR_ASSET_FETCH` for Poly Haven HTTP/network failures), strict CLI flag & recipe material-field whitelists, mutually exclusive `environment`/`environments` validation, unified post-merge material coverage warnings, and uniform material source precedence.
  - Added root [`SKILL.md`](SKILL.md) for AI Agents using Sculta.
- **Single source of truth for cache, resolution, and OIDN**:
  - Unified cache directory under `cache/` (`cache/oidn/rt_hdr_alb_nrm.tza` + `cache/polyhaven/<kind>/<id>/<res>/`) with one global default resolution (`1k`), one pinned SHA-256 OIDN weight, descending Poly Haven resolution fallback (`4k -> 2k -> 1k`) emitting `WARN_RESOLUTION_FALLBACK`, and an in-memory `/__session` server endpoint eliminating cross-run `resolved-assets.json` races and `cache/` vs `cache-1k/` drift.
- **Reliable headless WebGPU teardown & release-gate tests**:
  - Added explicit WebGPU disposal (`studio.dispose()`) prior to headless browser exit, awaited Windows/POSIX process-tree & temp-profile teardown, and `server.closeAllConnections()`.
  - Added real Sculta `0.5.0` sample (`examples/showcase050.sculta`, `dist/showcase050.glb`), 12 zero-skip deterministic unit/CLI tests (`test/core.test.mjs`, Node 20/22/24 compatible on Windows & Linux), and strict 5/5 real-GPU WebGPU smoke verification (`test/gpu-smoke.mjs`, including volumetric `glass` and a real-GPU embedded PNG `baseColorTexture` + `EXT_mesh_gpu_instancing` pixel check).

### Removed / Deferred to v1.1+
- Removed fragile 3-tier heuristic material name guessing (`lib/material-presets.mjs`), replaced with explicit curated presets (`lib/core/presets.mjs`).
- Deferred static HTML site bundler (`lib/builder.mjs`, previously duplicating `studio/index.html`) and hand-rolled stdio MCP server (`bin/mcp.mjs`) out of v1.0 to keep v1.0 focused and free of duplicated UI / protocol maintenance; planned as clean one-way extensions in v1.1+.

### Known limitations
- Sculta `0.5.0` exports `KHR_materials_transmission` without `KHR_materials_volume` (`thickness`), so unmodified Sculta glass renders as thin-wall glass (with `1 - transmission` diffuse mix); pass `--mat <name>=glass` for clear volumetric refractive glass.
- Hosted GitHub Actions CI does not provide a WebGPU GPU; `npm run test:gpu` must be run on a WebGPU desktop machine before publishing.
- Downloaded cache files are stored inside `<package>/cache/` (`SCULTA_CACHE_DIR` override for read-only global installs planned for `v1.0.1`).

## [0.1.0] - 2026-12-25
- Initial prototype release (PBR material binding, WebGPU path tracing, OIDN denoising, Poly Haven & procedural material support).
