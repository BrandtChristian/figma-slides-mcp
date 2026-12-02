#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFileSync } from 'fs';
import { Bridge } from './bridge.js';
import { registerTools } from './tools.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const PORT = parseInt(process.env.FIGMA_WS_PORT || '3055', 10);

const server = new McpServer({
  name: pkg.name,
  version: pkg.version
});

// The bridge binds its WebSocket in main(), before any tool call; see the comment there.
const bridge = new Bridge({ port: PORT });

registerTools(server, bridge);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[figma-slide-mcp] MCP server running on stdio');
  // Bind up front. Deferring this until the first tool call meant the plugin
  // panel had nothing to reach if the user opened it before the agent acted,
  // which reads as the plugin failing rather than as the server being idle.
  const listening = bridge.listen();
  if (listening.error) {
    console.error(`[figma-slide-mcp] ${listening.error}`);
  } else {
    console.error(`[figma-slide-mcp] WebSocket listening on ws://localhost:${PORT}`);
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
