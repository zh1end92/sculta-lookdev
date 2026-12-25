# sculta-lookdev

AI-native photorealistic PBR LookDev & WebGPU Monte Carlo path-tracing bridge for [Sculta](https://github.com/wrong-nebula/sculta) (and any `.glb`) models.

## Why this exists

Sculta generates strict, watertight polyhedral `.glb` meshes in milliseconds, but intentionally exports **0 UV textures, 0 lights, and 0 cameras**. Rather than reinventing geometry, textures, or a raytracer, `sculta-lookdev` connects four open ecosystems with a declarative JSON recipe and a zero-dependency stdio MCP server:

1. **Geometry**: [`sculta-3d`](https://github.com/wrong-nebula/sculta) (or any binary glTF 2.0 `.glb`)
2. **Photogrammetry Materials & 360° Skies**: [Poly Haven Public API](https://polyhaven.com/) (CC0 scanned Diffuse / Normal / Roughness maps + HDRI skies, verified & cached locally) — plus a built-in zero-image **Procedural PBR Material Warehouse & Analytic Sky** fallback (`lib/procedural-materials.mjs`, `lib/procedural-sky.mjs`)
3. **Multi-Bounce Physical Path Tracing & Neural Denoising**: [`three-gpu-pathtracer`](https://github.com/gkjohnson/three-gpu-pathtracer) (`WebGPUPathTracer` + `PhysicalCamera` + `OIDNDenoiser`) + [`oidn-webgpu`](https://github.com/pissang/oidn-webgpu) (Intel Open Image Denoise guided by HDR Albedo + Normal buffers, ~1.8 MB SHA-256 verified weights)
4. **AI Agent Interface**: Structured `--json` CLI output + zero-dependency stdio MCP server (`sculta-lookdev-mcp`)

### Key capabilities
- **`init` & `validate` for any `.glb` model**: Parses binary `.glb` files (bounding box, material names, surface areas, UV presence), auto-frames cameras, auto-maps common semantic material names (`wall`, `roof_tile`, `wood`, `steel`, `brass`, `ceramic`, `glass`, `concrete`, `stone`, `cloth`, etc.), and explicitly warns on unmatched or misspelled materials.
- **Smart `uvMode` (`auto` | `box` | `keep`)**: Preserves existing `TEXCOORD_0` UVs on already-unwrapped models (`auto` / `keep`), or projects exact 1:1 meter-scale world-space box UVs (`auto` / `box`) on untextured CAD/Sculta meshes.
- **Hardened asset cache & offline mode**: Magic-byte verification for Poly Haven textures/HDRIs, pinned SHA-256 verification for OIDN denoiser weights, and `--offline` validation/build support.
- **Interactive WebGPU Studio, Headless CLI Renderer & Static HTML Builder**: Render lossless PNGs via local Chrome/Edge with clean Windows process-tree teardown and automatic non-denoised fallback, or build a self-contained static HTML bundle (1K textures or zero-image procedural) with a non-WebGPU photo gallery fallback.

## Requirements

- Node.js `>= 20`
- For GPU rendering (`serve` / `render`): Chrome or Edge with WebGPU enabled

## Quickstart

```bash
# 1. Install dependencies
npm --prefix sculta-lookdev install --legacy-peer-deps

# 2. Auto-generate a recipe for ANY .glb model (reports matched & unmatched materials)
node sculta-lookdev/bin/cli.mjs init dist/stage.glb --out sculta-lookdev/recipes/stage.lookdev.json

# 3. Validate schema, model material coverage, and offline cache
node sculta-lookdev/bin/cli.mjs validate sculta-lookdev/recipes/nobita.lookdev.json --offline

# 4. Fetch & verify CC0 Poly Haven textures, HDRI skies, and SHA-256 OIDN weights
node sculta-lookdev/bin/cli.mjs fetch sculta-lookdev/recipes/nobita.lookdev.json

# 5. Render a WebGPU path-traced + OIDN denoised PNG from CLI (add --json for agents)
node sculta-lookdev/bin/cli.mjs render sculta-lookdev/recipes/nobita.lookdev.json \
  --camera hero --env afternoon --samples 24 --width 1280 --height 900 \
  --out dist/nobita_photo_fast.png

# 6. Launch the interactive WebGPU studio
node sculta-lookdev/bin/cli.mjs serve sculta-lookdev/recipes/nobita.lookdev.json --port 8788

# 7. Build a self-contained static HTML website (1K web textures + non-WebGPU fallback gallery)
node sculta-lookdev/bin/cli.mjs build sculta-lookdev/recipes/nobita.lookdev.json \
  --out deploy/nobita-lookdev --res 1k \
  --fallback "Afternoon=dist/fallback_jpg/afternoon.jpg,Golden Hour=dist/fallback_jpg/golden.jpg"

# 8. Run unit tests (no GPU required)
npm --prefix sculta-lookdev test
```

## MCP Server (for AI Agents)

Register `bin/mcp.mjs` as a stdio MCP server exposing 5 structured tools (`lookdev_init`, `lookdev_validate`, `lookdev_fetch`, `lookdev_render`, `lookdev_build`):

```json
{
  "mcpServers": {
    "sculta-lookdev": {
      "command": "node",
      "args": ["sculta-lookdev/bin/mcp.mjs"]
    }
  }
}
```

## License & Attribution

- Code: MIT
- Textures & HDRI environments fetched at runtime: CC0 via [Poly Haven](https://polyhaven.com/) ("Powered by Poly Haven")
- Denoiser weights: Intel Open Image Denoise via [`pmndrs/denoiser-weights`](https://github.com/pmndrs/denoiser-weights)
