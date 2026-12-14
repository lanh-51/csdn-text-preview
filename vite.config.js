import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCsdnMiddleware } from './server/csdnApi.js'

const noStoreHeaders = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
}

const csdnApiPlugin = {
  name: 'csdn-text-api',
  configureServer(server) {
    server.middlewares.use(createCsdnMiddleware())
  },
  configurePreviewServer(server) {
    server.middlewares.use(createCsdnMiddleware())
  },
}

export default defineConfig({
  plugins: [vue(), csdnApiPlugin],
  server: {
    host: '127.0.0.1',
    port: 5173,
    headers: noStoreHeaders,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    headers: noStoreHeaders,
  },
})
