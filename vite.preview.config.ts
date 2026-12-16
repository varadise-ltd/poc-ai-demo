import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { previewData, previewFrame } from './dev/port-preview'

export default defineConfig({
  define: { 'import.meta.env.VITE_BACKEND_TARGET': JSON.stringify('cloud') },
  server: {
    host: '127.0.0.1',
    port: 5192,
    headers: { 'Content-Security-Policy': "connect-src 'self' ws://127.0.0.1:*; img-src 'self' data: blob:; media-src 'self' blob:" },
  },
  plugins: [vue(), {
    name: 'local-port-preview',
    apply: 'serve',
    transformIndexHtml() {
      return [{ tag: 'div', injectTo: 'body-prepend', attrs: {
        style: 'background:#fff1c9;color:#573e00;text-align:center;font:600 12px/24px sans-serif',
      }, children: 'Local preview · Simulated cameras and data' }]
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (!/^\/(api|auth)\//.test(pathname)) return next()
        res.setHeader('Cache-Control', 'no-store')
        const path = pathname.replace(/\/$/, '')
        if (path === '/api/stream' || path === '/api/stream/snapshot') {
          res.setHeader('Content-Type', 'image/svg+xml')
          return res.end(previewFrame(searchParams))
        }
        const data = req.method === 'GET' || path === '/api/orgs/sync-context'
          ? previewData(path, searchParams) : undefined
        res.setHeader('Content-Type', 'application/json')
        if (data === undefined) res.statusCode = 404
        res.end(JSON.stringify(data ?? { detail: 'Unavailable in local preview' }))
      })
    },
  }],
})