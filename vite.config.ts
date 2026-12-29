import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // EdgeOne Makers previews can be served under an asset prefix; undefined means "/".
  base: process.env.EDGEONE_PREVIEW_ASSET_PREFIX,
  plugins: [react()],
  server: {
    port: 5180,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
  preview: {
    port: 5181,
  },
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 900,
  },
})
