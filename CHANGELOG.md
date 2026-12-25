# Changelog

All notable changes to `sculta-lookdev` are documented in this file.

## [0.1.0] - 2026-12-25

### Added
- **Universal `.glb` LookDev CLI (`sculta-lookdev`)**: `init`, `validate`, `fetch`, `serve`, `render`, and `build` commands with `--json` structured output and `--offline` cache verification.
- **Zero-dependency binary glTF 2.0 inspector (`lib/glb-inspect.mjs`)**: Parses uncompressed `.glb` files (`TRIANGLES`, `TRIANGLE_STRIP`, `TRIANGLE_FAN`), computes world-space bounding boxes and per-material surface areas, enforces glTF 2.0 default PBR factors, and uses collision-free canonical material keys (`@mat:<idx>`, `@mesh:<idx>:prim:<idx>`) shared identically with runtime Three.js `GLTFLoader`.
- **Semantic material preset engine (`lib/material-presets.mjs`)**: 3-tier tokenized matcher supporting both CC0 Poly Haven textures and built-in zero-image procedural PBR generators (`lib/procedural-materials.mjs`, `lib/procedural-sky.mjs`), with explicit unmatched/typo warnings.
- **Hardened asset cache & Intel OIDN WebGPU denoising**: Magic-byte + SHA-256 verification for Poly Haven textures/HDRIs, pinned SHA-256 verification for OIDN `balanced` and `small` weights, separate texture/OIDN base URLs (`lib/cache-paths.mjs`), and automatic non-denoised fallback.
- **Metric world-space UV modes (`auto` | `box` | `keep`)** and optional recipe `lights` (`point` | `spot` | `rect`) with full schema validation (`lib/recipe-validate.mjs`).
- **Zero-dependency stdio MCP server (`sculta-lookdev-mcp`)**: Exposes `lookdev_init`, `lookdev_validate`, `lookdev_fetch`, `lookdev_render`, and `lookdev_build` with JSON-RPC 2.0 batching, protocol version negotiation (`2025-06-18` / `2025-03-26` / `2024-11-05`), and schema-driven `-32602` validation.
- **Static HTML bundle builder (`lib/builder.mjs`)**: Produces zero-CDN, self-contained deployable websites with automatic non-WebGPU / `file://` pre-rendered photo gallery fallback.
- **Automated testing & CI**: 10 unit/integration tests (`npm test`), strict 3/3 real-GPU WebGPU smoke suite (`npm run test:gpu`), and GitHub Actions CI matrix across Linux & Windows on Node 20/22/24.
