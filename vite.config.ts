import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: { watch: { ignored: ['**/src-tauri/**', '**/.local/**'] } },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: { manualChunks: { terminal: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11'] } },
    },
  },
})
