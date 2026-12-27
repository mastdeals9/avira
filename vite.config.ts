import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const adapterKey = env.WHATSAPP_ADAPTER_KEY || '';
  const adapterTarget = env.WHATSAPP_ADAPTER_URL || 'http://127.0.0.1:3100';

  return {
    // Build stamp for the Settings → About page — generated from the current
    // build, never hand-edited. YYYY.MM.DD of the moment the bundle was built.
    define: {
      __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10).replace(/-/g, '.')),
    },
    plugins: [react()],
    publicDir: 'public',
    resolve: {
      alias: {
        'react-quill': path.resolve(__dirname, './node_modules/react-quill'),
      },
    },
    optimizeDeps: {
      exclude: ['lucide-react'],
    },
    build: {
      // Lower peak memory usage in constrained CI / Bolt build sandboxes
      // without changing any runtime application behavior.
      sourcemap: false,
      reportCompressedSize: false,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return;
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/react-router') || id.includes('/scheduler/')) {
              return 'vendor-react';
            }
            if (id.includes('/@supabase/')) {
              return 'vendor-supabase';
            }
            if (id.includes('/lucide-react/')) {
              return 'vendor-icons';
            }
            if (id.includes('/exceljs/') || id.includes('/xlsx/')) {
              return 'vendor-excel';
            }
            if (id.includes('/jspdf/') || id.includes('/pdf-lib/') || id.includes('/pdfjs-dist/') || id.includes('/html2canvas/')) {
              return 'vendor-pdf';
            }
            if (id.includes('/recharts/') || id.includes('/d3-')) {
              return 'vendor-charts';
            }
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 5173,
      strictPort: false,
      allowedHosts: true,
      proxy: {
        '/api/whatsapp': {
          target: adapterTarget,
          changeOrigin: true,
          rewrite: (pathStr) => pathStr.replace(/^\/api\/whatsapp/, ''),
          configure: (proxy, _options) => {
            proxy.on('proxyReq', (proxyReq, _req, _res) => {
              if (adapterKey) {
                proxyReq.setHeader('x-api-key', adapterKey);
                proxyReq.setHeader('Authorization', `Bearer ${adapterKey}`);
              }
            });
          },
        },
      },
    },
  };
});
