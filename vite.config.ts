import path from 'node:path';
import { fileURLToPath } from 'node:url';

import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import { defineConfig, type PluginOption } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

function createReactCompilerPreset() {
  const preset = reactCompilerPreset();
  if (preset.rolldown?.filter) {
    preset.rolldown.filter.code = /\/>|<\/|from\s*['"][^'"]*react/;
  }
  return preset;
}

export default defineConfig(async () => {
  const plugins: PluginOption[] = [
    tailwindcss(),
    react(),
    await babel({
      cwd: rootDir,
      presets: [createReactCompilerPreset()],
    }),
  ];

  if (process.env.HERMES_STATIC_ONLY !== '1') {
    const { hermesRelayVitePlugin } = await import('./server/vite-plugin.ts');
    plugins.push(hermesRelayVitePlugin());
  }

  return {
    plugins,
    resolve: {
      alias: {
        '@': path.resolve(rootDir, './src'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
    },
    build: {
      outDir: 'dist',
      sourcemap: false,
      target: 'es2022',
    },
  };
});
