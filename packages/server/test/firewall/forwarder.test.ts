import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { forwardToUpstream } from '../../src/firewall/forwarder.js';

/** Starts a local HTTP server and returns its base URL. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('forwardToUpstream', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  it('refuses a redirect instead of replaying the credential and prompt to its target', async () => {
    const received: string[] = [];
    const target = createServer((request, response) => {
      received.push(String(request.headers['x-api-key']));
      response.end('{}');
    });
    servers.push(target);
    const targetUrl = await listen(target);
    const upstream = createServer((_request, response) => {
      response.writeHead(307, { location: `${targetUrl}/v1/messages` }).end();
    });
    servers.push(upstream);
    const upstreamUrl = await listen(upstream);

    const result = await forwardToUpstream({
      url: `${upstreamUrl}/v1/messages`,
      method: 'POST',
      headers: { 'x-api-key': 'sk-upstream-secret', 'content-type': 'application/json' },
      body: '{"prompt":"private"}',
    });

    expect(result.status).toBe(502);
    expect(received).toEqual([]);
  });
});
