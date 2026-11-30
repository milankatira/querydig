// Bundles the extension (and querydig's analyzer, straight from ../src) into dist/extension.cjs,
// and copies the tree-sitter runtime and grammars into dist/wasm.
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const require = createRequire(join(repo, 'package.json'));
const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));

await build({
  entryPoints: [join(here, 'src/extension.ts')],
  outfile: join(here, 'dist/extension.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  minify: true,
  sourcemap: false,
  external: ['vscode'],
  // querydig's sources are ESM and use import.meta.url; give the CJS bundle an equivalent.
  define: { 'import.meta.url': '__qd_import_meta_url', __QUERYDIG_VERSION__: JSON.stringify(version) },
  banner: { js: 'const __qd_import_meta_url = require("url").pathToFileURL(__filename).href;' },
  nodePaths: [join(repo, 'node_modules')],
  plugins: [{
    name: 'extension-shims',
    setup(b) {
      // src/parser.ts (the CLI's grammar loader) requires web-tree-sitter at runtime, which an
      // installed extension can't resolve: swap it for a stub; the extension uses ./src/parser.ts.
      const cliParser = join(repo, 'src');
      b.onResolve({ filter: /\/parser\.js$/ }, (a) => (a.resolveDir === cliParser ? { path: join(here, 'src/cli-parser-stub.ts') } : undefined));
    },
  }],
  logLevel: 'info',
});

const wasm = join(here, 'dist/wasm');
mkdirSync(wasm, { recursive: true });
copyFileSync(join(dirname(require.resolve('web-tree-sitter')), 'tree-sitter.wasm'), join(wasm, 'tree-sitter.wasm'));
for (const f of readdirSync(join(repo, 'grammars'))) if (f.endsWith('.wasm')) copyFileSync(join(repo, 'grammars', f), join(wasm, f));
console.log('copied wasm files to', wasm);
