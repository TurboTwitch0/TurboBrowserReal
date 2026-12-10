import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const workspace = fileURLToPath(new URL('.', import.meta.url));
const backend = `http://127.0.0.1:${process.env.ORBIT_PORT || process.env.PORT || 3001}`;

function deploymentPolicy(mode) {
  const { VITE_API_URL, VITE_WS_URL } = loadEnv(mode, workspace, 'VITE_');
  const api = new URL(VITE_API_URL);
  const socket = new URL(VITE_WS_URL);
  if (api.protocol !== 'https:' || api.hostname.includes('*') || api.origin !== VITE_API_URL ||
      socket.href !== `wss://${api.host}/ws` || socket.href !== VITE_WS_URL) {
    throw new Error('Use an HTTPS VITE_API_URL origin and its exact WSS /ws URL for VITE_WS_URL.');
  }
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    `connect-src 'self' ${api.origin} ${socket.origin}`,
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
  if (mode === 'vercel') {
    try {
      plugins.push(deploymentPolicy(mode));
    } catch {
      throw new Error('Vercel requires VITE_API_URL (the HTTPS backend origin) and VITE_WS_URL (wss://the-same-backend/ws).');
    }
  }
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
