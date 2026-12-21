import { defineConfig } from 'vite';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

export default defineConfig(({ mode }) => {
  const isWebRelease = mode === 'web-release';
  return {
    base: isWebRelease ? '/' : './',
    cacheDir: '.vite',
    optimizeDeps: { entries: ['index.html'] },
    plugins: [nimiAppVitePlugin()],
    build: {
      outDir: isWebRelease ? 'dist/web' : 'dist/renderer',
      emptyOutDir: true,
    },
    server: {
      watch: {
        ignored: ['**/.nimi/local/**', '**/dist/**', '**/dist-electron/**', '**/dist-electron-package/**', '**/dist-web/**', '**/dist-mobile/**'],
      },
    },
  };
});
