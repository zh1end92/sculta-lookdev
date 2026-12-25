/**
 * Official-SDK thin MCP adapter for sculta-lookdev (v1.2).
 *
 * One-way facade over `lib/runtime/workflows.mjs` built on `@modelcontextprotocol/sdk` + `zod`.
 * Zero hand-rolled JSON-RPC parsing, zero duplicated validation or cache logic.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ERROR_CODES, formatSuccessJson, formatErrorJson } from '../core/errors.mjs';
import { VALID_RESOLUTIONS } from '../core/cache.mjs';
import {
  VALID_BACKDROP_STYLES,
  VALID_MATERIAL_SOURCES,
  MIN_TURNTABLE_STEPS,
  MAX_TURNTABLE_STEPS,
} from '../core/constants.mjs';
import { QUALITY_PRESETS } from '../core/presets.mjs';
import { PKG_ROOT } from './workspace-paths.mjs';
import {
  runInspect,
  runPresets,
  runInit,
  runValidate,
  runFetch,
  runRender,
} from './workflows.mjs';

const PKG_META = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
const QUALITY_NAMES = Object.keys(QUALITY_PRESETS);

const nonEmptyStr = () => z.string().trim().min(1);
const resolutionSchema = z.enum(VALID_RESOLUTIONS);
const backdropSchema = z.enum(VALID_BACKDROP_STYLES);
const sourceSchema = z.enum(VALID_MATERIAL_SOURCES);
const qualitySchema = z.enum(QUALITY_NAMES);

function toMatFlag(mat, materials) {
  const parts = [];
  if (typeof mat === 'string' && mat.trim()) {
    parts.push(mat.trim());
  }
  if (materials && typeof materials === 'object') {
    for (const [matName, presetId] of Object.entries(materials)) {
      parts.push(`${matName}=${presetId}`);
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function jsonTextContent(payload) {
  return { type: 'text', text: JSON.stringify(payload, null, 2) };
}

async function runToolEnvelope(command, fn) {
  try {
    const res = await fn();
    if (res && res.ok === false) {
      const allErrs = [...(res.data?.errors || []), ...(res.data?.cacheErrors || [])];
      const first = allErrs[0] || { code: ERROR_CODES.INVALID_RECIPE, message: `${command} failed.` };
      return {
        isError: true,
        content: [
          jsonTextContent({
            ok: false,
            command,
            error: { ...first, details: allErrs },
            data: res.data,
            warnings: res.warnings || [],
          }),
        ],
      };
    }

    const content = [jsonTextContent(formatSuccessJson(command, res.data, res.warnings || []))];
    if (res?.imageBase64) {
      content.push({
        type: 'image',
        mimeType: 'image/png',
        data: res.imageBase64,
      });
    }
    return { content };
  } catch (err) {
    return {
      isError: true,
      content: [jsonTextContent(formatErrorJson(command, err))],
    };
  }
}

/** Creates a configured McpServer instance backed one-way by `lib/runtime/workflows.mjs`. */
export function createLookdevMcpServer() {
  const server = new McpServer({
    name: 'sculta-lookdev',
    version: PKG_META.version || '1.2.0',
  });

  server.registerTool(
    'lookdev_presets',
    {
      title: 'List LookDev Presets',
      description:
        'List all curated PBR material presets, studio/sky environments, quality tiers, UV modes, backdrop styles, and multi-view/turntable options.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => runToolEnvelope('presets', () => runPresets()),
  );

  server.registerTool(
    'lookdev_inspect',
    {
      title: 'Inspect Sculta GLB Model',
      description:
        'Fast read-only inspection (~10ms, no GPU) of a Sculta 0.5.0/0.4.x .glb file: materials, area shares, UVs, vertex colors, embedded textures, unassigned parts, cameras, lights, and world bounding box.',
      inputSchema: {
        modelPath: nonEmptyStr().describe('Path to the Sculta .glb file to inspect.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ modelPath }) => runToolEnvelope('inspect', () => runInspect({ modelPath })),
  );

  server.registerTool(
    'lookdev_init',
    {
      title: 'Create Starter LookDev Recipe',
      description:
        'Generate a minimal LookDev JSON recipe from a Sculta .glb model without black-box material name guessing.',
      inputSchema: {
        modelPath: nonEmptyStr().describe('Path to the Sculta .glb file.'),
        outPath: nonEmptyStr().optional().describe('Output path for the generated .json recipe.'),
        root: nonEmptyStr().optional().describe('Workspace root directory.'),
        env: nonEmptyStr().optional().describe('Environment preset ID (default "studio").'),
        backdrop: backdropSchema.optional().describe('Ground backdrop style: none, plane, or cyclorama.'),
        resolution: resolutionSchema.optional().describe('Asset resolution tier: 1k, 2k, or 4k.'),
        mat: nonEmptyStr().optional().describe('Comma-separated inline bindings: "partA=presetA,partB=presetB".'),
        materials: z
          .record(nonEmptyStr(), nonEmptyStr())
          .optional()
          .describe('Explicit material-to-preset map, e.g. { "gear_body": "anodized_aluminum" }.'),
        source: sourceSchema.optional().describe('Material texture source: procedural or polyhaven.'),
        name: nonEmptyStr().optional().describe('Display name for the recipe.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runToolEnvelope('init', () =>
        runInit({
          modelPath: args.modelPath,
          outPath: args.outPath,
          root: args.root,
          environment: args.env || 'studio',
          backdrop: args.backdrop,
          resolution: args.resolution || '1k',
          matFlag: toMatFlag(args.mat, args.materials),
          materialSource: args.source,
          name: args.name,
        }),
      ),
  );

  server.registerTool(
    'lookdev_validate',
    {
      title: 'Validate LookDev Recipe',
      description:
        'Validate a LookDev recipe schema, Sculta GLB material/camera contract, and (with offline=true) strict SHA-256 local cache integrity.',
      inputSchema: {
        recipePath: nonEmptyStr().describe('Path to the LookDev .json recipe.'),
        root: nonEmptyStr().optional().describe('Workspace root directory.'),
        resolution: resolutionSchema.optional().describe('Override resolution tier (1k, 2k, 4k).'),
        offline: z.boolean().optional().describe('Verify local cache strictly with zero network calls.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      runToolEnvelope('validate', () =>
        runValidate({
          recipePath: args.recipePath,
          root: args.root,
          resolution: args.resolution,
          offline: Boolean(args.offline),
        }),
      ),
  );

  server.registerTool(
    'lookdev_fetch',
    {
      title: 'Fetch & Verify LookDev Cache Assets',
      description:
        'Download and SHA-256 verify Poly Haven CC0 textures/HDRIs and Intel OIDN weights required by a recipe (or strictly verify existing cache with offline=true).',
      inputSchema: {
        recipePath: nonEmptyStr().describe('Path to the LookDev .json recipe.'),
        root: nonEmptyStr().optional().describe('Workspace root directory.'),
        resolution: resolutionSchema.optional().describe('Override resolution tier (1k, 2k, 4k).'),
        offline: z.boolean().optional().describe('Verify existing cache strictly with zero network calls.'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      runToolEnvelope('fetch', () =>
        runFetch({
          recipePath: args.recipePath,
          root: args.root,
          resolution: args.resolution,
          offline: Boolean(args.offline),
        }),
      ),
  );

  server.registerTool(
    'lookdev_render',
    {
      title: 'Render Photorealistic WebGPU Preview',
      description:
        'Render a Sculta .glb model or LookDev .json recipe via headless WebGPU path tracing + Intel OIDN denoising. Supports single-view, single-session multi-view (views), 360-degree turntable (turntable), and stitched contact sheets (contactSheet).',
      inputSchema: {
        inputPath: nonEmptyStr().describe('Path to a Sculta .glb model or a LookDev .json recipe.'),
        outPath: nonEmptyStr()
          .optional()
          .describe('Output PNG path (single view / contact sheet) or output directory (batch views/turntable).'),
        root: nonEmptyStr().optional().describe('Workspace root directory.'),
        env: nonEmptyStr().optional().describe('Environment preset or recipe environment key.'),
        camera: nonEmptyStr().optional().describe('Camera name (model or recipe camera).'),
        views: z
          .union([nonEmptyStr(), z.array(nonEmptyStr()).min(1)])
          .optional()
          .describe('Multi-view spec ("4", "quad", "hero4", "all", comma string, or array of view/camera names). Mutually exclusive with turntable.'),
        turntable: z
          .number()
          .int()
          .min(MIN_TURNTABLE_STEPS)
          .max(MAX_TURNTABLE_STEPS)
          .optional()
          .describe(`Evenly spaced 360-degree turntable frame count (${MIN_TURNTABLE_STEPS}..${MAX_TURNTABLE_STEPS}). Mutually exclusive with views.`),
        contactSheet: z
          .boolean()
          .optional()
          .describe('Stitch multi-view / turntable frames into one labeled contact sheet PNG.'),
        backdrop: backdropSchema.optional().describe('Ground backdrop style: none, plane, or cyclorama.'),
        mat: nonEmptyStr().optional().describe('Comma-separated inline material bindings: "partA=presetA,partB=presetB".'),
        materials: z
          .record(nonEmptyStr(), nonEmptyStr())
          .optional()
          .describe('Explicit material-to-preset map, e.g. { "gear_body": "anodized_aluminum" }.'),
        source: sourceSchema.optional().describe('Material texture source: procedural or polyhaven.'),
        resolution: resolutionSchema.optional().describe('Poly Haven resolution tier: 1k, 2k, or 4k.'),
        quality: qualitySchema.optional().describe('Quality preset: fast, standard, or high.'),
        width: z.number().int().positive().optional().describe('Output image width in pixels (per view).'),
        height: z.number().int().positive().optional().describe('Output image height in pixels (per view).'),
        samples: z.number().int().positive().optional().describe('Path-tracing samples per pixel.'),
        mode: z.enum(['pbr', 'raw']).optional().describe('Render mode: pbr (default) or raw.'),
        denoise: z.boolean().optional().describe('Enable/disable Intel OIDN GPU denoising (default true).'),
        offline: z.boolean().optional().describe('Strictly forbid network fetches; require local cache.'),
        timeoutSec: z.number().int().positive().optional().describe('Render timeout in seconds.'),
        includeImage: z
          .boolean()
          .optional()
          .describe('Include the primary output PNG (or contact sheet) inline as a base64 MCP image block (default false).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      runToolEnvelope('render', async () => {
        const res = await runRender({
          inputPath: args.inputPath,
          root: args.root,
          outPath: args.outPath,
          envKey: args.env || '',
          camKey: args.camera || '',
          views: args.views,
          turntable: args.turntable,
          contactSheet: Boolean(args.contactSheet),
          backdrop: args.backdrop,
          matFlag: toMatFlag(args.mat, args.materials),
          materialSource: args.source,
          resolution: args.resolution,
          quality: args.quality,
          width: args.width,
          height: args.height,
          samples: args.samples,
          mode: args.mode || 'pbr',
          denoise: args.denoise,
          offline: Boolean(args.offline),
          timeoutSec: args.timeoutSec,
        });
        if (args.includeImage && res?.data?.outPath) {
          const buf = await fsp.readFile(res.data.outPath);
          return { ...res, imageBase64: buf.toString('base64') };
        }
        return res;
      }),
  );

  return server;
}
