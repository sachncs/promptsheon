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

  it.each([
    ['not a url', 'invalid URL'],
    ['file:///etc/passwd', 'only HTTP(S) URLs are supported'],
    ['https://user:pass@example.com', 'URL credentials are not allowed'],
    ['https://user@example.com', 'URL credentials are not allowed'],
    ['https://:pass@example.com', 'URL credentials are not allowed'],
    ['http://localhost../', 'private and local network targets are not allowed'],
    ['http://LOCALHOST./', 'private and local network targets are not allowed'],
  ])('refuses %s: %s', (url, reason) => {
    expect(validateOutboundUrl(url)).toEqual({ ok: false, reason });
  });

  it('ignores empty allowlist entries rather than refusing every host', () => {
    expect(validateOutboundUrl('https://api.example.com/', { allowedHosts: [''] })).toMatchObject({ ok: true });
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

  // Each range is pinned at both edges and at its public neighbours, so an off-by-one in any bound fails.
  it.each([
    ['0.0.0.0', true], ['0.255.255.255', true], ['1.0.0.0', false],
    ['9.255.255.255', false], ['10.0.0.0', true], ['10.255.255.255', true], ['11.0.0.0', false],
    ['100.63.255.255', false], ['100.64.0.0', true], ['100.127.255.255', true], ['100.128.0.0', false], ['99.64.0.1', false], ['101.64.0.1', false],
    ['126.255.255.255', false], ['127.0.0.1', true], ['127.255.255.255', true], ['128.0.0.0', false],
    ['169.253.255.255', false], ['169.254.169.254', true], ['169.255.0.0', false], ['168.254.0.1', false],
    ['172.15.255.255', false], ['172.16.0.0', true], ['172.31.255.255', true], ['172.32.0.0', false], ['171.16.0.1', false], ['173.16.0.1', false],
    ['192.0.0.1', true], ['192.0.1.1', false], ['192.0.2.1', true], ['192.0.3.1', false], ['192.1.0.1', false], ['191.0.0.1', false], ['193.0.2.1', false],
    ['192.88.99.1', true], ['192.88.98.1', false], ['192.88.100.1', false], ['192.87.99.1', false], ['192.89.99.1', false],
    ['192.167.255.255', false], ['192.168.0.1', true], ['192.169.0.0', false], ['193.168.0.1', false],
    ['198.17.255.255', false], ['198.18.0.1', true], ['198.19.255.255', true], ['198.20.0.0', false], ['197.18.0.1', false],
    ['198.51.100.1', true], ['198.51.99.1', false], ['198.51.101.1', false], ['198.50.100.1', false], ['198.52.100.1', false], ['199.51.100.1', false],
    ['203.0.113.1', true], ['203.0.112.1', false], ['203.0.114.1', false], ['203.1.113.1', false], ['202.0.113.1', false],
    ['223.255.255.255', false], ['224.0.0.1', true], ['255.255.255.255', true],
    ['8.8.8.8', false], ['[127.0.0.1]', true],
  ])('classifies IPv4 %s as private=%s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });

  it.each([
    ['::', true], ['::1', true], ['::2', true], ['::1:0', true], ['::ffff:0:1', true],
    ['::ffff:127.0.0.1', true], ['::ffff:8.8.8.8', false], ['::ffff:7f00:1', true], ['::fffe:808:808', false], ['1::ffff:808:808', false],
    ['64:ff9b::a00:1', true], ['64:ff9b::808:808', false], ['64:ff9b:1::808:808', false], ['65:ff9b::a00:1', false], ['64:ff9a::a00:1', false],
    ['64:ff9b:0:1::a00:1', false], ['64:ff9b::1:0:a00:1', false], ['64:ff9b::1:a00:1', false],
    ['2002:a00:1::', true], ['2002:808:808::', false], ['2003:a00:1::', false],
    ['2001::1', true], ['2001:1::1', false], ['2001:db8::1', true], ['2001:db9::1', false],
    ['100::1', true], ['100:1::1', false], ['100:0:1::1', false], ['100:0:0:1::1', false], ['101::1', false],
    ['fc00::1', true], ['fdff::1', true], ['fe00::1', false], ['fb00::1', false],
    ['fe80::1', true], ['febf::1', true], ['fec0::1', true], ['feff::1', true], ['fe7f::1', false],
    ['ff00::1', true], ['ff02::1', true], ['2606:4700::1111', false],
    ['[::1]', true], ['fe80::1%en0', true], ['::ffff:1.2.3.4', false],
    ['1:2:3:4:5:6:7:8', false], ['2606:4700:0:0:0:0:0:1111', false],
  ])('classifies IPv6 %s as private=%s', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });
});

describe('validateResolvedOutboundUrl', () => {
  it('rejects a hostname that resolves to any private address (DNS rebinding)', async () => {
    const result = await validateResolvedOutboundUrl('https://rebind.example.com/', {}, async () => ['93.184.216.34', '10.0.0.5']);
    expect(result).toMatchObject({ ok: false });
  });

  it('rejects when resolution fails or returns nothing', async () => {
    const unresolved = { ok: false, reason: 'host could not be resolved' };
    expect(await validateResolvedOutboundUrl('https://x.example.com/', {}, async () => { throw new Error('ENOTFOUND'); })).toEqual(unresolved);
    expect(await validateResolvedOutboundUrl('https://x.example.com/', {}, async () => [])).toEqual(unresolved);
    expect(await validateResolvedOutboundUrl('https://x.example.com/', {}, async () => ['10.0.0.1']))
      .toEqual({ ok: false, reason: 'host resolves to a private or local network address' });
  });

  it('never looks up an IP literal', async () => {
    const resolve = vi.fn(async () => ['10.0.0.1']);
    expect(await validateResolvedOutboundUrl('https://8.8.8.8/', {}, resolve)).toMatchObject({ ok: true });
    expect(resolve).not.toHaveBeenCalled();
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

  it.each([
    [300, 'POST', 'POST', true], [301, 'POST', 'GET', false], [302, 'POST', 'GET', false], [303, 'PUT', 'GET', false],
    [301, 'PUT', 'PUT', true], [302, 'put', 'put', true], [307, 'POST', 'POST', true], [308, 'POST', 'POST', true],
  ])('a %i redirect of %s is retried as %s (body kept: %s)', async (status, method, nextMethod, keepsBody) => {
    const calls: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return calls.length === 1 ? new Response(null, { status, headers: { location: '/next' } }) : new Response('done');
    });
    await fetchOutbound('https://public.example.com/a', { method, body: '{}' }, {}, { resolve: publicResolver, fetchImpl });
    expect(calls[1]?.method).toBe(nextMethod);
    expect(calls[1]?.body).toBe(keepsBody ? '{}' : undefined);
  });

  it.each([200, 299, 400, 500])('returns a %i response as is', async (status) => {
    const fetchImpl = vi.fn(async () => new Response(null, { status, headers: { location: 'https://public.example.com/elsewhere' } }));
    const response = await fetchOutbound('https://public.example.com/', {}, {}, { resolve: publicResolver, fetchImpl });
    expect(response.status).toBe(status);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns a 3xx without a location instead of following it', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 304 }));
    const response = await fetchOutbound('https://public.example.com/', {}, {}, { resolve: publicResolver, fetchImpl });
    expect(response.status).toBe(304);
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

  it.each([
    ['a lookup error', ((_h, _o, callback) => callback(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), [])) as ConnectLookup, 'ENOTFOUND'],
    ['no addresses', ((_h, _o, callback) => callback(null, [])) as ConnectLookup, 'did not resolve'],
    ['one private address among public ones', ((_h, _o, callback) => callback(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }])) as ConnectLookup, 'private or local'],
  ])('fails the connection on %s', async (_case, lookupImpl, message) => {
    const failure = await fetch(`http://rebind.example:${port}/`, withDispatcher({}, pinnedDispatcher({}, lookupImpl))).catch((error: unknown) => error);
    expect(String((failure as { cause?: unknown }).cause)).toContain(message);
  });

  it('asks the resolver for every address', async () => {
    const lookupImpl = vi.fn<ConnectLookup>((_h, _o, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]));
    await fetch(`http://rebind.example:${port}/`, withDispatcher({}, pinnedDispatcher({ allowPrivateNetworks: true }, lookupImpl)));
    expect(lookupImpl.mock.calls[0]?.[1]).toMatchObject({ all: true });
  });

  it('connects through the same lookup when the policy allows private networks', async () => {
    const response = await fetch(`http://rebind.example:${port}/`, withDispatcher({}, pinnedDispatcher({ allowPrivateNetworks: true }, rebinding)));
    expect(await response.text()).toBe('internal secret');
  });
});
