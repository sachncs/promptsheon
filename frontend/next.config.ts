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
