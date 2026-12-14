import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { tmdbApiPlugin } from './vite-tmdb-api';
import { historyApiPlugin } from './vite-history-api';

const cesiumBuild = 'node_modules/cesium/Build/Cesium';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  return {
    plugins: [
      react(),
      tmdbApiPlugin({ token: env.TMDB_READ_ACCESS_TOKEN }),
      historyApiPlugin(),
      viteStaticCopy({
        targets: [
          { src: `${cesiumBuild}/Workers`, dest: 'cesium', rename: { stripBase: 4 } },
          { src: `${cesiumBuild}/ThirdParty`, dest: 'cesium', rename: { stripBase: 4 } },
          { src: `${cesiumBuild}/Assets`, dest: 'cesium', rename: { stripBase: 4 } },
          { src: `${cesiumBuild}/Widgets`, dest: 'cesium', rename: { stripBase: 4 } },
        ],
      }),
    ],
    build: {
      chunkSizeWarningLimit: 3000,
    },
  };
});
