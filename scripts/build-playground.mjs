// Builds the browser analyzer for the playground (site/playground/querydig.js) and copies the
// tree-sitter runtime and grammars next to it. Run with: npm run build:playground
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'site/playground');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const stub = join(root, 'src/browser-node-stub.ts');

await build({
  entryPoints: [join(root, 'src/browser.ts')],
  outfile: join(out, 'querydig.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  define: { __QUERYDIG_VERSION__: JSON.stringify(version) },
  plugins: [{
    name: 'browser-shims',
    setup(b) {
      // fingerprints: node:crypto SHA-1 → pure JS hash
      b.onResolve({ filter: /\/hash\.js$/ }, (a) => ({ path: join(a.resolveDir, 'hash.browser.ts') }));
      // Node built-ins used by src/parser.ts (the CLI's grammar loader, never called here) and
      // by web-tree-sitter's Node code path
      b.onResolve({ filter: /^(node:)?(fs|path|url|module|crypto)$/ }, () => ({ path: stub }));
    },
  }],
  logLevel: 'info',
});

const wasm = join(out, 'wasm');
mkdirSync(wasm, { recursive: true });
copyFileSync(join(root, 'node_modules/web-tree-sitter/tree-sitter.wasm'), join(wasm, 'tree-sitter.wasm'));
for (const f of readdirSync(join(root, 'grammars'))) if (f.endsWith('.wasm')) copyFileSync(join(root, 'grammars', f), join(wasm, f));
console.log(`playground: wasm files copied to ${wasm}`);
