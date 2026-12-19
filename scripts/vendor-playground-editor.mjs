// Builds the playground's code editor (CodeMirror 6) into site/playground/editor.js and
// site/playground/chunks/, which are committed. CodeMirror is installed into a temporary folder,
// never into this package's dependencies, so the npm package does not change.
// Run only when the editor changes: node scripts/vendor-playground-editor.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const VERSIONS = {
  '@codemirror/autocomplete': '6.20.4',
  '@codemirror/commands': '6.11.2',
  '@codemirror/lang-go': '6.0.1',
  '@codemirror/lang-java': '6.0.3',
  '@codemirror/lang-javascript': '6.2.5',
  '@codemirror/lang-php': '6.0.2',
  '@codemirror/lang-python': '6.2.1',
  '@codemirror/language': '6.13.1',
  '@codemirror/legacy-modes': '6.5.5',
  '@codemirror/lint': '6.9.8',
  '@codemirror/search': '6.7.3',
  '@codemirror/state': '6.7.6',
  '@codemirror/view': '6.44.3',
  '@lezer/highlight': '1.2.5',
};

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'site/playground');
const tmp = mkdtempSync(join(tmpdir(), 'querydig-editor-'));
try {
  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ private: true, dependencies: VERSIONS }));
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: tmp, stdio: 'inherit' });
  rmSync(join(out, 'chunks'), { recursive: true, force: true });
  await build({
    entryPoints: { editor: join(root, 'scripts/playground-editor.js') },
    nodePaths: [join(tmp, 'node_modules')],
    outdir: out,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    banner: { js: '/* CodeMirror 6 (MIT, https://codemirror.net), bundled by scripts/vendor-playground-editor.mjs */' },
    logLevel: 'info',
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
