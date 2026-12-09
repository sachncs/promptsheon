import { lookup as lookupCallback, type LookupAddress, type LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';

/** Maximum redirect hops {@link fetchOutbound} follows before failing. */
export const MAX_OUTBOUND_REDIRECTS = 5;

/** Headers that authenticate the caller and must never follow a redirect to another origin. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'] as const;

/** Restrictions applied to every server-initiated outbound request. */
export interface OutboundUrlPolicy {
  allowedHosts?: readonly string[];
  allowPrivateNetworks?: boolean;
}

/** Result of validating an outbound URL: the parsed URL or a rejection reason. */
export type OutboundUrlValidation =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

/** Resolves a hostname to every address it maps to (injectable for tests). */
export type HostResolver = (hostname: string) => Promise<readonly string[]>;

/** Raised when an outbound request is rejected by policy or fails a redirect hop. */
export class OutboundRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundRequestError';
  }
}

const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];
const NAMED_PRIVATE_HOSTS: ReadonlySet<string> = new Set(['localhost', 'metadata.google.internal']);

/**
 * Validate a user-supplied URL before the server makes an outbound request.
 * Checks scheme, credentials, allowlist and literal-IP / well-known private
 * hostnames. It cannot see what a DNS name resolves to; use
 * {@link validateResolvedOutboundUrl} (or {@link fetchOutbound}) for that.
 */
export function validateOutboundUrl(raw: string, policy: OutboundUrlPolicy = {}): OutboundUrlValidation {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'only HTTP(S) URLs are supported' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URL credentials are not allowed' };
  }

  const hostname = normalizeHostname(url.hostname);
  const allowedHosts = policy.allowedHosts?.map((host) => normalizeHostname(host)).filter(Boolean) ?? [];
  if (allowedHosts.length > 0 && !allowedHosts.includes(hostname)) {
    return { ok: false, reason: 'host is not in the outbound allowlist' };
  }
  if (policy.allowPrivateNetworks !== true && isPrivateHostname(hostname)) {
    return { ok: false, reason: 'private and local network targets are not allowed' };
  }
  return { ok: true, url };
}

/**
 * {@link validateOutboundUrl} plus DNS resolution: every address the host
 * resolves to must be public. Fails closed when resolution fails or returns
 * nothing.
 */
export async function validateResolvedOutboundUrl(
  raw: string,
  policy: OutboundUrlPolicy = {},
  resolve: HostResolver = resolveAllAddresses,
): Promise<OutboundUrlValidation> {
  const literal = validateOutboundUrl(raw, policy);
  if (!literal.ok || policy.allowPrivateNetworks === true) return literal;

  const hostname = normalizeHostname(literal.url.hostname);
  if (isIP(hostname) !== 0) return literal;

  let addresses: readonly string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    return { ok: false, reason: 'host could not be resolved' };
  }
  if (addresses.length === 0) return { ok: false, reason: 'host could not be resolved' };
  if (addresses.some((address) => isPrivateAddress(address))) {
    return { ok: false, reason: 'host resolves to a private or local network address' };
  }
  return literal;
}

/**
 * fetch() that never lets an HTTP redirect bypass the outbound policy.
 * Automatic redirects are disabled; each hop is re-validated (including DNS
 * resolution) before it is followed, up to {@link MAX_OUTBOUND_REDIRECTS}.
 * Connections go through {@link pinnedDispatcher}, so a host whose DNS
 * changes after validation still cannot reach a private address.
 */
export async function fetchOutbound(
  raw: string,
  init: RequestInit,
  policy: OutboundUrlPolicy = {},
  deps: { resolve?: HostResolver; fetchImpl?: typeof fetch; dispatcher?: Dispatcher } = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const dispatcher = deps.dispatcher ?? dispatcherFor(policy);
  let target = raw;
  let method = init.method;
  let body = init.body;
  let headers = init.headers;
  for (let hop = 0; hop <= MAX_OUTBOUND_REDIRECTS; hop += 1) {
    const checked = await validateResolvedOutboundUrl(target, policy, deps.resolve);
    if (!checked.ok) throw new OutboundRequestError(`outbound request blocked: ${checked.reason}`);
    const response = await fetchImpl(checked.url, withDispatcher({ ...init, method, body, headers, redirect: 'manual' }, dispatcher));
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    await response.body?.cancel();
    const next = new URL(location, checked.url);
    // Credentials are scoped to the origin the caller addressed, not to wherever it redirects.
    if (next.origin !== checked.url.origin) headers = withoutCredentialHeaders(headers);
    target = next.toString();
    // 303 (and 301/302 on POST) downgrade to GET without a body; 307/308 preserve both.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method?.toUpperCase() === 'POST')) {
      method = 'GET';
      body = undefined;
    }
  }
  throw new OutboundRequestError(`outbound request blocked: more than ${MAX_OUTBOUND_REDIRECTS} redirects`);
}

const dispatchers = new WeakMap<OutboundUrlPolicy, Dispatcher>();

/** One pinned dispatcher per policy object, so connections are pooled rather than opened per request. */
function dispatcherFor(policy: OutboundUrlPolicy): Dispatcher {
  let dispatcher = dispatchers.get(policy);
  if (!dispatcher) {
    dispatcher = pinnedDispatcher(policy);
    dispatchers.set(policy, dispatcher);
  }
  return dispatcher;
}

/**
 * Adds an undici dispatcher to fetch options. Node's fetch accepts the
 * `dispatcher` option, but the DOM `RequestInit` type does not declare it.
 */
export function withDispatcher(init: RequestInit, dispatcher: Dispatcher | undefined): RequestInit {
  if (!dispatcher) return init;
  const pinned: RequestInit & { dispatcher: Dispatcher } = { ...init, dispatcher };
  return pinned;
}

function withoutCredentialHeaders(headers: RequestInit['headers']): Headers {
  const stripped = new Headers(headers);
  for (const name of CREDENTIAL_HEADERS) stripped.delete(name);
  return stripped;
}

/**
 * True when the address (IPv4 or IPv6, including IPv4-mapped, NAT64, 6to4 and
 * IPv4-compatible forms) lies in a loopback, private, link-local, shared,
 * documentation, benchmarking, multicast, reserved or otherwise
 * non-globally-routable range. Unparseable input is treated as private.
 */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const version = isIP(bare);
  if (version === 4) return isPrivateIpv4(bare.split('.').map(Number));
  if (version === 6) return isPrivateIpv6(bare);
  return true;
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isPrivateHostname(hostname: string): boolean {
  if (NAMED_PRIVATE_HOSTS.has(hostname) || PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return true;
  }
  return isIP(hostname) !== 0 && isPrivateAddress(hostname);
}

async function resolveAllAddresses(hostname: string): Promise<readonly string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/** Resolves a hostname for a socket connection (injectable for tests); the shape of `dns.lookup` with `all`. */
export type ConnectLookup = (hostname: string, options: LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * An HTTP dispatcher that re-checks, at connect time, every address a host
 * name resolves to, and refuses the connection when any is private (unless
 * the policy allows private networks). Checking the URL first and connecting
 * later leaves a window in which DNS can change (rebinding); validating the
 * very lookup the socket uses closes it. IP-literal hosts are not looked up
 * and must be checked with {@link validateOutboundUrl}.
 */
export function pinnedDispatcher(policy: OutboundUrlPolicy, resolve: ConnectLookup = lookupCallback): Dispatcher {
  return new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        resolve(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, []);
          if (addresses.length === 0) return callback(new OutboundRequestError(`outbound request blocked: ${hostname} did not resolve`), []);
          if (policy.allowPrivateNetworks !== true && addresses.some((entry) => isPrivateAddress(entry.address))) {
            return callback(new OutboundRequestError(`outbound request blocked: ${hostname} resolves to a private or local network address`), []);
          }
          return callback(null, addresses);
        });
      },
    },
  });
}

function isPrivateIpv4(octets: readonly number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;
}

function isPrivateIpv6(address: string): boolean {
  const groups = parseIpv6(address);
  if (!groups) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const embedded = (hi: number, lo: number): number[] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];

  const leadingZeros = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (leadingZeros && g5 === 0) return true; // ::, ::1 and deprecated IPv4-compatible ::a.b.c.d
  if (leadingZeros && g5 === 0xffff) return isPrivateIpv4(embedded(g6, g7)); // ::ffff:a.b.c.d
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4(embedded(g6, g7)); // 64:ff9b::/96 NAT64
  }
  if (g0 === 0x2002) return isPrivateIpv4(embedded(g1, g2)); // 6to4
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return true; // documentation
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local
  return (g0 & 0xff00) === 0xff00; // multicast
}

/** Expands any valid textual IPv6 address into its eight 16-bit groups. */
function parseIpv6(address: string): number[] | null {
  let text = address.split('%')[0] ?? '';
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1]) {
    const octets = dotted[1].split('.').map(Number);
    if (octets.some((octet) => !Number.isInteger(octet) || octet > 255)) return null;
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = octets;
    text = `${text.slice(0, -dotted[1].length)}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] => (part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16)));
  const head = toGroups(halves[0] ?? '');
  const tail = toGroups(halves[1] ?? '');
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}
