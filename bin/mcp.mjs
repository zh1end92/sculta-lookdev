#!/usr/bin/env node
/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP Server for sculta-lookdev.
 * Exposes 5 structured AI-agent tools:
 *   lookdev_init, lookdev_validate, lookdev_fetch, lookdev_render, lookdev_build
 */
import readline from 'node:readline';
import { runInit, runValidate, runFetch, runRender, runBuild } from '../lib/commands.mjs';

const SERVER_INFO = { name: 'sculta-lookdev-mcp', version: '0.1.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'lookdev_init',
    description: 'Inspect an uncompressed binary .glb model (bbox, materials, surface areas, UV presence) and generate a LookDev JSON recipe using built-in semantic material presets, reporting unmatched materials.',
    inputSchema: {
      type: 'object',
      properties: {
        modelPath: { type: 'string', minLength: 1, description: 'Path to .glb model file' },
        outPath: { type: 'string', minLength: 1, description: 'Destination path for generated recipe JSON' },
        root: { type: 'string', minLength: 1, description: 'Workspace root directory (default: package root or model parent)' },
        source: { type: 'string', enum: ['polyhaven', 'procedural'], description: 'Material backend (default: polyhaven)' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Default Poly Haven resolution' },
      },
      required: ['modelPath'],
    },
  },
  {
    name: 'lookdev_validate',
    description: 'Validate a LookDev recipe JSON against schema rules, target .glb material coverage, and optionally offline cache SHA-256 integrity.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', minLength: 1, description: 'Path to recipe JSON' },
        root: { type: 'string', minLength: 1, description: 'Workspace root directory' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Optional resolution cache to verify' },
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
        recipePath: { type: 'string', minLength: 1, description: 'Path to recipe JSON' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Optional resolution override (e.g. 1k before offline build)' },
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
        recipePath: { type: 'string', minLength: 1, description: 'Path to recipe JSON' },
        outPath: { type: 'string', minLength: 1, description: 'Destination PNG path' },
        root: { type: 'string', minLength: 1, description: 'Workspace root directory' },
        camera: { type: 'string', description: 'Camera preset key from recipe' },
        env: { type: 'string', description: 'Environment preset key from recipe' },
        samples: { type: 'integer', minimum: 1, description: 'Target samples per pixel (default: 24)' },
        width: { type: 'integer', minimum: 1, description: 'Image width in pixels (default: 1280)' },
        height: { type: 'integer', minimum: 1, description: 'Image height in pixels (default: 900)' },
        mode: { type: 'string', enum: ['pbr', 'raw'], description: 'Material mode (default: pbr)' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Optional cache resolution override' },
        denoise: { type: 'boolean', description: 'Enable Intel OIDN WebGPU denoiser (default: true)' },
      },
      required: ['recipePath', 'outPath'],
    },
  },
  {
    name: 'lookdev_build',
    description: 'Build a self-contained static HTML website bundle (1K/2K textures or pure procedural, with non-WebGPU fallback gallery) ready for Cloudflare Pages / GitHub Pages / Netlify.',
    inputSchema: {
      type: 'object',
      properties: {
        recipePath: { type: 'string', minLength: 1, description: 'Path to recipe JSON' },
        outDir: { type: 'string', minLength: 1, description: 'Output directory for static site' },
        root: { type: 'string', minLength: 1, description: 'Workspace root directory' },
        resolution: { type: 'string', enum: ['1k', '2k'], description: 'Texture/HDRI resolution (default: 1k)' },
        offline: { type: 'boolean', description: 'Require assets to exist in local cache without network' },
      },
      required: ['recipePath', 'outDir'],
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

class JsonRpcProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.rpcCode = code;
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/** Validates tool invocation params directly from `tool.inputSchema` (single source of truth). */
function validateToolParams(name, args) {
  if (typeof name !== 'string' || !name) {
    throw new JsonRpcProtocolError(-32602, 'Invalid params: missing tool "name" string');
  }
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    throw new JsonRpcProtocolError(-32602, `Invalid params: unknown tool "${name}"`);
  }
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    throw new JsonRpcProtocolError(-32602, 'Invalid params: "arguments" must be an object');
  }
  const actual = args || {};
  const schema = tool.inputSchema || {};
  for (const reqKey of schema.required || []) {
    const val = actual[reqKey];
    if (val === undefined || val === null || (typeof val === 'string' && !val.trim())) {
      throw new JsonRpcProtocolError(-32602, `Invalid params: missing required argument "${reqKey}"`);
    }
  }
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const val = actual[key];
    if (val === undefined) continue;
    if (prop.type === 'string') {
      if (typeof val !== 'string') {
        throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be a string`);
      }
      if (prop.minLength && val.trim().length < prop.minLength) {
        throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be a non-empty string`);
      }
    }
    if (prop.type === 'boolean' && typeof val !== 'boolean') {
      throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be a boolean`);
    }
    if (prop.type === 'integer') {
      if (!Number.isInteger(val)) {
        throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be an integer`);
      }
      if (prop.minimum !== undefined && val < prop.minimum) {
        throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be >= ${prop.minimum}`);
      }
    }
    if (prop.enum && !prop.enum.includes(val)) {
      throw new JsonRpcProtocolError(-32602, `Invalid params: "${key}" must be one of [${prop.enum.join(', ')}]`);
    }
  }
  return actual;
}

const TOOL_HANDLERS = {
  lookdev_init: (args) => runInit(args),
  lookdev_validate: (args) => runValidate(args),
  lookdev_fetch: (args) => runFetch(args),
  lookdev_render: (args) =>
    runRender({
      recipePath: args.recipePath,
      outPath: args.outPath,
      root: args.root,
      camKey: args.camera || '',
      envKey: args.env || '',
      samples: args.samples ?? 24,
      width: args.width ?? 1280,
      height: args.height ?? 900,
      mode: args.mode || 'pbr',
      resolution: args.resolution,
      denoise: args.denoise !== false,
    }),
  lookdev_build: (args) => runBuild(args),
};

function executeTool(name, args) {
  return TOOL_HANDLERS[name](args);
}

/**
 * Processes a single JSON-RPC 2.0 request object and returns a response object,
 * or `null` when the message is a valid notification (no `id` member).
 */
async function processSingleRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' } };
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const id = hasId ? req.id : undefined;

  if (req.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: hasId ? id : null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
  }
  if (typeof req.method !== 'string' || !req.method) {
    return { jsonrpc: '2.0', id: hasId ? id : null, error: { code: -32600, message: 'Invalid Request: missing method string' } };
  }

  const { method, params } = req;

  // Per JSON-RPC 2.0: notifications (messages without an `id` property) MUST NOT receive a response.
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = params?.protocolVersion;
    const protocolVersion =
      typeof requestedVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        serverInfo: SERVER_INFO,
        capabilities: { tools: {} },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: expected params object' } };
    }
    let validatedArgs;
    try {
      validatedArgs = validateToolParams(params.name, params.arguments);
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: err.rpcCode || -32602, message: err.message || 'Invalid params' },
      };
    }

    try {
      const data = await executeTool(params.name, validatedArgs);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: data?.ok === false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) }],
          isError: true,
        },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function handlePayload(payload) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } });
      return;
    }
    const results = [];
    for (const item of payload) {
      try {
        const res = await processSingleRequest(item);
        if (res !== null) results.push(res);
      } catch (err) {
        const hasId = item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'id');
        if (hasId) {
          results.push({ jsonrpc: '2.0', id: item.id, error: { code: -32603, message: err.message || String(err) } });
        }
      }
    }
    if (results.length > 0) send(results);
    return;
  }

  try {
    const res = await processSingleRequest(payload);
    if (res !== null) send(res);
  } catch (err) {
    const hasId = payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'id');
    send({
      jsonrpc: '2.0',
      id: hasId ? payload.id : null,
      error: { code: -32603, message: err.message || String(err) },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let messageQueue = Promise.resolve();

rl.on('line', (line) => {
  messageQueue = messageQueue.then(async () => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch (err) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }
    try {
      await handlePayload(payload);
    } catch (err) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message || String(err) } });
    }
  });
});
