# sculta-lookdev

**English** | [简体中文](README.zh-CN.md)

Photorealistic PBR material preview, metric box/curved UV projection, studio softbox/cyclorama staging, single-session multi-view/turntable batch rendering, official-SDK MCP server, and WebGPU Monte Carlo path tracing with Intel OIDN denoising — built specifically for **[Sculta](https://github.com/wrong-nebula/sculta)** (`0.5.0` and `0.4.x` `.glb` models).

## Why `sculta-lookdev` exists (and how it complements Sculta `0.5.0`)

[Sculta](https://github.com/wrong-nebula/sculta) `0.5.0` generates strict, watertight parametric solid `.glb` meshes in milliseconds and includes a fast CPU software rasterizer for geometry checks — along with `box_uv()`, `vcolor()`, embedded `baseColorTexture` / `emissiveTexture`, glTF `camera()`, `KHR_lights_punctual` `light()`/`sun()`, and `inst()` instancing.

`sculta-lookdev` does **not** compete with Sculta's modeling kernel or try to become Blender. It focuses cleanly on the **post-modeling photorealistic preview step**:

1. **Sculta `0.5.0` GLB Contract Support**: Reads and preserves Sculta's named materials, `box_uv()` / `unwrap()` UVs, embedded textures, `COLOR_0` vertex colors, `KHR_materials_transmission` / `ior` / `alphaMode`, `camera()` nodes, `KHR_lights_punctual` `sun()`/`light()` nodes (without stacking duplicate suns), shared-mesh `inst()` nodes, and `EXT_mesh_gpu_instancing`. Bare Sculta parts without `mat(...)` still preview natively and unconditionally emit `WARN_UNASSIGNED_PART`.
2. **1-Command AI Preview Loop + Multi-View & Official-SDK MCP**: Render any Sculta `.glb` directly with `--quality fast` (`800×600 @ 8 spp + OIDN`, auto-fetching missing cache assets) — single-shot, 4-view / 360° turntable batch (`--views 4 --contact-sheet` or `--turntable 8`, sharing one WebGPU session and rotating `cyclorama` cleanly behind every angle) — with unified `--json` output across all 7 CLI commands, a bundled [`SKILL.md`](SKILL.md), and an official `@modelcontextprotocol/sdk` MCP server (`sculta-lookdev-mcp`).
3. **28 Curated Presets + Zero-Download Studio Softboxes & Cyclorama**: Switch cleanly between built-in deterministic procedural PBR textures (including `marble`, `leather`, `weave`, and fine `brushed_metal`), analytic outdoor skies, zero-download 360° photography softbox domes (`studio_softbox`, `studio_dark`), and verified CC0 [Poly Haven](https://polyhaven.com/) scans (`photo_studio`, `photo_studio_dramatic`, textures & skies) — with native path-traced `sheen`, `anisotropy`, volumetric `attenuationColor`/`attenuationDistance`, seamless `cylindrical`/`spherical` curved UVs, and auto-scaled `cyclorama` studio sweeps.
4. **Single Unified Cache & Clean Architecture**: One cache root (`cache/oidn/` + `cache/polyhaven/<kind>/<id>/<res>/`), one global resolution default (`1k`, overridable via `--res 2k` or `recipe.resolution`), one pinned SHA-256 Intel OIDN weight (`rt_hdr_alb_nrm.tza`), and strict 3-layer modularity (`lib/core/`, `lib/engine/`, `lib/runtime/`).

## Breaking changes since 0.1.0

`v1.0.0` is an architectural convergence focused on Sculta preview reliability and AI ergonomics. Compared to `0.1.0`, three prototype features were intentionally removed from core:

1. **Replaced hand-rolled stdio MCP server**: The fragile prototype parser was removed in `v1.0.0` and returned cleanly in `v1.2.0` as a thin one-way adapter (`bin/mcp.mjs` + `lib/runtime/mcp-server.mjs`) built on the official `@modelcontextprotocol/sdk` + `zod`.
2. **Removed static HTML site bundler (`lib/builder.mjs`)**: Previously duplicated `studio/index.html`; deferred to a future release as an optional one-way extension reusing the single `studio/index.html` template.
3. **Removed heuristic material-name guessing (`lib/material-presets.mjs`)**: Replaced by explicit curated presets (`presets` / `--mat name=preset`) so models never receive silent mis-matched materials.

See [`CHANGELOG.md`](CHANGELOG.md) for the full list of changes.

## Requirements

- Node.js `>= 20`
- For GPU rendering (`render` / `serve` / `test:gpu`): Chrome or Edge with WebGPU enabled (override executable path via `SCULTA_BROWSER`)

## Quickstart (Fresh Clone)

Run inside the cloned `sculta-lookdev` directory (includes 3 sample Sculta models: `dist/showcase050.glb` compiled from `examples/showcase050.sculta`, `dist/nobita.glb`, and `dist/stage.glb`):

```bash
# 1. Install dependencies (reproducible lockfile install)
npm ci --legacy-peer-deps

# 2. Run deterministic unit & contract tests (no GPU or network required, 0 skipped cases)
npm test

# 3. Inspect a Sculta 0.5.0 model (~10ms, zero GPU): materials, UVs, vcolors, cameras, lights
node bin/cli.mjs inspect dist/showcase050.glb --json

# 4. List explicit curated material presets, environments, and quality tiers
node bin/cli.mjs presets

# 5. One-shot fast WebGPU preview directly from a Sculta .glb (auto-fetches OIDN once, uses Sculta's camera & sun)
node bin/cli.mjs render dist/showcase050.glb --quality fast --out dist/showcase_preview.png --json

# 6. Product studio preview directly from a Sculta .glb (zero external textures: softbox + cyclorama + velvet/chrome/tinted_glass)
node bin/cli.mjs render dist/showcase050.glb \
  --mat pedestal=walnut,gear_body=chrome,accent_ring=copper,gradient_orb=velvet,glass_dome=tinted_glass \
  --env studio_softbox --backdrop cyclorama --quality fast --out dist/showcase_studio.png

# 6b. Or render the bundled zero-download studio recipe (marble + anodized_aluminum + cylindrical/spherical curved UVs)
node bin/cli.mjs render recipes/showcase050.studio.json --quality standard --out dist/showcase_softbox.png

# 6c. Single-session 4-view contact sheet (front/right/back/left) or 360-degree turntable (auto-rotates cyclorama)
node bin/cli.mjs render recipes/showcase050.studio.json --views 4 --contact-sheet --quality fast --out dist/showcase_quad.png --json
node bin/cli.mjs render dist/showcase050.glb --turntable 8 --contact-sheet --quality fast --out dist/showcase_turn.png --json

# 7. Create & validate a minimal starter recipe
node bin/cli.mjs init dist/stage.glb --mat gear=brushed_steel --out recipes/stage.draft.json
node bin/cli.mjs validate recipes/stage.draft.json

# 8. Pre-fetch & verify CC0 Poly Haven 1K textures, HDRI skies, and pinned SHA-256 OIDN weights
node bin/cli.mjs fetch recipes/nobita.lookdev.json
node bin/cli.mjs validate recipes/nobita.lookdev.json --offline

# 9. Render Nobita's House completely offline (use --res 2k --quality high --timeout 420 for full-HD close-ups)
node bin/cli.mjs render recipes/nobita.lookdev.json --camera hero --env afternoon --offline --out dist/nobita_photo.png

# 10. Launch interactive WebGPU studio viewport (accepts either .glb or .json recipe; supports --json and --no-denoise)
node bin/cli.mjs serve dist/showcase050.glb --port 8788

# 11. Run strict 8/8 real-GPU WebGPU end-to-end smoke tests (requires WebGPU Chrome/Edge + step 8 cache)
npm run test:gpu
```

### MCP Server (`sculta-lookdev-mcp`)

For MCP-native AI clients (Claude Desktop, Cursor, etc.), register the bundled official-SDK stdio server exposing 6 tools (`lookdev_presets`, `lookdev_inspect`, `lookdev_init`, `lookdev_validate`, `lookdev_fetch`, `lookdev_render`):

```json
{
  "mcpServers": {
    "sculta-lookdev": {
      "command": "node",
      "args": ["/absolute/path/to/sculta-lookdev/bin/mcp.mjs"]
    }
  }
}
```

### Recompiling the bundled Sculta `0.5.0` showcase

`dist/showcase050.glb` was compiled from [`examples/showcase050.sculta`](examples/showcase050.sculta). To reproduce it byte-for-byte, you **must pass `--scene`** (without `--scene`, Sculta exports only bare geometry without named materials, camera, or lights):

```bash
npx -y sculta-3d@0.5.0 eval --strict --scene --out dist/showcase050.glb examples/showcase050.sculta
```

> **Using models in another project directory**: When rendering a `.glb` directly, the workspace root automatically resolves to your current working directory (or the model's folder). For recipes whose `model` path is relative to another directory, pass `--root <dir>`.

## Architecture

```text
bin/cli.mjs                  # Thin CLI parser + unified --json envelope & exit codes
bin/mcp.mjs                  # Thin stdio entrypoint for official-SDK MCP server (`sculta-lookdev-mcp`)
lib/
├── core/                    # Domain logic, schema validation & verified cache fetchers (zero HTTP server / browser / child_process)
│   ├── constants.mjs        # Shared zero-dependency enums & prototype-safe own-property helpers
│   ├── version.mjs          # Single-source package version & HTTP User-Agent
│   ├── errors.mjs           # LookdevError + fixed ERR_* / WARN_* catalog
│   ├── sculta-glb.mjs       # Strict Sculta 0.5.0 GLB contract reader (materials, UV, vcolor, cameras, lights, instancing)
│   ├── presets.mjs          # 28 explicit material presets, 10 environments (incl. studio softboxes), quality tiers
│   ├── recipe.mjs           # Minimal recipe expansion, --mat/--backdrop parsing, full schema validation
│   ├── views.mjs            # Pure multi-view (front/right/back/left/hero/top) & 360° turntable camera/path planner
│   ├── cache.mjs            # Single cache root, single default resolution (1k), single OIDN policy
│   ├── polyhaven.mjs        # Poly Haven CC0 fetcher + magic-byte & SHA-256 verification
│   ├── oidn.mjs             # Pinned SHA-256 Intel OIDN balanced weight fetcher/verifier
│   └── hash.mjs             # SHA-256 helper
├── engine/                  # Browser-safe WebGPU rendering engine (zero node:* imports)
│   ├── studio-engine.mjs    # ScultaLookdevStudio (WebGPUPathTracer + OIDN + auto-rotating cyclorama + Sculta 0.5.0 scenes)
│   ├── box-uv.mjs           # Metric world-space UV projector (auto | box | cylindrical | spherical | keep)
│   ├── procedural-materials.mjs # Pure-code seamless PBR generators (stucco, marble, leather, weave, metal, wood, ...)
│   ├── procedural-sky.mjs   # Pure-math 16-bit HDR skies & photography studio softbox domes
│   └── progress-ui.mjs
└── runtime/                 # Local execution layer (HTTP, browser process, workflows, MCP facade)
    ├── workspace-paths.mjs  # Root confinement & cross-drive safe POSIX URL mapping
    ├── server.mjs           # Local static studio server + in-memory /__session + awaited /__save & /__done IPC
    ├── browser.mjs          # Chrome/Edge discovery, temp profile, timeout & awaited Windows process-tree teardown
    ├── workflows.mjs        # High-level orchestration for all 7 CLI commands (incl. single-session batch render)
    └── mcp-server.mjs       # One-way official @modelcontextprotocol/sdk + zod facade over workflows.mjs
studio/index.html            # Single interactive & headless WebGPU studio UI (incl. batch capture + 2D contact sheet)
SKILL.md                     # Concise AI Agent calling guide
```

## Known limitations

- **Native glTF glass transmission vs volumetric glass**: Sculta `0.5.0` exports `KHR_materials_transmission` and `KHR_materials_ior` without `KHR_materials_volume` (`thickness`), so unmodified Sculta transmissive parts render as glTF-spec thin-wall glass (and values below `1.0`, such as `transmission=0.88`, blend `1 - transmission` diffuse color as a faint tint/haze). For crystal-clear solid optical refraction, override the part with `--mat <name>=glass` (uses `transmission=0.98`, `thickness=0.12`, `ior=1.52`, `roughness=0.02`).
- **GPU verification runs locally, not in hosted CI**: `.github/workflows/ci.yml` executes all 16 deterministic unit, CLI contract & official-SDK MCP tests (`npm test`) plus CLI quickstart smoke checks across Ubuntu/Windows × Node 20/22/24 without a GPU. Real WebGPU rendering regression (`npm run test:gpu`, 8/8 checks including `showcase050.glb`, volumetric `glass`, embedded PNG `baseColorTexture` + `EXT_mesh_gpu_instancing` pixel check, OIDN fallback, offline Poly Haven 1K, `showcase050.studio.json` softbox + cyclorama + curved UVs, single-session 4-view + 2×2 contact sheet, and 4-step 360° turntable batch rendering) must be run on a WebGPU-capable desktop machine before release.
- **Render timeout on high resolutions / integrated GPUs**: Default render timeout is `180s`; for `--quality high` (`1920×1080 @ 64 spp`) or batch renders on integrated GPUs, pass `--timeout 420` (or higher).
- **Cache directory location**: Downloaded OIDN weights and Poly Haven maps are stored under `<package>/cache/` by default (for example `node_modules/sculta-lookdev/cache/` when installed into a project). For read-only or shared global installs, set `SCULTA_CACHE_DIR=/path/to/writable/cache` to redirect both CLI caching and local studio HTTP serving.
- **Recipe environment declaration**: Use either shorthand `"environment": "<preset>"` **or** multi-environment `"environments": { ... }` (mutually exclusive — specifying both fails validation with `ERR_INVALID_RECIPE`).
- **Not exercised in `test:gpu`**: `--res 4k` Poly Haven downloads and legacy Sculta `0.4.x` exports are covered by deterministic unit/contract tests (`test/core.test.mjs`) rather than `test:gpu`.

## Boundaries & Future Optional Roadmap

**Intentional preview-only boundaries** (fail fast with structured `ERR_*` codes instead of fragile special cases):
- Accepts standard uncompressed binary glTF 2.0 (`TRIANGLES`, mode 4) exported by Sculta; rejects Draco/meshopt compression, sparse accessors, and unnamed assigned glTF materials (`ERR_UNNAMED_MATERIAL`).
- No heuristic material name guessing; use explicit preset IDs from `presets`.
- Dedicated strictly to **previewing** Sculta models (does not export/convert material graphs for external DCC renderers).

**Optional future extensions** (only if needed):
- Local live-reload studio (`serve --watch`) for hot-reloading `.glb` / recipe edits inside an open WebGPU tab.
- Zero-duplication static web showcase bundler reusing the single `studio/index.html` template.

## License & Attribution

- Code: MIT
- Optional runtime textures & HDRIs: CC0 via [Poly Haven](https://polyhaven.com/) ("Powered by Poly Haven")
- Neural denoiser weights: Intel Open Image Denoise via [`pmndrs/denoiser-weights`](https://github.com/pmndrs/denoiser-weights)
