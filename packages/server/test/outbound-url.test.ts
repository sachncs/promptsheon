import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  fetchOutbound,
  isPrivateAddress,
  MAX_OUTBOUND_REDIRECTS,
  OutboundRequestError,
  pinnedDispatcher,
  validateOutboundUrl,
  validateResolvedOutboundUrl,
  withDispatcher,
  type ConnectLookup,
} from '../src/security/outbound-url.js';

describe('validateOutboundUrl', () => {
  it.each([
    'http://localhost:8080/health',
    'http://127.0.0.1:8080/health',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.5/internal',
    'http://service.internal/api',
  ])('rejects private target %s', (url) => {
    expect(validateOutboundUrl(url)).toMatchObject({ ok: false });
  });

  it('requires HTTP(S) and rejects credentials', () => {
    expect(validateOutboundUrl('file:///etc/passwd')).toMatchObject({ ok: false });
    expect(validateOutboundUrl('https://user:pass@example.com')).toMatchObject({ ok: false });
  });

  it('enforces an explicit host allowlist', () => {
    expect(validateOutboundUrl('https://api.example.com/run', { allowedHosts: ['api.example.com'] })).toMatchObject({ ok: true });
    expect(validateOutboundUrl('https://other.example.com/run', { allowedHosts: ['api.example.com'] })).toMatchObject({ ok: false });
  });
});

describe('validateOutboundUrl special-purpose ranges', () => {
  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[0:0:0:0:0:0:0:1]/',
    'http://[::]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:1::]/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://[ff02::1]/',
    'http://[2001:db8::1]/',
    'http://0.0.0.0/',
    'http://192.0.0.8/',
    'http://198.18.0.1/',
    'http://198.19.255.255/',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
    'http://100.64.0.1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://localhost./',
    'http://LOCALHOST/',
    'http://foo.localhost/',
  ])('rejects %s', (url) => {
    expect(validateOutboundUrl(url)).toMatchObject({ ok: false });
  });

  it.each(['http://8.8.8.8/', 'http://[2606:4700:4700::1111]/', 'https://example.com/', 'http://[::ffff:8.8.8.8]/'])(
    'accepts public target %s', (url) => {
      expect(validateOutboundUrl(url)).toMatchObject({ ok: true });
    },
  );

  it('allows private targets only when explicitly enabled', () => {
    expect(validateOutboundUrl('http://[::ffff:7f00:1]/', { allowPrivateNetworks: true })).toMatchObject({ ok: true });
  });
});

describe('isPrivateAddress', () => {
  it('treats unparseable input as private (fail closed)', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });
});

describe('validateResolvedOutboundUrl', () => {
  it('rejects a hostname that resolves to any private address (DNS rebinding)', async () => {
    const result = await validateResolvedOutboundUrl('https://rebind.example.com/', {}, async () => ['93.184.216.34', '10.0.0.5']);
    expect(result).toMatchObject({ ok: false });
  });

  it('rejects when resolution fails or returns nothing', async () => {
    expect(await validateResolvedOutboundUrl('https://x.example.com/', {}, async () => { throw new Error('ENOTFOUND'); })).toMatchObject({ ok: false });
    expect(await validateResolvedOutboundUrl('https://x.example.com/', {}, async () => [])).toMatchObject({ ok: false });
  });

  it('accepts a hostname whose addresses are all public', async () => {
    expect(await validateResolvedOutboundUrl('https://ok.example.com/', {}, async () => ['93.184.216.34'])).toMatchObject({ ok: true });
  });
});

describe('fetchOutbound', () => {
  const publicResolver = async (): Promise<string[]> => ['93.184.216.34'];

  it('never follows a redirect to the metadata endpoint', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, _init?: RequestInit) =>
      String(input).includes('public.example.com')
        ? new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
        : new Response('secret'));
    await expect(
      fetchOutbound('https://public.example.com/a', { method: 'POST', body: '{}' }, {}, { resolve: publicResolver, fetchImpl }),
    ).rejects.toBeInstanceOf(OutboundRequestError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('follows a safe redirect and downgrades POST on 303', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init?.method ? { method: init.method } : {}), body: init?.body });
      return calls.length === 1
        ? new Response(null, { status: 303, headers: { location: '/next' } })
        : new Response('done');
    });
    const response = await fetchOutbound('https://public.example.com/a', { method: 'POST', body: '{}' }, {}, { resolve: publicResolver, fetchImpl });
    expect(await response.text()).toBe('done');
    expect(calls[1]).toMatchObject({ url: 'https://public.example.com/next', method: 'GET' });
    expect(calls[1]?.body).toBeUndefined();
  });

  it('stops redirect loops', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://public.example.com/loop' } }));
    await expect(fetchOutbound('https://public.example.com/loop', {}, {}, { resolve: publicResolver, fetchImpl })).rejects.toThrow(/redirects/);
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_OUTBOUND_REDIRECTS + 1);
  });

  it('re-checks the allowlist on every hop', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.org/' } }));
    await expect(
      fetchOutbound('https://api.example.com/', {}, { allowedHosts: ['api.example.com'] }, { resolve: publicResolver, fetchImpl }),
    ).rejects.toThrow(/allowlist/);
  });
});

describe('fetchOutbound credential handling across redirects', () => {
  const publicResolver = async (): Promise<string[]> => ['93.184.216.34'];

  it('drops credential headers when a redirect leaves the origin but keeps them on the same origin', async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      if (seen.length === 1) return new Response(null, { status: 302, headers: { location: '/same' } });
      if (seen.length === 2) return new Response(null, { status: 302, headers: { location: 'https://other.example.net/x' } });
      return new Response('ok');
    });
    await fetchOutbound(
      'https://api.example.com/a',
      { headers: { Authorization: 'Bearer s3cret', Cookie: 'sid=1', 'X-Trace': 't' } },
      {},
      { resolve: publicResolver, fetchImpl },
    );
    expect(seen[1]?.headers.get('authorization')).toBe('Bearer s3cret');
    expect(seen[2]?.url).toBe('https://other.example.net/x');
    expect(seen[2]?.headers.get('authorization')).toBeNull();
    expect(seen[2]?.headers.get('cookie')).toBeNull();
    expect(seen[2]?.headers.get('x-trace')).toBe('t');
  });
});

describe('pinnedDispatcher', () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((_request, response) => response.end('internal secret'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Stands in for DNS that answers the validation lookup with a public address, then the connect with loopback.
  const rebinding: ConnectLookup = (_hostname, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]);
  const publicAtValidation = vi.fn(async () => ['93.184.216.34']);

  it('refuses a connection whose host resolves to a private address at connect time', async () => {
    const request = fetchOutbound(`http://rebind.example:${port}/`, { method: 'GET' }, {}, {
      resolve: publicAtValidation,
      dispatcher: pinnedDispatcher({}, rebinding),
    });
    await expect(request).rejects.toThrow();
    await request.catch((error: unknown) => {
      expect(String((error as { cause?: unknown }).cause)).toContain('resolves to a private or local network address');
    });
    expect(publicAtValidation).toHaveBeenCalled();
  });

  it('connects through the same lookup when the policy allows private networks', async () => {
    const response = await fetch(`http://rebind.example:${port}/`, withDispatcher({}, pinnedDispatcher({ allowPrivateNetworks: true }, rebinding)));
    expect(await response.text()).toBe('internal secret');
  });
});
