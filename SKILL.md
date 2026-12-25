---
name: sculta-lookdev
description: Render photorealistic WebGPU path-traced previews and inspect Sculta 0.5.0 GLB models with Intel OIDN denoising, metric box UV projection, and curated procedural or Poly Haven CC0 PBR materials. Use after generating or editing a Sculta `.glb` when you need realistic lighting, materials, reflections, or visual verification beyond Sculta's software rasterizer.
---

# sculta-lookdev — Sculta 0.5.0 Photorealistic Preview Skill

Dedicated WebGPU path-tracing + Intel OIDN denoiser preview companion for [Sculta](https://github.com/wrong-nebula/sculta) (`0.5.0` and `0.4.x` `.glb` exports). Preserves Sculta `0.5.0` `camera()`, `sun()`, `light()`, `box_uv()`, `vcolor()`, embedded textures, `transmission`/`ior`, and `inst()` instances automatically.

## 1. Fast AI Verification Loop (1–2 Commands)

Always pass `--json` for compact, stable structured output (`{ ok, command, data, warnings }` or `{ ok: false, command, error: { code, message, hint } }`). Missing cached assets (OIDN weights / Poly Haven maps) are fetched automatically unless `--offline` is set.

```bash
# Step 1 (Optional, ~10ms, zero GPU): inspect materials, UVs, cameras, lights, and bare parts
sculta-lookdev inspect model.glb --json

# Step 2 (1-shot fast preview, 800x600 @ 8 spp + OIDN): honors Sculta's own camera()/sun()/light()
sculta-lookdev render model.glb --out preview.png --quality fast --json

# Step 2b (Override specific Sculta materials with explicit presets + studio softbox & cyclorama):
sculta-lookdev render model.glb \
  --mat pedestal=walnut,gear_body=chrome,accent_ring=copper,gradient_orb=velvet,glass_dome=tinted_glass \
  --env studio_softbox --backdrop cyclorama --quality fast --out preview.png --json

# Step 2c (Single-session 4-view 2x2 contact sheet or 360-degree turntable for full spatial verification):
sculta-lookdev render model.glb --views 4 --contact-sheet --env studio_softbox --backdrop cyclorama --quality fast --out quad.png --json
sculta-lookdev render model.glb --turntable 8 --contact-sheet --quality fast --out turntable.png --json
```

**MCP clients (no shell required)**: run `sculta-lookdev-mcp` (`node bin/mcp.mjs`) to expose `lookdev_presets`, `lookdev_inspect`, `lookdev_init`, `lookdev_validate`, `lookdev_fetch`, and `lookdev_render` (supports `materials` map, `views`, `turntable`, `contactSheet`, and optional `includeImage: true`).

Use `--source polyhaven` with `--mat` to bind CC0 scanned Poly Haven maps instead of zero-download procedural PBR textures (`--source procedural`, default).

For repeated multi-shot lookdev, save a minimal starter recipe and render from it:

```bash
sculta-lookdev init model.glb --out recipes/model.lookdev.json --json
sculta-lookdev validate recipes/model.lookdev.json --json
sculta-lookdev render recipes/model.lookdev.json --quality standard --out final.png --json
```

Launch an interactive WebGPU viewport for human inspection (`--json` outputs the startup URL envelope once listening; add `--no-denoise` to preview offline without OIDN weights):

```bash
sculta-lookdev serve model.glb --port 8788 --json
```

## 2. Explicit Preset Catalog (No Black-Box Guessing)

Query live metadata anytime via `sculta-lookdev presets --json`.

- **Material presets (28 total, `--mat name=preset` or `materials.<name>.preset`)**:
  - Architectural: `plaster`, `brick`, `concrete`, `wood_plank`, `wood_dark`, `roof_tile`, `stone`, `grass`, `gravel`, `marble`
  - Metals: `brushed_steel`, `anodized_aluminum`, `chrome`, `copper`, `brass`, `painted_metal`
  - Product / Furniture / Organic: `walnut`, `leather`, `plastic_gloss`, `plastic_matte`, `rubber`, `ceramic`, `fabric`, `velvet`
  - Optical / Emissive: `glass`, `tinted_glass`, `frosted_glass`, `emissive`
- **Environment presets (10 total, `--env <name>` or `environment`)**:
  - Zero-download photography studios: `studio_softbox` (bright neutral softboxes), `studio_dark` (moody charcoal rim-lit studio)
  - Zero-download analytic outdoor skies: `studio` (default), `daylight`, `golden`
  - Poly Haven CC0 360° studio & sky HDRIs: `photo_studio`, `photo_studio_dramatic`, `sky_afternoon`, `sky_golden`, `sky_dusk`
- **Studio backdrop (`--backdrop <style>` or `render.groundBackdrop.style`)**:
  - `none` | `plane` (flat ground) | `cyclorama` (seamless curved studio L-sweep auto-anchored to model bottom)
- **UV projection (`uvMode`)**:
  - `auto` (default — preserves Sculta `box_uv()` / `unwrap()`, projects metric box UV when missing), `box`, `cylindrical` (seamless curved cylinder + planar caps), `spherical` (seamless sphere + stabilized poles), `keep`
- **Multi-view & turntable (`--views`, `--turntable`, `--contact-sheet`)**:
  - Standard views: `front`, `right`, `back`, `left`, `hero`, `top` (plus any named model/recipe camera); aliases: `4` / `quad` (`front,right,back,left`), `hero4` (`hero,right,back,top`), `all`
  - Turntable: `--turntable <2..36>` evenly spaced 360° orbit shots (mutually exclusive with `--views`); add `--contact-sheet` to stitch all shots into one labeled PNG grid inside the same browser session
- **Quality tiers (`--quality <tier>`)**:
  - `fast`: `800×600`, `8 spp`, OIDN on (default for direct `.glb` previews)
  - `standard`: `1280×900`, `24 spp`, OIDN on (default for `.json` recipes)
  - `high`: `1920×1080`, `64 spp`, OIDN on
  - Individual flags (`--width`, `--height`, `--samples`, `--no-denoise`, `--res 1k|2k`) override any single setting.

## 3. Minimal Recipe Schema

Everything except `model` is optional. Omitted cameras inherit Sculta `0.5.0` `camera()` nodes (or auto-frame `hero`). Omitted materials keep their authentic Sculta appearance (including embedded textures and `vcolor()`).

```json
{
  "model": "dist/my_part.glb",
  "resolution": "1k",
  "environment": "studio",
  "modelLights": "keep",
  "materials": {
    "housing": { "preset": "painted_metal", "tint": [0.18, 0.56, 0.60] },
    "flange": { "preset": "brushed_steel", "source": "polyhaven" }
  }
}
```

- `resolution`: single global resolution (`1k` default, or `2k` / `4k`) shared across all commands.
- `environment` vs `environments`: mutually exclusive — declare either shorthand `"environment": "studio"` **or** a named `"environments": { ... }` map, never both.
- `uvMode`: `"auto"` (default — keeps Sculta `box_uv()` / `unwrap()` UVs, projects 1:1 meter box UVs only when missing), `"box"`, `"cylindrical"`, `"spherical"`, or `"keep"`.
- `render.groundBackdrop`: `{ "enabled": true, "style": "plane" | "cyclorama", "color"?: [r,g,b], "roughness"?: 0..1, "y"?: number, "size"?: number }` (or override via `--backdrop none|plane|cyclorama`).
- Physical PBR override fields supported natively by WebGPU path tracing: `tint`, `roughness`, `metalness`, `clearcoat`, `clearcoatRoughness`, `sheen`, `sheenRoughness`, `sheenColor`, `anisotropy`, `anisotropyRotation`, `transmission`, `ior`, `thickness`, `attenuationColor`, `attenuationDistance`, `emissive`, `emissiveIntensity`, `normalScale`.
- `modelLights`: `"keep"` (default — uses Sculta `sun()` / `light()` without stacking a duplicate default sun) or `"ignore"`.

## 4. Sculta GLB Contract & Common Error / Warning Codes

- Only standard uncompressed binary glTF 2.0 (`TRIANGLES`) exported by Sculta is supported.
- Parts without `mat(...)` always preview natively and emit `WARN_UNASSIGNED_PART` (with or without `--mat`); add `| mat("name", ...)` in Sculta to override them with a preset.
- Assigned glTF materials with blank names fail fast with `ERR_UNNAMED_MATERIAL`.
- Material source precedence is uniform for string and object specs: per-material `source` > CLI `--source` > recipe `materialSource` > `"procedural"`. Invalid source values fail fast instead of falling back.
- Explicit `--env <name>` applies that environment's sun policy consistently for both `.glb` and `.json` inputs.
- If a requested Poly Haven resolution (e.g. `4k`) is unavailable upstream, lookdev falls back to the highest lower resolution (`2k` before `1k`) and emits `WARN_RESOLUTION_FALLBACK`.

| Code | Meaning & Fast Fix |
|---|---|
| `ERR_FILE_NOT_FOUND` | Wrong `.glb`/`.json` path; verify path or pass `--root <dir>` |
| `ERR_PATH_OUTSIDE_ROOT` | Model is outside `--root` (or on another Windows drive); pass `--root` containing the model |
| `ERR_UNSUPPORTED_GLB` | Compressed (Draco/meshopt), sparse, or non-triangle mesh; re-export directly from Sculta |
| `ERR_UNNAMED_MATERIAL` | A glTF material has an empty name; assign `mat("name", ...)` in Sculta |
| `ERR_UNKNOWN_PRESET` | Invalid preset ID; run `sculta-lookdev presets --json` |
| `ERR_ASSET_FETCH` | Upstream Poly Haven API 404 or network failure while fetching textures/HDRIs; verify the Poly Haven asset ID or use `--source procedural` / `--offline` |
| `ERR_CACHE_MISSING` / `ERR_CACHE_CORRUPT` | Missing or corrupted asset under `--offline`; re-run without `--offline` or run `fetch` |
| `ERR_BROWSER_NOT_FOUND` | Chrome/Edge not found; install Chrome/Edge or set `SCULTA_BROWSER` |
