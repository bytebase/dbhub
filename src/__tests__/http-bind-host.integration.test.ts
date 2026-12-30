import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnHttpServer, type SpawnedHttpServer } from './spawn-http-server.js';

describe.each<[string, string, string[]]>([
  ['127.0.0.1', '127.0.0.1', []],
  ['0.0.0.0', 'localhost', ['--host=0.0.0.0']],
])('HTTP bound to %s', (bindHost, urlHost, args) => {
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    // Reach both binds over loopback. The flag takes precedence over DBHUB_HOST.
    server = await spawnHttpServer({ bindHost: '127.0.0.1', args });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  it('responds on loopback', async () => {
    const res = await fetch(`${server.baseUrl}/healthz`);
    expect(res.status).toBe(200);
  });

  it('logs the bound address and advertises reachable URLs with the assigned port', () => {
    const logs = server.logs.join('');
    expect(logs).toContain(`HTTP server listening on ${bindHost}:${server.port}`);
    expect(logs).toContain(`Workbench at http://${urlHost}:${server.port}/`);
    expect(logs).toContain(`MCP server endpoint at http://${urlHost}:${server.port}/mcp`);
    expect(logs).not.toContain('[DEMO]');
  });
});
