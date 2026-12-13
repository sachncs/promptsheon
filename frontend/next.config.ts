import type { NextConfig } from 'next';
import path from 'node:path';

// PROMPTSHEON_PORT (default 8080) is the port the Fastify backend
// listens on. Letting the rewrite follow it means the test harness
// can run the backend on any free port (e.g. 8081) without
// changing the frontend.
const BACKEND_PORT = process.env['PROMPTSHEON_PORT'] ?? '8080';

// The /api rewrite is a proxy that gives up on a connection idle for 30 s by
// default. It must outlast the longest wait the browser allows any request
// (src/lib/api.ts): a request whose handler calls Claude waits up to 130 s
// (MODEL_CALL_TIMEOUT_MS), and a slower answer would otherwise be dropped by
// the proxy before the browser gives up on it. Architect runs and intent
// outcomes are server-side jobs the page polls, so no request waits on one.
// The timeout counts idle time, not total time: an execution event stream
// (executionApi.stream, which no page opens today) sends no heartbeat, so it
// is dropped only if a run goes this long between two events.
const PROXY_TIMEOUT_MS = 135_000;

// The app loads nothing from another origin: the API and event streams go
// through the rewrites below, and next/font serves fonts itself. Scripts need
// 'unsafe-inline' for the App Router's inline bootstrap (no nonce is issued),
// and the development server also needs 'unsafe-eval'. upgrade-insecure-requests
// is left to the TLS terminator, because it breaks a plain-HTTP local install.
const isDevelopment = process.env['NODE_ENV'] === 'development';
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDevelopment ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = [
  { key: 'Content-Security-Policy', value: CONTENT_SECURITY_POLICY },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: { proxyTimeout: PROXY_TIMEOUT_MS },
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  transpilePackages: ['@xyflow/react'],
  turbopack: {
    root: path.join(__dirname, '..'),
  },
  async headers() {
    return [{ source: '/:path*', headers: SECURITY_HEADERS }];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `http://localhost:${BACKEND_PORT}/api/:path*`,
      },
      {
        source: '/events/:path*',
        destination: `http://localhost:${BACKEND_PORT}/events/:path*`,
      },
    ];
  },
};

export default nextConfig;
