import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// 构建只处理公开前端；真实账号服务由独立进程入口启动。
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  envDir: fileURLToPath(new URL('../../build-env', import.meta.url)),
  server: { host: '127.0.0.1', port: 18087, strictPort: true },
  build: { sourcemap: false, chunkSizeWarningLimit: 750 },
})
