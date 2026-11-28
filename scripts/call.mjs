// Test client: starts the bridge MCP server over stdio and calls tools in order.
//   node scripts/call.mjs                         -> list tools
//   node scripts/call.mjs web_read "{\"url\":\"https://example.org\"}" web_status "{}"
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(here, '..', 'src', 'server.js')], stderr: 'inherit' });
const client = new Client({ name: 'bridge-test', version: '0.0.1' });
await client.connect(transport);

const argv = process.argv.slice(2);
if (argv.length === 0) {
  const { tools } = await client.listTools();
  for (const t of tools) console.log(`${t.name}: ${t.description.slice(0, 100)}...`);
} else {
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const args = argv[i + 1] ? JSON.parse(argv[i + 1]) : {};
    const t0 = Date.now();
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
    const out = res.content.map((c) => c.text).join('\n');
    const limit = Number(process.env.CALL_PRINT_LIMIT || 3000);
    console.log(`\n===== ${name} ${res.isError ? '(ERROR) ' : ''}[${Date.now() - t0} ms] =====`);
    console.log(out.length > limit ? out.slice(0, limit) + `\n... [${out.length - limit} more chars]` : out);
  }
}
await client.close();
