# Changelog

All notable changes to `sculta-lookdev` are documented in this file.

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
