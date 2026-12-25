#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createLookdevMcpServer } from '../lib/runtime/mcp-server.mjs';

async function main() {
  const server = createLookdevMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(`[sculta-lookdev-mcp] Fatal startup error: ${err?.stack || err}`);
  process.exit(1);
});
