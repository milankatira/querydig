import { join } from 'node:path';
import Parser from 'web-tree-sitter';
import { LANGS } from '../../src/languages.js';
import type { TSTree } from '../../src/parser.js';
import type { LangId } from '../../src/types.js';

export type ParserLike = { parse(src: string): TSTree };

/** tree-sitter parsers loaded from the extension's own dist/wasm folder (one per language, cached). */
export function createParsers(wasmDir: string) {
  let ready: Promise<void> | null = null;
  const cache = new Map<LangId, Promise<ParserLike>>();
  return (lang: LangId): Promise<ParserLike> => {
    let p = cache.get(lang);
    if (!p) {
      p = (async () => {
        if (!ready) ready = Parser.init({ locateFile: (f: string) => join(wasmDir, f) });
        await ready;
        const language = await Parser.Language.load(join(wasmDir, LANGS[lang].grammar));
        const parser = new Parser();
        parser.setLanguage(language);
        return parser as unknown as ParserLike;
      })();
      cache.set(lang, p);
    }
    return p;
  };
}
