// Replaces ../../src/parser.ts in the extension bundle. That module is the CLI's grammar loader: it
// loads web-tree-sitter with a runtime require, which an installed extension can't resolve. The
// extension loads its parsers itself (./parser.ts), so these are never called.
export type { TSNode, TSTree } from '../../src/parser.js';
export function initParser(): Promise<void> {
  return Promise.reject(new Error('querydig: CLI parser loader is not available in the extension'));
}
export function getParser(): Promise<never> {
  return Promise.reject(new Error('querydig: CLI parser loader is not available in the extension'));
}
