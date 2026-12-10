import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const workspace = fileURLToPath(new URL('.', import.meta.url));
const backend = `http://127.0.0.1:${process.env.ORBIT_PORT || process.env.PORT || 3001}`;

function connectionPolicy({ VITE_API_URL, VITE_WS_URL, VITE_ENGINE_PENDING }) {
  if (VITE_ENGINE_PENDING === '1' && !VITE_API_URL && !VITE_WS_URL) return "connect-src 'none'";
  if (!VITE_API_URL || !VITE_WS_URL) {
    throw new Error('Vercel requires both engine endpoints, or VITE_ENGINE_PENDING=1 with both endpoints absent.');
  }
  try {
    const api = new URL(VITE_API_URL);
    const socket = new URL(VITE_WS_URL);
    if (api.protocol === 'https:' && !api.hostname.includes('*') && api.origin === VITE_API_URL &&
        socket.href === `wss://${api.host}/ws` && socket.href === VITE_WS_URL) {
      return `connect-src 'self' ${api.origin} ${socket.origin}`;
    }
  } catch {
    // Malformed URLs and mismatched endpoint pairs share the same configuration error.
  }
  throw new Error('Use an HTTPS VITE_API_URL origin and its exact WSS /ws URL for VITE_WS_URL.');
}

function deploymentPolicy(mode) {
  const connect = connectionPolicy(loadEnv(mode, workspace, 'VITE_'));
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    connect,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return {
    name: 'orbit-deployment-policy',
    transformIndexHtml: {
      order: 'pre',
      handler: () => [{
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
        injectTo: 'head-prepend',
      }],
    },
  };
}

export default defineConfig(({ mode }) => {
  const plugins = [react()];
  if (mode === 'vercel') plugins.push(deploymentPolicy(mode));
  return {
    root: 'web',
    envDir: workspace,
    plugins,
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/ws': { target: backend, ws: true },
        '/api': { target: backend },
      },
    },
    build: { outDir: '../dist', emptyOutDir: true },
  };
});
