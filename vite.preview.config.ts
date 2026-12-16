import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { previewCameraCheck, previewData, previewFrame } from './dev/port-preview'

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
      server.middlewares.use(async (req, res, next) => {
        const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (!/^\/(api|auth)\//.test(pathname)) return next()
        res.setHeader('Cache-Control', 'no-store')
        const path = pathname.replace(/\/$/, '')
        if (path === '/api/stream' || path === '/api/stream/snapshot') {
          res.setHeader('Content-Type', 'image/svg+xml')
          return res.end(previewFrame(searchParams))
        }
        res.setHeader('Content-Type', 'application/json')
        let data
        if (req.method === 'POST' && path === '/api/cameras/check') {
          try {
            let body = ''
            for await (const chunk of req) {
              body += chunk
              if (body.length > 4096) throw new Error('Invalid camera check')
            }
            data = previewCameraCheck(JSON.parse(body).name)
          } catch {
            res.statusCode = 400
            return res.end(JSON.stringify({ detail: 'Invalid camera check' }))
          }
        } else if (req.method === 'GET' || path === '/api/orgs/sync-context') {
          data = previewData(path, searchParams)
        }
        if (data === undefined) res.statusCode = 404
        res.end(JSON.stringify(data ?? { detail: 'Unavailable in local preview' }))
      })
    },
  }],
})