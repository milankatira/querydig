import { digest } from './hash.js';
import { RULE_MAP } from './rules.js';
import type { TSNode } from './parser.js';
import type { Confidence, Db, Finding, LangId, Severity, TraceStep } from './types.js';

/**
 * Call graph for QD006: a query that runs once per iteration because the loop calls a function that
 * (directly or through other functions) runs it. Each file is reduced to a small serializable
 * FileGraph while the analyzer walks it; `linkCallGraph` then joins the files of a project.
 */

export interface QueryRef { target: string; line: number; db: Db; write: boolean; batch: boolean; conditional: boolean; confidence: Confidence; shapeId?: string }
/** `ns` is set for calls through a namespace: `users.load()` */
export interface CallRef { name: string; ns?: string; line: number; conditional: boolean }
export interface LoopCall extends CallRef { column: number; loopLine: number; over: boolean; snippet: string;
  /** function the loop is in */
  within?: string }
export interface FnNode { name: string; query?: QueryRef; calls: CallRef[] }
export interface ImportRef { spec: string; name: string }
export interface FileGraph {
  file: string;
  lang: LangId;
  /** functions by local name; null when the name is declared twice, so a call can't be resolved */
  fns: Record<string, FnNode | null>;
  /** local name -> imported symbol (`*` = the whole module) */
  imports: Record<string, ImportRef>;
  /** exported name -> local name */
  exports: Record<string, string>;
  /** `export { a as b } from './x'` (as -> symbol) */
  reexports: Record<string, ImportRef>;
  /** `export * from './x'` */
  stars: string[];
  loopCalls: LoopCall[];
}

const CACHE_WRAPPER = /(^|[._])(unstable_)?(cache|cached|memo|memoize|memoized|once|dedupe|withCache|reactCache)$/i;
const FN_VALUE = new Set(['arrow_function', 'function_expression', 'function']);
const TRANSPARENT = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression']);
const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, '');
const table = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** Collects the FileGraph of one JS/TS file. Driven by the analyzer's traversal. */
export class GraphBuilder {
  readonly graph: FileGraph;
  /** function being visited, or null when the code can't be reached by a resolvable name */
  owner: FnNode | null = null;
  /** > 0 inside a branch that may not run */
  conditional = 0;

  constructor(file: string, lang: LangId, private readonly src: string) {
    this.graph = { file, lang, fns: table(), imports: table(), exports: table(), reexports: table(), stars: [], loopCalls: [] };
  }

  /** Enter a function or class node. Returns a function that restores the previous scope. */
  enter(node: TSNode): () => void {
    const prev = { owner: this.owner, conditional: this.conditional };
    const name = this.nameOf(node);
    if (name !== undefined) {
      this.conditional = 0;
      this.owner = name === null ? null : this.define(name);
    }
    return () => {
      this.owner = prev.owner;
      this.conditional = prev.conditional;
    };
  }

  private define(name: string): FnNode {
    const fn: FnNode = { name, calls: [] };
    this.graph.fns[name] = name in this.graph.fns ? null : fn;
    return fn;
  }

  /** Name to register, null for a function we can't resolve calls to, undefined for an inline callback. */
  private nameOf(node: TSNode): string | null | undefined {
    const body = node.childForFieldName('body');
    if (body && /^\{\s*['"]use cache/.test(this.src.slice(body.startIndex, body.startIndex + 80))) return null;
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
      return node.childForFieldName('name')?.text ?? (node.parent?.type === 'export_statement' ? 'default' : null);
    }
    if (!FN_VALUE.has(node.type)) return null; // class, method
    let p = node.parent;
    while (p && TRANSPARENT.has(p.type)) p = p.parent;
    if (!p) return null;
    if (p.type === 'variable_declarator') {
      const n = p.childForFieldName('name');
      return n?.type === 'identifier' ? n.text : null;
    }
    if (p.type === 'assignment_expression') return exportTarget(p.childForFieldName('left')) ?? null;
    if (p.type === 'export_statement') return 'default';
    if (p.type === 'arguments') {
      const callee = p.parent?.childForFieldName('function');
      return callee && callee.text.length < 80 && CACHE_WRAPPER.test(callee.text) ? null : undefined;
    }
    return null;
  }

  addQuery(q: Omit<QueryRef, 'conditional'>): void {
    if (!this.owner || q.confidence === 'low' || q.db === 'unknown') return;
    const ref: QueryRef = { ...q, conditional: this.conditional > 0 };
    if (!this.owner.query || queryCost(ref) < queryCost(this.owner.query)) this.owner.query = ref;
  }

  addCall(name: string, ns: string | undefined, line: number): void {
    if (!this.owner) return;
    const conditional = this.conditional > 0;
    const seen = this.owner.calls.find((c) => c.name === name && c.ns === ns);
    if (!seen) this.owner.calls.push({ name, ns, line, conditional });
    else if (seen.conditional && !conditional) Object.assign(seen, { line, conditional });
  }

  /** Imports and exports, ES modules and CommonJS. */
  collectModule(root: TSNode): void {
    const g = this.graph;
    for (const n of root.namedChildren) {
      if (n.type === 'import_statement') this.importStatement(n);
      else if (n.type === 'export_statement') this.exportStatement(n);
      else if (n.type === 'lexical_declaration' || n.type === 'variable_declaration') {
        for (const d of n.namedChildren) if (d.type === 'variable_declarator') this.requireDeclarator(d);
      } else if (n.type === 'expression_statement' && n.namedChildren[0]?.type === 'assignment_expression') {
        const a = n.namedChildren[0];
        const left = a.childForFieldName('left');
        const right = a.childForFieldName('right');
        if (!left || !right) continue;
        const target = exportTarget(left);
        if (left.text === 'module.exports' && right.type === 'object') {
          for (const c of right.namedChildren) {
            if (c.type === 'shorthand_property_identifier') g.exports[c.text] = c.text;
            else if (c.type === 'pair' && c.childForFieldName('value')?.type === 'identifier') g.exports[unquote(c.childForFieldName('key')!.text)] = c.childForFieldName('value')!.text;
          }
        } else if (target && left.type !== 'identifier') {
          g.exports[target] = right.type === 'identifier' ? right.text : target;
        }
      }
    }
  }

  private importStatement(n: TSNode): void {
    const spec = n.childForFieldName('source');
    const clause = n.namedChildren.find((c) => c.type === 'import_clause');
    if (!spec || !clause) return;
    const s = unquote(spec.text);
    for (const c of clause.namedChildren) {
      if (c.type === 'identifier') this.graph.imports[c.text] = { spec: s, name: 'default' };
      else if (c.type === 'namespace_import') {
        const id = c.namedChildren[0];
        if (id) this.graph.imports[id.text] = { spec: s, name: '*' };
      } else if (c.type === 'named_imports') {
        for (const i of c.namedChildren) {
          const name = i.childForFieldName('name');
          if (name) this.graph.imports[i.childForFieldName('alias')?.text ?? name.text] = { spec: s, name: unquote(name.text) };
        }
      }
    }
  }

  private exportStatement(n: TSNode): void {
    const g = this.graph;
    const spec = n.childForFieldName('source');
    const clause = n.namedChildren.find((c) => c.type === 'export_clause');
    if (clause) {
      for (const e of clause.namedChildren) {
        const name = e.childForFieldName('name')?.text;
        if (!name) continue;
        const as = e.childForFieldName('alias')?.text ?? name;
        if (spec) g.reexports[as] = { spec: unquote(spec.text), name };
        else g.exports[as] = name;
      }
      return;
    }
    if (spec) {
      if (!n.namedChildren.some((c) => c.type === 'namespace_export')) g.stars.push(unquote(spec.text));
      return;
    }
    const decl = n.childForFieldName('declaration');
    const isDefault = n.children.some((c) => c.type === 'default');
    if (isDefault) {
      const value = decl ?? n.childForFieldName('value');
      g.exports.default = value?.type === 'identifier' ? value.text : value?.childForFieldName('name')?.text ?? 'default';
      return;
    }
    if (!decl) return;
    if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
      for (const d of decl.namedChildren) {
        const name = d.type === 'variable_declarator' ? d.childForFieldName('name') : null;
        if (name?.type === 'identifier') g.exports[name.text] = name.text;
      }
    } else {
      const name = decl.childForFieldName('name')?.text;
      if (name) g.exports[name] = name;
    }
  }

  /** `const { a, b: c } = require('./x')` and `const x = require('./x')` */
  private requireDeclarator(d: TSNode): void {
    const value = d.childForFieldName('value');
    const name = d.childForFieldName('name');
    if (!name || value?.type !== 'call_expression' || value.childForFieldName('function')?.text !== 'require') return;
    const arg = value.childForFieldName('arguments')?.namedChildren[0];
    if (arg?.type !== 'string') return;
    const spec = unquote(arg.text);
    if (name.type === 'identifier') this.graph.imports[name.text] = { spec, name: '*' };
    else if (name.type === 'object_pattern') {
      for (const p of name.namedChildren) {
        if (p.type === 'shorthand_property_identifier_pattern') this.graph.imports[p.text] = { spec, name: p.text };
        else if (p.type === 'pair_pattern') {
          const local = p.childForFieldName('value');
          if (local?.type === 'identifier') this.graph.imports[local.text] = { spec, name: unquote(p.childForFieldName('key')!.text) };
        }
      }
    }
  }
}

/** `exports.a` / `module.exports.a` -> a, `module.exports` -> default, `a` -> a */
function exportTarget(left: TSNode | null): string | undefined {
  if (!left) return undefined;
  if (left.type === 'identifier') return left.text;
  const m = /^(?:module\.)?exports(?:\.([\w$]+))?$/.exec(left.text);
  return m ? m[1] ?? 'default' : undefined;
}

const queryCost = (q: QueryRef) => (q.conditional ? 2 : 0) + (q.batch ? 1 : 0);

// ---------------------------------------------------------------- linking

/** Resolves an import specifier to a project file, or undefined for external packages. */
export type ModuleResolver = (fromFile: string, spec: string) => string | undefined;

/** Longest chain of functions followed between the loop and the query. */
const MAX_HOPS = 4;

interface Reach { cost: number; conditional: boolean; query: QueryRef; steps: { file: string; fn: string; line: number; next?: string }[] }

export function linkCallGraph(graphs: FileGraph[], resolve: ModuleResolver): Finding[] {
  const byFile = new Map(graphs.map((g) => [g.file, g]));

  const exported = (file: string | undefined, name: string, depth = 0): string | undefined => {
    const g = file ? byFile.get(file) : undefined;
    if (!g || depth > 5) return undefined;
    const local = g.exports[name];
    if (local) {
      if (g.fns[local]) return `${g.file}#${local}`;
      const im = g.imports[local]; // import { a } from './a'; export { a }
      return im && im.name !== '*' ? exported(resolve(g.file, im.spec), im.name, depth + 1) : undefined;
    }
    const re = g.reexports[name];
    if (re) return exported(resolve(g.file, re.spec), re.name, depth + 1);
    if (name === 'default') return undefined;
    for (const s of g.stars) {
      const hit = exported(resolve(g.file, s), name, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };

  const target = (g: FileGraph, c: CallRef): string | undefined => {
    if (c.ns) {
      const im = g.imports[c.ns];
      return im?.name === '*' ? exported(resolve(g.file, im.spec), c.name) : undefined;
    }
    if (c.name in g.fns) return g.fns[c.name] ? `${g.file}#${c.name}` : undefined;
    const im = g.imports[c.name];
    if (!im) return undefined;
    // const load = require('./load') with module.exports = function
    return exported(resolve(g.file, im.spec), im.name === '*' ? 'default' : im.name);
  };

  // cheapest path from every function to a query: start at the functions that run one, then walk back to callers
  const reach = new Map<string, Reach>();
  const callers = new Map<string, { key: string; file: string; call: CallRef }[]>();
  let frontier: string[] = [];
  for (const g of graphs) {
    for (const [name, fn] of Object.entries(g.fns)) {
      if (!fn) continue;
      const key = `${g.file}#${name}`;
      if (fn.query) {
        reach.set(key, { cost: queryCost(fn.query), conditional: fn.query.conditional, query: fn.query, steps: [{ file: g.file, fn: name, line: fn.query.line }] });
        frontier.push(key);
      }
      for (const call of fn.calls) {
        const t = target(g, call);
        if (!t || t === key) continue;
        const list = callers.get(t);
        if (list) list.push({ key, file: g.file, call });
        else callers.set(t, [{ key, file: g.file, call }]);
      }
    }
  }
  for (let hop = 1; hop < MAX_HOPS && frontier.length; hop++) {
    const next = new Set<string>();
    for (const t of frontier) {
      const r = reach.get(t)!;
      if (r.steps.length >= MAX_HOPS) continue;
      for (const c of callers.get(t) ?? []) {
        const cost = r.cost + 1 + (c.call.conditional ? 2 : 0);
        if ((reach.get(c.key)?.cost ?? Infinity) <= cost) continue;
        reach.set(c.key, {
          cost, conditional: r.conditional || c.call.conditional, query: r.query,
          steps: [{ file: c.file, fn: c.key.slice(c.file.length + 1), line: c.call.line, next: r.steps[0].fn }, ...r.steps],
        });
        next.add(c.key);
      }
    }
    frontier = [...next];
  }

  const rule = RULE_MAP.get('QD006')!;
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const g of graphs) {
    for (const c of g.loopCalls) {
      const key = target(g, c);
      const r = key ? reach.get(key) : undefined;
      const at = `${g.file}:${c.line}:${c.column}`;
      if (!r || seen.has(at)) continue;
      // a wrapper defined inside the same loop: the call in the wrapper is reported already
      if (r.steps.some((x) => x.file === g.file && x.line !== c.line && x.line > c.loopLine && x.next && g.loopCalls.some((l) => l.line === x.line && l.name === x.next && l.loopLine === c.loopLine))) continue;
      seen.add(at);
      const label = `${c.ns ? `${c.ns}.` : ''}${c.name}()`;
      const last = r.steps[r.steps.length - 1];
      const trace: TraceStep[] = [
        { file: g.file, line: c.line, label: `loop calls ${label}` },
        ...r.steps.map((s) => ({ file: s.file, line: s.line, label: s.next ? `${s.fn}() calls ${s.next}()` : `${s.fn}() runs ${r.query.target}()` })),
      ];
      const severity: Severity = r.conditional || r.query.batch || r.steps.length > 2 ? 'low' : rule.severity;
      out.push({
        ruleId: rule.id, title: rule.title, severity, db: r.query.db, lang: g.lang, file: g.file, line: c.line, column: c.column, snippet: c.snippet,
        message: `\`${label}\` is called inside a loop (loop at line ${c.loopLine})${c.over ? ' over rows from an earlier query' : ''} and ${r.conditional ? 'can run' : 'runs'} \`${r.query.target}()\` each time (${last.file}:${last.line}).`,
        fix: !c.ns && c.within === c.name && !r.query.write
          ? `\`${label}\` calls itself for every child, so it queries once per node. Load the whole tree in one query (by its root or owner, or with a recursive CTE / $graphLookup) and build it in memory.`
          : r.query.write
          ? `Collect the rows in the loop and write them with one bulk operation, for example a version of \`${label}\` that takes an array.`
          : `Load the data once before the loop and pass it in, or add a version of \`${label}\` that takes all the ids and runs one IN (...) / $in query.`,
        confidence: r.conditional || r.query.confidence !== 'high' ? 'medium' : 'high',
        fingerprint: digest(`${rule.id}|${g.file}|${label}|${last.file}|${last.fn}|${r.query.target}`).slice(0, 16),
        shapeId: r.query.shapeId, trace, advisory: true,
      });
    }
  }
  return out;
}
