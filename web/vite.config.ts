import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('lucide-react')) return 'vendor-icons';
          if (
            id.includes('react-markdown') ||
            id.includes('remark-') ||
            id.includes('rehype-') ||
            id.includes('unified') ||
            id.includes('micromark') ||
            id.includes('mdast') ||
            id.includes('hast') ||
            id.includes('unist') ||
            id.includes('vfile')
          ) {
            return 'vendor-markdown';
          }
          if (id.includes('react-dom') || /node_modules[\\/]react[\\/]/.test(id)) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: Number(process.env.WEB_PORT || 5178),
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${Number(process.env.PORT || 4318)}`,
        changeOrigin: true,
      },
    },
  },
});
