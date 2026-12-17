import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { tablerDirectImports } from './vite/tablerDirectImports';

function emitCanvasReleaseMetadataPlugin(): Plugin {
  return {
    name: 'mysticforge-tapcanvas-release-meta',
    apply: 'build',
    writeBundle(options, bundle) {
      const outDir = options.dir ? resolve(options.dir) : resolve(__dirname, '../dist/tap-canvas');
      mkdirSync(outDir, { recursive: true });
      const hashedAssets = Object.keys(bundle)
        .filter((fileName) => fileName.startsWith('assets/') && !fileName.endsWith('.map'))
        .map((fileName) => basename(fileName))
        .sort();
      writeFileSync(
        resolve(outDir, 'assets-manifest.json'),
        JSON.stringify({ hashedAssets }, null, 2) + '\n',
        'utf8',
      );
      const licenseSrc = resolve(__dirname, 'LICENSE');
      if (existsSync(licenseSrc)) {
        copyFileSync(licenseSrc, resolve(outDir, 'LICENSE'));
      }
    },
  };
}

function createManualChunks(id: string): string | undefined {
  if (
    id.includes('/node_modules/react/')
    || id.includes('/node_modules/react-dom/')
    || id.includes('/node_modules/zustand/')
    || id.includes('/node_modules/use-sync-external-store/')
  ) {
    return 'vendor-react';
  }
  if (
    id.includes('/node_modules/@xyflow/')
    || id.includes('/node_modules/@reactflow/')
  ) {
    return 'vendor-xyflow';
  }
  if (id.includes('/node_modules/framer-motion/')) {
    return 'vendor-framer';
  }
  if (id.includes('/node_modules/@mantine/')) {
    return 'vendor-mantine';
  }
  if (
    id.includes('/src/canvas/nodes/taskNode/ImageViewPreview3D')
    || id.includes('/src/canvas/nodes/taskNode/imageView3dMath')
    || id.includes('/node_modules/three/')
  ) {
    return 'image-view-editor-3d';
  }
  return undefined;
}

export default defineConfig({
  base: '/tap-canvas/',
  define: {
    'import.meta.env.VITE_API_BASE': JSON.stringify('/api/tapcanvas'),
  },
  plugins: [
    react({
      babel: {
        plugins: [tablerDirectImports],
      },
    }),
    emitCanvasReleaseMetadataPlugin(),
  ],
  resolve: {
    extensions: ['.ts', '.tsx', '.mjs', '.js', '.mts', '.jsx', '.json'],
    alias: {
      zod: resolve(__dirname, 'node_modules/zod'),
      '@tapcanvas-schemas': resolve(__dirname, 'schemas'),
      '@tapcanvas/agent-observability': resolve(__dirname, 'schemas/agent-observability/index.d.ts'),
      '@tapcanvas/canvas-plan-protocol': resolve(__dirname, 'schemas/canvas-plan-protocol/index.ts'),
      '@tapcanvas/codex-task-protocol': resolve(__dirname, 'schemas/codex-task-protocol/index.ts'),
      '@tapcanvas/chapter-canvas-intents': resolve(__dirname, 'schemas/chapter-canvas-intents/index.ts'),
      '@tapcanvas/canvas-edge-semantics': resolve(__dirname, 'schemas/canvas-edge-semantics/index.ts'),
      '@tapcanvas/character-bible-protocol': resolve(__dirname, 'schemas/character-bible-protocol/index.ts'),
      '@tapcanvas/flow-anchor-bindings': resolve(__dirname, 'contracts/flow.anchor-bindings.ts'),
      '@tapcanvas/script-structure-protocol': resolve(__dirname, 'schemas/script-structure-protocol/index.ts'),
      '@tapcanvas/shot-table-protocol': resolve(__dirname, 'schemas/shot-table-protocol/index.ts'),
      '@tapcanvas/video-orchestrator-protocol': resolve(__dirname, 'schemas/video-orchestrator-protocol/index.ts'),
      '@tapcanvas/workflow-kernel-protocol': resolve(__dirname, 'schemas/workflow-kernel-protocol/index.ts'),
      '@tapcanvas/project-directory-protocol': resolve(__dirname, 'contracts/project-directory.contract.ts'),
      '@tapcanvas/storyboard-director-protocol': resolve(__dirname, 'schemas/storyboard-director-protocol/index.ts'),
      '@tapcanvas/storyboard-selection-protocol': resolve(__dirname, 'schemas/storyboard-selection-protocol/index.ts'),
      '@tapcanvas/storyboard-adventure-protocol': resolve(__dirname, 'schemas/storyboard-adventure-protocol/index.ts'),
      '@tapcanvas/image-prompt-spec': resolve(__dirname, 'schemas/image-prompt-spec/index.js'),
      '@tapcanvas/image-view-controls': resolve(__dirname, 'schemas/image-view-controls/index.mjs'),
      '@tapcanvas/image-operation-protocol': resolve(__dirname, 'schemas/image-operation-protocol/index.ts'),
    },
  },
  optimizeDeps: {
    include: ['@tapcanvas/image-prompt-spec', '@tapcanvas/image-view-controls'],
    exclude: ['@tabler/icons-react', '@tapcanvas/image-operation-protocol'],
  },
  server: {
    port: 5175,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18176',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: resolve(__dirname, '../dist/tap-canvas'),
    emptyOutDir: true,
    commonjsOptions: {
      include: [/node_modules/, /schemas\/image-prompt-spec/],
      transformMixedEsModules: true,
    },
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        manualChunks: createManualChunks,
      },
    },
  },
});
