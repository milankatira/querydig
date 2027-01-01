import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { analyzeSourceFull } from './analyzer.js';
import { langForFile } from './languages.js';
import { PLUGINS } from './langs/index.js';
import type { FileResult, LangId } from './types.js';

const MAX_BYTES = 1_500_000;
/** languages the call graph covers */
export const GRAPH_LANGS = new Set<LangId>(['javascript', 'typescript', 'tsx', 'python']);
export const QUICK_FILTER = /find|aggregate|query|execute|Query|Exec|objects|count|Count|update|Update|insert|Insert|delete|Delete|save|Save|create|Create|select|SELECT|First|Take|remove|upsert|distinct|Distinct|PrismaClient|MongoClient|Pool|Sequelize|DataSource/;
/** Java/Ruby/PHP ORMs read through short verbs (User.all, ->get(), ->where(), .each) that the filter above misses. */
const PLUGIN_QUICK_FILTER = /\b(all|get|first|where|paginate|pluck|lazy|chunk|load|flush|each|find_each|exists\?)\b/;

/** JS/TS files without a query can still link a loop to one: async callers and re-exporting index files. */
const CALL_GRAPH_FILTER = /\bawait\b|\basync\b|\bPromise\b|\.then\(|export\s*(\*|\{[^}]*\}\s*from)/;

/** Python: anything that defines functions or re-exports names. */
const PY_CALL_GRAPH_FILTER = /^\s*(async\s+)?def\s|^\s*from\s+\S+\s+import\s/m;

/** `callGraph`: also analyze files that only matter for calls between functions (QD006). */
export async function analyzeFile(root: string, rel: string, callGraph = false): Promise<FileResult> {
  const lang = langForFile(rel);
  if (!lang) return { file: rel, findings: [] };
  try {
    const src = await readFile(join(root, rel), 'utf8');
    const relevant = QUICK_FILTER.test(src) || (PLUGINS[lang] ? PLUGIN_QUICK_FILTER.test(src) : callGraph && GRAPH_LANGS.has(lang) && (lang === 'python' ? PY_CALL_GRAPH_FILTER : CALL_GRAPH_FILTER).test(src));
    if (src.length > MAX_BYTES || !relevant) return { file: rel, findings: [] };
    const { findings, shapes, graph } = await analyzeSourceFull(src, { relPath: rel, lang });
    return { file: rel, findings, shapes, ...(callGraph && graph ? { graph } : {}) };
  } catch (e) {
    return { file: rel, findings: [], error: (e as Error).message };
  }
}
