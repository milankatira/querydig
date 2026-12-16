import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const { version } = JSON.parse(readFileSync('./package.json', 'utf8'));

export default defineConfig({
  entry: ['src/cli.ts', 'src/worker.ts', 'src/index.ts', 'src/mcp.ts', 'src/eslint.ts'],
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  clean: true,
  splitting: true,
  sourcemap: false,
  external: ['web-tree-sitter', 'mongodb', 'pg', 'eslint'],
  noExternal: [/^(?!web-tree-sitter|mongodb|pg|eslint)/],
  banner: { js: "import { createRequire as __qdCreateRequire } from 'node:module'; const require = __qdCreateRequire(import.meta.url);" },
  treeshake: true,
  define: { __QUERYDIG_VERSION__: JSON.stringify(version) },
});
