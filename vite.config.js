import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCsdnMiddleware } from './server/csdnApi.js'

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
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
})
