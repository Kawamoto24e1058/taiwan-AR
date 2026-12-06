import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  build: {
    target: 'es2020',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        // 会場の Mac 本体の画面に出す案内（テック部の LINE・Instagram）
        info: resolve(__dirname, 'info.html'),
      },
    },
  },
});
