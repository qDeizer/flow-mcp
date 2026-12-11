// Small MCP client for end-to-end checks: node test/client.mjs <tool> '<json args>' [<tool> '<json>' ...]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'src/server.js')], stderr: 'inherit' });
const client = new Client({ name: 'flow-mcp-test', version: '0.0.1' });
await client.connect(transport);

// Give the extension a moment to (re)connect to a freshly started hub.
const waitMs = Number(process.env.WAIT_MS || 6000);
await new Promise((r) => setTimeout(r, waitMs));

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const name = args[i];
  const input = args[i + 1] ? JSON.parse(args[i + 1]) : {};
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: input }, undefined, { timeout: 1_500_000 });
  console.log(`\n=== ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)${res.isError ? ' ERROR' : ''}`);
  for (const c of res.content) console.log(c.text);
}
await client.close();
