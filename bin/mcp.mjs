#!/usr/bin/env node
/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP Server for sculta-lookdev.
 * Exposes 5 compact AI-agent tools:
 *   lookdev_init, lookdev_validate, lookdev_fetch, lookdev_render, lookdev_build
 */
import readline from 'node:readline';
import { runInit, runValidate, runFetch, runRender, runBuild } from '../lib/commands.mjs';

const SERVER_INFO = { name: 'sculta-lookdev-mcp', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'lookdev_init',
    description: 'Inspect a binary .glb model (bbox, materials, surface areas, UV presence) and generate a LookDev JSON recipe using built-in semantic material presets, reporting unmatched materials.',
    inputSchema: {
      type: 'object',
      properties: {
        modelPath: { type: 'string', description: 'Path to .glb model file' },
        outPath: { type: 'string', description: 'Destination path for generated recipe JSON' },
        root: { type: 'string', description: 'Workspace root directory' },
        source: { type: 'string', enum: ['polyhaven', 'procedural'], description: 'Material backend (default: polyhaven)' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Default Poly Haven resolution' },
      },
      required: ['modelPath'],
    },
  },
  {
    name: 'lookdev_validate',
    description: 'Validate a LookDev recipe JSON against schema rules, the target .glb material list (flagging unmatched/unused materials), and optionally offline cache integrity.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', description: 'Path to recipe JSON' },
        root: { type: 'string', description: 'Workspace root directory' },
        offline: { type: 'boolean', description: 'Verify cached assets and OIDN SHA-256 offline' },
      },
      required: ['recipePath'],
    },
  },
  {
    name: 'lookdev_fetch',
    description: 'Download and verify (or check offline) all CC0 Poly Haven textures, HDRI skies, and SHA-256 verified Intel OIDN weights required by a recipe.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', description: 'Path to recipe JSON' },
        offline: { type: 'boolean', description: 'Verify local cache only without network calls' },
      },
      required: ['recipePath'],
    },
  },
  {
    name: 'lookdev_render',
    description: 'Render a photorealistic WebGPU path-traced + OIDN denoised PNG image from a LookDev recipe using local headless Chrome/Edge.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', description: 'Path to recipe JSON' },
        outPath: { type: 'string', description: 'Destination PNG path' },
        root: { type: 'string', description: 'Workspace root directory' },
        camera: { type: 'string', description: 'Camera preset key from recipe' },
        env: { type: 'string', description: 'Environment preset key from recipe' },
        samples: { type: 'integer', description: 'Target samples per pixel (default: 24)' },
        width: { type: 'integer', description: 'Image width in pixels (default: 1280)' },
        height: { type: 'integer', description: 'Image height in pixels (default: 900)' },
        mode: { type: 'string', enum: ['pbr', 'raw'], description: 'Material mode (default: pbr)' },
        denoise: { type: 'boolean', description: 'Enable Intel OIDN WebGPU denoiser (default: true)' },
      },
      required: ['recipePath', 'outPath'],
    },
  },
  {
    name: 'lookdev_build',
    description: 'Build a self-contained static HTML website bundle (1K textures or pure procedural, with non-WebGPU fallback gallery) ready for Cloudflare Pages / GitHub Pages / Netlify.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', description: 'Path to recipe JSON' },
        outDir: { type: 'string', description: 'Output directory for static site' },
        root: { type: 'string', description: 'Workspace root directory' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Texture/HDRI resolution (default: 1k)' },
        offline: { type: 'boolean', description: 'Require assets to exist in local cache without network' },
      },
      required: ['recipePath', 'outDir'],
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleToolCall(name, args = {}) {
  if (name === 'lookdev_init') return runInit(args);
  if (name === 'lookdev_validate') return runValidate(args);
  if (name === 'lookdev_fetch') return runFetch(args);
  if (name === 'lookdev_render') {
    return runRender({
      recipePath: args.recipePath,
      outPath: args.outPath,
      root: args.root,
      camKey: args.camera || '',
      envKey: args.env || '',
      samples: args.samples ?? 24,
      width: args.width ?? 1280,
      height: args.height ?? 900,
      mode: args.mode || 'pbr',
      denoise: args.denoise !== false,
    });
  }
  if (name === 'lookdev_build') return runBuild(args);
  throw new Error(`Unknown tool: ${name}`);
}

async function handleRequest(req) {
  const { id, method, params } = req;

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: SERVER_INFO,
        capabilities: { tools: {} },
      },
    });
  }

  if (method === 'notifications/initialized') return;

  if (method === 'ping') {
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }

  if (method === 'tools/call') {
    try {
      const data = await handleToolCall(params?.name, params?.arguments || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: data?.ok === false,
        },
      });
    } catch (err) {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) }],
          isError: true,
        },
      });
    }
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
    return;
  }
  handleRequest(req).catch((err) => {
    if (req.id !== undefined) {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: err.message || String(err) } });
    }
  });
});
