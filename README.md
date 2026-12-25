# sculta-lookdev

AI-native photorealistic PBR LookDev & WebGPU Monte Carlo path-tracing bridge for [Sculta](https://github.com/wrong-nebula/sculta) and uncompressed binary glTF 2.0 (`.glb`) models.

## Why this exists

Sculta generates strict, watertight polyhedral `.glb` meshes in milliseconds, but intentionally exports **0 UV textures, 0 lights, and 0 cameras**. Rather than reinventing geometry, textures, or a raytracer, `sculta-lookdev` connects four open ecosystems with a declarative JSON recipe and a zero-dependency stdio MCP server:

1. **Geometry**: [`sculta-3d`](https://github.com/wrong-nebula/sculta) (or any uncompressed binary glTF 2.0 `.glb` — Draco/meshopt compression and sparse accessors are not supported by the zero-dependency inspector)
2. **Photogrammetry Materials & 360° Skies**: [Poly Haven Public API](https://polyhaven.com/) (CC0 scanned Diffuse / Normal / Roughness maps + HDRI skies, verified & cached locally) — plus a built-in zero-image **Procedural PBR Material Warehouse & Analytic Sky** fallback (`lib/procedural-materials.mjs`, `lib/procedural-sky.mjs`)
3. **Multi-Bounce Physical Path Tracing & Neural Denoising**: [`three-gpu-pathtracer`](https://github.com/gkjohnson/three-gpu-pathtracer) (`WebGPUPathTracer` + `PhysicalCamera` + `OIDNDenoiser`) + [`oidn-webgpu`](https://github.com/pissang/oidn-webgpu) (Intel Open Image Denoise guided by HDR Albedo + Normal buffers, ~1.8 MB pinned SHA-256 weights)
4. **AI Agent Interface**: Structured `--json` CLI output + zero-dependency stdio JSON-RPC 2.0 MCP server (`sculta-lookdev-mcp`)

### Key capabilities
- **`init` & `validate` for uncompressed `.glb` models**: Parses binary glTF 2.0 files (`TRIANGLES`, `TRIANGLE_STRIP`, `TRIANGLE_FAN`, world-space bounding box, surface areas, UV presence), auto-frames cameras, auto-maps semantic material tokens (`concrete_floor`, `brick_wall`, `window_frame`, `frosted_glass`, `lamp_post`, `roof_tile`, `wood`, `steel`, `brass`, `ceramic`, `cloth`, etc.), validates cameras & lights, and explicitly warns on unmatched or misspelled materials.
- **Smart `uvMode` (`auto` | `box` | `keep`)**: Preserves existing `TEXCOORD_0` UVs on already-unwrapped models (`auto` / `keep`), or projects exact 1:1 meter-scale world-space box UVs (`auto` / `box`) on untextured CAD/Sculta meshes.
- **Hardened asset cache & strict `--offline` mode**: Magic-byte + SHA-256 verification for Poly Haven textures/HDRIs, pinned SHA-256 verification for OIDN denoiser weights (`balanced` and `small`), and aligned resolution-scoped `--res 1k|2k` caching across `fetch`, `validate --offline`, and `build --offline`.
- **Interactive WebGPU Studio, Headless CLI Renderer & Static HTML Builder**: Render lossless PNGs via local Chrome/Edge with clean Windows process-tree teardown and automatic non-denoised fallback, or build a self-contained static HTML bundle (1K/2K textures or zero-image procedural) with a non-WebGPU photo gallery fallback.

## Requirements

- Node.js `>= 20`
- For GPU rendering (`serve` / `render`): Chrome or Edge with WebGPU enabled

## Quickstart (Fresh Clone)

Run inside the cloned `sculta-lookdev` directory (includes two sample models: `dist/nobita.glb` and `dist/stage.glb`):

```bash
# 1. Install dependencies
npm install --legacy-peer-deps

# 2. Run unit tests (no GPU or network required)
npm test

# 3. Auto-generate a recipe for a .glb model (reports matched & unmatched materials)
node bin/cli.mjs init dist/stage.glb --source procedural --out recipes/stage.draft.json

# 4. Validate recipe schema and model material coverage
node bin/cli.mjs validate recipes/nobita.lookdev.json

# 5. Fetch & verify CC0 Poly Haven 2K textures, HDRI skies, and SHA-256 OIDN weights
node bin/cli.mjs fetch recipes/nobita.lookdev.json

# 6. Verify cached assets and OIDN SHA-256 completely offline
node bin/cli.mjs validate recipes/nobita.lookdev.json --offline

# 7. Render a WebGPU path-traced + OIDN denoised PNG from CLI (add --json for agents)
node bin/cli.mjs render recipes/nobita.lookdev.json \
  --camera hero --env afternoon --samples 24 --width 1280 --height 900 \
  --out dist/nobita_photo.png

# 8. Launch the interactive WebGPU studio
node bin/cli.mjs serve recipes/nobita.lookdev.json --port 8788

# 9. Build a self-contained 1K static HTML website (`build` defaults to `--res 1k` for compact bundles; pass `--res 2k` to reuse a 2K cache)
node bin/cli.mjs fetch recipes/nobita.lookdev.json --res 1k
node bin/cli.mjs build recipes/nobita.lookdev.json \
  --out deploy/nobita-lookdev --res 1k --offline \
  --fallback "Afternoon=docs/screenshots/afternoon.jpg,Golden=docs/screenshots/golden.jpg"

# 10. (Optional) Run strict 3/3 real-GPU WebGPU smoke tests (requires WebGPU Chrome/Edge + 1K & OIDN caches from step 9)
npm run test:gpu
```

> **Using models outside `sculta-lookdev/`**: By default, workspace paths resolve relative to the `sculta-lookdev` package root. Pass `--root <dir>` when your `.glb` model lives in another project folder (e.g. `node sculta-lookdev/bin/cli.mjs render my.lookdev.json --root . --out photo.png`).

## MCP Server (for AI Agents)

Register `bin/mcp.mjs` as a stdio MCP server exposing 5 structured tools (`lookdev_init`, `lookdev_validate`, `lookdev_fetch`, `lookdev_render`, `lookdev_build`) with JSON-RPC 2.0 batch/error handling and protocol version negotiation (`2025-06-18`, `2025-03-26`, `2024-11-05`):

```json
{
  "mcpServers": {
    "sculta-lookdev": {
      "command": "node",
      "args": ["/path/to/sculta-lookdev/bin/mcp.mjs"]
    }
  }
}
```

## License & Attribution

- Code: MIT
- Textures & HDRI environments fetched at runtime: CC0 via [Poly Haven](https://polyhaven.com/) ("Powered by Poly Haven")
- Denoiser weights: Intel Open Image Denoise via [`pmndrs/denoiser-weights`](https://github.com/pmndrs/denoiser-weights)
