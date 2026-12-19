import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

// Tauri's mobile dev mode serves the page from a custom origin and forwards `/api` to this dev
// server, which drops the request body (POSTs arrive empty: "400 Bad Request"). So mobile dev runs
// call the backend directly: the Android emulator reaches this computer as 10.0.2.2, the iOS
// simulator shares its network. An explicit VITE_CLOUD_URL still wins.
const MOBILE_BACKEND = { android: 'http://10.0.2.2:8080/api', ios: 'http://127.0.0.1:8080/api' }
process.env.VITE_CLOUD_URL ??= MOBILE_BACKEND[process.env.TAURI_ENV_PLATFORM ?? '']

export default defineConfig({
  root: './frontend/main',
  server: {
    proxy: {
      // The docker gateway (:8080) serves the API under /api, so the prefix is kept. API_PROXY_TARGET
      // points at a backend reached directly (`cargo run`), which has no /api prefix: strip it.
      '/api': {
        target: process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:8080',
        changeOrigin: true,
        ...(process.env.API_PROXY_TARGET ? { rewrite: path => path.replace(/^\/api/, '') } : {}),
      },
    },
  },
  resolve: {
    alias: {
      '/shared': fileURLToPath(new URL('./frontend/shared', import.meta.url)),
    },
  },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: fileURLToPath(new URL('./frontend/shared', import.meta.url)), dest: '.' },
        { src: fileURLToPath(new URL('./frontend/main/icons', import.meta.url)), dest: '.' },
        { src: fileURLToPath(new URL('./dist/session', import.meta.url)), dest: '.' },
        { src: fileURLToPath(new URL('./dist/session/assets', import.meta.url)), dest: '.' },
      ],
    }),
  ],
  build: {
    outDir: '../../dist/main',
    emptyOutDir: true,
  },
})