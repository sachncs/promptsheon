import type { NextConfig } from 'next';
import path from 'node:path';

// PROMPTSHEON_PORT (default 8080) is the port the Fastify backend
// listens on. Letting the rewrite follow it means the test harness
// can run the backend on any free port (e.g. 8081) without
// changing the frontend.
const BACKEND_PORT = process.env['PROMPTSHEON_PORT'] ?? '8080';

// The /api rewrite is a proxy that gives up after 30 s by default. Requests
// that call Claude wait up to 130 s in the browser (MODEL_CALL_TIMEOUT_MS in
// src/lib/api.ts), so the proxy must outlast them or they fail at 30 s.
const PROXY_TIMEOUT_MS = 135_000;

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
