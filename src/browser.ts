/**
 * Browser build of the analyzer for the playground (site/playground). Same rules as the CLI,
 * no file system or worker threads: one source string in, findings and a grade out.
 */
import Parser from 'web-tree-sitter';
import { analyzeWithParser } from './analyzer.js';
import { gradeFor } from './grade.js';
import { LANGS } from './languages.js';
import { RULES } from './rules.js';
import type { TSTree } from './parser.js';
import type { Finding, LangId } from './types.js';
import { VERSION } from './version.js';

export { RULES, VERSION };
export type { Finding, LangId };

let base = './wasm';
let ready: Promise<void> | null = null;
type ParserLike = { parse(src: string): TSTree };
const parsers = new Map<LangId, Promise<ParserLike>>();

/** Load the tree-sitter runtime. `wasmBase` is the folder holding tree-sitter.wasm and the grammars. */
export function init(wasmBase = base): Promise<void> {
  base = wasmBase.replace(/\/+$/, '');
  if (!ready) ready = Parser.init({ locateFile: (f: string) => `${base}/${f}` });
  return ready!;
}

function parserFor(lang: LangId): Promise<ParserLike> {
  let p = parsers.get(lang);
  if (!p) {
    p = (async () => {
      await init();
      const language = await Parser.Language.load(`${base}/${LANGS[lang].grammar}`);
      const parser = new Parser();
      parser.setLanguage(language);
      return parser as ParserLike;
    })();
    parsers.set(lang, p);
  }
  return p;
}

export interface BrowserResult { findings: Finding[]; grade: string; score: number; ms: number }

/** Analyze one snippet. `lang` picks the grammar; `fileName` only affects messages and test-file detection. */
export async function analyze(source: string, lang: LangId, fileName = `snippet.${ext(lang)}`): Promise<BrowserResult> {
  const parser = await parserFor(lang);
  const t0 = performance.now();
  const { findings } = analyzeWithParser(parser, source, { relPath: fileName, lang });
  findings.sort((a, b) => a.line - b.line || a.column - b.column);
  const { grade, score } = gradeFor(findings, 1);
  return { findings, grade, score, ms: Math.round(performance.now() - t0) };
}

function ext(lang: LangId): string {
  return ({ javascript: 'js', typescript: 'ts', tsx: 'tsx', python: 'py', go: 'go', java: 'java', ruby: 'rb', php: 'php' } as const)[lang];
}
