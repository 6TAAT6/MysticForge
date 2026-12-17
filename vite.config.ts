import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version.trim())) {
      return pkg.version.trim().replace(/^[vV]/, '');
    }
  } catch {
    // 回退默认版本
  }
  return '1.0.0';
}

function createBuildId(version: string, isBuild: boolean): string {
  if (!isBuild) return 'dev';
  const fromEnv = process.env.MYSTIC_BUILD_ID?.trim();
  if (fromEnv) return fromEnv;
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${version}-${stamp}-${suffix}`;
}

function emitVersionManifestPlugin(manifest: {
  appName: string;
  version: string;
  displayVersion: string;
  buildId: string;
  builtAt: string;
  minCompatibleVersion: string;
  releaseNotes: string;
}): Plugin {
  let resolvedOutDir = path.resolve(__dirname, 'dist');
  return {
    name: 'mysticforge-version-manifest',
    apply: 'build',
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    buildStart() {
      // 清空本次解析出的目标输出目录旧产物但保留 tap-canvas 子目录，防止单独执行 build:web 误删内置画布构建产物
      if (!fs.existsSync(resolvedOutDir)) return;
      for (const entry of fs.readdirSync(resolvedOutDir)) {
        if (entry === 'tap-canvas') continue;
        fs.rmSync(path.join(resolvedOutDir, entry), { recursive: true, force: true });
      }
    },
    writeBundle(options, bundle) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, 'dist');
      const hashedAssets = Object.keys(bundle)
        .filter((fileName) => fileName.startsWith('assets/') && !fileName.endsWith('.map'))
        .map((fileName) => path.basename(fileName))
        .sort();
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'version.json'),
        JSON.stringify({ ...manifest, hashedAssets }, null, 2) + '\n',
        'utf8',
      );
    },
  };
}

export default defineConfig(({ command }) => {
  const isBuild = command === 'build';
  const appVersion = readPackageVersion();
  const buildId = createBuildId(appVersion, isBuild);
  const builtAt = new Date().toISOString();
  const minCompatibleVersion = (
    process.env.MYSTIC_MIN_COMPATIBLE_VERSION?.trim() || '1.0.0'
  ).replace(/^[vV]/, '');
  const releaseNotes = (process.env.MYSTIC_RELEASE_NOTES?.trim() || '').slice(0, 240);

  return {
    plugins: [
      emitVersionManifestPlugin({
        appName: '玄机万构',
        version: appVersion,
        displayVersion: `V${appVersion}`,
        buildId,
        builtAt,
        minCompatibleVersion,
        releaseNotes,
      }),
    ],
    define: {
      __MYSTIC_APP_VERSION__: JSON.stringify(appVersion),
      __MYSTIC_BUILD_ID__: JSON.stringify(buildId),
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${process.env.MYSTIC_API_PORT || '18176'}`,
          changeOrigin: false,
        },
        '/canvas-app': {
          target: `http://127.0.0.1:${process.env.MYSTIC_API_PORT || '18176'}`,
          changeOrigin: false,
          ws: true,
        },
        '/tap-canvas': {
          target: `http://127.0.0.1:${process.env.MYSTIC_API_PORT || '18176'}`,
          changeOrigin: false,
        },
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      sourcemap: false,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) {
              return 'vendor-react';
            }
            return undefined;
          },
        },
      },
    },
  };
});
