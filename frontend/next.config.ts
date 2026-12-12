import type { NextConfig } from 'next';
import path from 'node:path';

// PROMPTSHEON_PORT (default 8080) is the port the Fastify backend
// listens on. Letting the rewrite follow it means the test harness
// can run the backend on any free port (e.g. 8081) without
// changing the frontend.
const BACKEND_PORT = process.env['PROMPTSHEON_PORT'] ?? '8080';

// The /api rewrite is a proxy that gives up after 30 s by default. It must
// outlast the longest wait the browser allows any request (src/lib/api.ts):
// an outcome, up to three runs of an agent and their verification, waits up
// to 10 min (OUTCOME_TIMEOUT_MS). Otherwise the proxy drops the request and
// the server, seeing its caller gone, cancels the outcome. Architect runs are
// server-side jobs the page polls, so no request waits on one. Each request is
// still bounded by its own, shorter browser timeout.
const PROXY_TIMEOUT_MS = 605_000;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: { proxyTimeout: PROXY_TIMEOUT_MS },
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  transpilePackages: ['@xyflow/react'],
  turbopack: {
    root: path.join(__dirname, '..'),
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
