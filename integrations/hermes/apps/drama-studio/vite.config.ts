import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// 独立副本只构建前端，禁止加载原版账号服务和 WorkerPool 插件。
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  envDir: fileURLToPath(new URL('../../preview-env', import.meta.url)),
  server: { host: '127.0.0.1', port: 18080, strictPort: true },
  build: { sourcemap: false, chunkSizeWarningLimit: 750 },
})
