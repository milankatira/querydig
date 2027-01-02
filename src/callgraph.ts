import { collectDrf, linkDrf, type SerializedList, type SerializerNode } from './drf.js';
import { digest } from './hash.js';
import { collectRelationReads, linkRelations, type ModelNode, type RelationRead, type RowFunction, type RowsPassed } from './relations.js';
import { RULE_MAP } from './rules.js';
import type { TSNode } from './parser.js';
import type { Confidence, Db, Finding, LangId, Severity, TraceStep } from './types.js';

/**
 * Call graph for QD006: a query that runs once per iteration because the loop calls a function that
 * (directly or through other functions) runs it. Each file is reduced to a small serializable
 * FileGraph while the analyzer walks it; `linkCallGraph` then joins the files of a project.
 */

export interface QueryRef { target: string; line: number; db: Db; write: boolean; batch: boolean; conditional: boolean; confidence: Confidence; shapeId?: string }
/**
 * `ns` is set for calls through a namespace, a class or a service object: `users.load()`.
 * `cls` is the class the call is made in, for `this.load()` / `self.load()`; with `field` it is a call
 * on one of its members: `this.users.load()`.
 */
export interface CallRef { name: string; ns?: string; cls?: string; field?: string; line: number; conditional: boolean }
/** Classes, and objects that hold functions (`export const users = { async load() {} }`). */
export interface ClassNode { bases: string[]; fields: Record<string, string> }
export interface LoopCall extends CallRef { column: number; loopLine: number; over: boolean; snippet: string;
  /** not a loop: the method itself runs once per row (serializer methods, GraphQL field resolvers) */
  perRow?: boolean;
  /** given a list of ids, so one call covers a whole group */
  batch?: boolean;
  /** function the loop is in */
  within?: string }
export interface FnNode { name: string; query?: QueryRef; calls: CallRef[] }
export interface ImportRef { spec: string; name: string }
export interface FileGraph {
  file: string;
  lang: LangId;
  /** functions by local name; null when the name is declared twice, so a call can't be resolved */
  fns: Record<string, FnNode | null>;
  /** by local name; their methods are in `fns` as `Class.method` */
  classes: Record<string, ClassNode>;
  /** shared objects at module level: `export const users = new UserService()`, `Users = UsersTable()` */
  instances: Record<string, string>;
  /** local name -> imported symbol (`*` = the whole module) */
  imports: Record<string, ImportRef>;
  /** exported name -> local name */
  exports: Record<string, string>;
  /** `export { a as b } from './x'` (as -> symbol) */
  reexports: Record<string, ImportRef>;
  /** `export * from './x'` */
  stars: string[];
  loopCalls: LoopCall[];
  /** Django REST Framework serializers, and querysets serialized as a list (QD008) */
  serializers?: Record<string, SerializerNode>;
  lists?: SerializedList[];
  /** views whose get_queryset() is `self.model.objects...` */
  modelViews?: Record<string, true>;
  /** Django and SQLAlchemy models, and relations read in loops over their rows (QD004) */
  models?: Record<string, ModelNode>;
  reads?: RelationRead[];
  passed?: RowsPassed[];
  rowFns?: Record<string, RowFunction>;
  /** paths in every select_related()/prefetch_related(); `children__*` when a Prefetch has its own queryset */
  eager?: string[];
  /** functions that load relations, and managers whose get_queryset() does */
  loaders?: string[];
  managers?: Record<string, true>;
  /** attributes that may load something, for checking QD004 guesses */
  lazyNames?: string[];
  /** attributes that a module-level function always reads from each parameter */
  paramReads?: Record<string, { params: string[]; reads: Record<string, string[]> }>;
}

const CACHE_WRAPPER = /(^|[._])(unstable_)?(cache|cached|memo|memoize|memoized|once|dedupe|withCache|reactCache)$/i;
const FN_VALUE = new Set(['arrow_function', 'function_expression', 'function']);
const TRANSPARENT = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression']);
const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, '');
const table = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** Collects the FileGraph of one JS/TS or Python file. Driven by the analyzer's traversal. */
export class GraphBuilder {
  readonly graph: FileGraph;
  /** function being visited, or null when the code can't be reached by a resolvable name */
  owner: FnNode | null = null;
  /** > 0 inside a branch that may not run */
  conditional = 0;

  constructor(file: string, lang: LangId, private readonly src: string) {
    this.graph = { file, lang, fns: table(), classes: table(), instances: table(), imports: table(), exports: table(), reexports: table(), stars: [], loopCalls: [], ...(lang === 'python' ? { serializers: table<SerializerNode>(), lists: [], modelViews: table<true>(), models: table<ModelNode>(), reads: [], passed: [], rowFns: table<RowFunction>(), eager: [], loaders: [], managers: table<true>(), lazyNames: [], paramReads: table<{ params: string[]; reads: Record<string, string[]> }>() } : {}) };
  }

  get python(): boolean { return this.graph.lang === 'python'; }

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
    if (this.python) return pythonName(node);
    const body = node.childForFieldName('body');
    if (body && /^\{\s*['"]use cache/.test(this.src.slice(body.startIndex, body.startIndex + 80))) return null;
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
      return node.childForFieldName('name')?.text ?? (node.parent?.type === 'export_statement' ? 'default' : null);
    }
    if (node.type === 'method_definition') return this.member(node, node.childForFieldName('name')?.text);
    if (!FN_VALUE.has(node.type)) return null; // class
    let p = node.parent;
    while (p && TRANSPARENT.has(p.type)) p = p.parent;
    if (!p) return null;
    if (p.type === 'variable_declarator') {
      const n = p.childForFieldName('name');
      return n?.type === 'identifier' ? n.text : null;
    }
    if (p.type === 'assignment_expression') return exportTarget(p.childForFieldName('left')) ?? null;
    if (p.type === 'export_statement') return 'default';
    if (p.type === 'pair') return this.member(p, p.childForFieldName('key')?.text);
    if (p.type === 'public_field_definition' || p.type === 'field_definition') return this.member(p, (p.childForFieldName('name') ?? p.childForFieldName('property'))?.text);
    if (p.type === 'arguments') {
      const callee = p.parent?.childForFieldName('function');
      return callee && callee.text.length < 80 && CACHE_WRAPPER.test(callee.text) ? null : undefined;
    }
    return null;
  }

  /** `Class.method` for a member of a class or of an object held by a variable, null for any other member. */
  private member(node: TSNode, name: string | undefined): string | null {
    const box = containerOf(node);
    return box && name && /^[#\w$]+$/.test(name) ? `${box}.${name}` : null;
  }

  addQuery(q: Omit<QueryRef, 'conditional'>): void {
    if (!this.owner || q.confidence === 'low' || q.db === 'unknown') return;
    const ref: QueryRef = { ...q, conditional: this.conditional > 0 };
    if (!this.owner.query || queryCost(ref) < queryCost(this.owner.query)) this.owner.query = ref;
  }

  addCall(c: Omit<CallRef, 'conditional'>): void {
    if (!this.owner) return;
    const conditional = this.conditional > 0;
    const seen = this.owner.calls.find((x) => x.name === c.name && x.ns === c.ns && x.cls === c.cls && x.field === c.field);
    if (!seen) this.owner.calls.push({ ...c, conditional });
    else if (seen.conditional && !conditional) Object.assign(seen, { line: c.line, conditional });
  }

  /** Imports and exports, ES modules and CommonJS. */
  collectModule(root: TSNode, suppressed: (rule: string, line: number) => boolean): void {
    const g = this.graph;
    if (this.python) {
      collectPython(root, g);
      collectRelationReads(root, g, this.src, (line) => suppressed('QD004', line));
      return collectDrf(root, g, this.src, (line) => suppressed('QD008', line));
    }
    for (const n of root.namedChildren) {
      const decl = n.type === 'export_statement' ? n.childForFieldName('declaration') ?? n.childForFieldName('value') : n;
      if (decl && /^(abstract_)?class(_declaration)?$/.test(decl.type)) g.classes[decl.childForFieldName('name')?.text ?? 'default'] = jsClass(decl);
      else if (decl && /^(lexical|variable)_declaration$/.test(decl.type)) {
        for (const d of decl.namedChildren) {
          const name = d.type === 'variable_declarator' ? d.childForFieldName('name') : null;
          if (name?.type !== 'identifier') continue;
          const value = d.childForFieldName('value');
          const made = value?.type === 'new_expression' ? value.childForFieldName('constructor') : null;
          if (objectValue(value)) g.classes[name.text] = { bases: [], fields: table() };
          else if (made?.type === 'identifier') g.instances[name.text] = made.text;
        }
      }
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

/** The object literal of `{...}`, `{...} satisfies T` or `(log) => ({...})`. */
function objectValue(v: TSNode | null): TSNode | null {
  for (let i = 0; v && i < 6; i++) {
    if (v.type === 'object') return v;
    if (TRANSPARENT.has(v.type)) v = v.namedChildren[0] ?? null;
    else if (v.type === 'arrow_function') v = v.childForFieldName('body');
    else return null;
  }
  return null;
}

/** Name of the class, or of the variable holding the object, that `node` is a direct member of. */
export function containerOf(node: TSNode): string | undefined {
  const body = node.parent;
  if (!body) return undefined;
  if (body.type === 'class_body') {
    const cls = body.parent;
    return cls?.childForFieldName('name')?.text ?? (cls?.parent?.type === 'export_statement' ? 'default' : undefined);
  }
  if (body.type !== 'object') return undefined;
  let p = body.parent;
  while (p && (TRANSPARENT.has(p.type) || p.type === 'arrow_function')) p = p.parent;
  const name = p?.type === 'variable_declarator' ? p.childForFieldName('name') : null;
  return name?.type === 'identifier' ? name.text : undefined;
}

const typeName = (n: TSNode | null | undefined) => /^:?\s*([A-Za-z_$][\w$]*)\s*$/.exec(n?.text ?? '')?.[1];

/** Base class and typed members: constructor properties (dependency injection) and fields. */
function jsClass(node: TSNode): ClassNode {
  const out: ClassNode = { bases: [], fields: table() };
  const heritage = node.namedChildren.find((c) => c.type === 'class_heritage')?.text;
  const base = heritage ? /\bextends\s+([\w$]+)/.exec(heritage)?.[1] : undefined;
  if (base) out.bases.push(base);
  for (const m of node.childForFieldName('body')?.namedChildren ?? []) {
    if (m.type === 'public_field_definition' || m.type === 'field_definition') {
      const name = (m.childForFieldName('name') ?? m.childForFieldName('property'))?.text;
      const made = /^new\s+([\w$]+)\s*\(/.exec(m.childForFieldName('value')?.text.slice(0, 120) ?? '')?.[1];
      const type = typeName(m.childForFieldName('type')) ?? made;
      if (name && type) out.fields[name] = type;
    } else if (m.type === 'method_definition' && m.childForFieldName('name')?.text === 'constructor') {
      for (const p of m.childForFieldName('parameters')?.namedChildren ?? []) {
        const name = p.childForFieldName('pattern');
        const type = typeName(p.childForFieldName('type'));
        if (name?.type === 'identifier' && type && p.namedChildren.some((c) => c.type === 'accessibility_modifier' || c.type === 'override_modifier') || (name && type && /\breadonly\b/.test(p.text))) out.fields[name.text] = type!;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- Python

const PY_BLOCKS = new Set(['module', 'block', 'if_statement', 'elif_clause', 'else_clause', 'try_statement', 'except_clause', 'function_definition', 'class_definition', 'decorated_definition', 'with_statement']);

/** Module functions and methods; null for anything nested, and for cached functions. */
function pythonName(node: TSNode): string | null | undefined {
  if (node.type === 'lambda') return undefined;
  if (node.type !== 'function_definition') return null;
  const name = node.childForFieldName('name')?.text;
  let p = node.parent;
  if (p?.type === 'decorated_definition') {
    if (p.namedChildren.some((d) => d.type === 'decorator' && /cache|memo|overload/i.test(d.text.slice(0, 80)))) return null;
    p = p.parent;
  }
  while (p && p.type !== 'module' && p.type !== 'class_definition' && p.type !== 'function_definition' && PY_BLOCKS.has(p.type)) p = p.parent;
  if (!name || !p) return null;
  if (p.type === 'module') return name;
  const cls = p.type === 'class_definition' ? p.childForFieldName('name')?.text : undefined;
  return cls ? `${cls}.${name}` : null;
}

function collectPython(root: TSNode, g: FileGraph): void {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === 'import_from_statement') {
      const mod = n.childForFieldName('module_name');
      if (!mod) continue;
      for (const c of n.namedChildren) {
        if (same(c, mod)) continue;
        if (c.type === 'wildcard_import') g.stars.push(mod.text);
        else if (c.type === 'aliased_import') g.imports[c.childForFieldName('alias')!.text] = { spec: mod.text, name: c.childForFieldName('name')!.text };
        else if (c.type === 'dotted_name') g.imports[c.text] = { spec: mod.text, name: c.text };
      }
    } else if (n.type === 'import_statement') {
      for (const c of n.namedChildren) {
        if (c.type === 'aliased_import') g.imports[c.childForFieldName('alias')!.text] = { spec: c.childForFieldName('name')!.text, name: '*' };
        else if (c.type === 'dotted_name' && !c.text.includes('.')) g.imports[c.text] = { spec: c.text, name: '*' };
      }
    } else if (n.type === 'expression_statement' && n.parent?.type === 'module') {
      const a = n.namedChildren[0];
      const left = a?.type === 'assignment' ? a.childForFieldName('left') : null;
      const made = left?.type === 'identifier' ? /^([A-Z]\w*)\(/.exec(a.childForFieldName('right')?.text.slice(0, 120) ?? '')?.[1] : undefined;
      if (left && made) g.instances[left.text] = made;
    } else if (PY_BLOCKS.has(n.type)) {
      if (n.type === 'class_definition') {
        const name = n.childForFieldName('name')?.text;
        if (name) g.classes[name] = pythonClass(n);
      }
      stack.push(...n.namedChildren);
    }
  }
}

function pythonClass(node: TSNode): ClassNode {
  const out: ClassNode = { bases: (node.childForFieldName('superclasses')?.namedChildren ?? []).filter((c) => c.type === 'identifier').map((c) => c.text), fields: table() };
  const body = node.childForFieldName('body')?.text ?? '';
  // self.users = UserService(...)  and  self.users: UserService = ...
  for (const m of body.matchAll(/^\s*self\.(\w+)\s*(?::\s*([A-Z]\w*)\s*)?=\s*(?:([A-Z]\w*)\()?/gm)) {
    const type = m[2] ?? m[3];
    if (type) out.fields[m[1]] = type;
  }
  return out;
}

const same = (a: TSNode | null, b: TSNode | null) => !!a && !!b && a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type;

/** `exports.a` / `module.exports.a` -> a, `module.exports` -> default, `a` -> a */
function exportTarget(left: TSNode | null): string | undefined {
  if (!left) return undefined;
  if (left.type === 'identifier') return left.text;
  const m = /^(?:module\.)?exports(?:\.([\w$]+))?$/.exec(left.text);
  return m ? m[1] ?? 'default' : undefined;
}

/** Fixes for a query in a method that the framework calls for every row. */
export const PER_ROW_FIX = {
  python: 'Load the related rows for the whole page first: prefetch_related()/select_related()/annotate() on the view\'s queryset, then read them from the object here.',
  js: 'Batch the lookups with a DataLoader, or load the field together with the parent query.',
};

const queryCost = (q: QueryRef) => (q.conditional ? 2 : 0) + (q.batch ? 1 : 0);

// ---------------------------------------------------------------- linking

/** Resolves an import specifier to a project file, or undefined for external packages. */
export type ModuleResolver = (fromFile: string, spec: string) => string | undefined;

/** Longest chain of functions followed between the loop and the query. */
const MAX_HOPS = 4;

interface Reach { cost: number; conditional: boolean; query: QueryRef; steps: { file: string; fn: string; line: number; next?: string }[] }

export function linkCallGraph(graphs: FileGraph[], resolve: ModuleResolver): Finding[] {
  const byFile = new Map(graphs.map((g) => [g.file, g]));

  type Sym = { g: FileGraph; local: string };
  /** The function, class or service object behind an exported name. */
  const exported = (file: string | undefined, name: string, depth = 0): Sym | undefined => {
    const g = file ? byFile.get(file) : undefined;
    if (!g || depth > 5) return undefined;
    // every top-level name of a Python module can be imported
    const local = g.lang === 'python' ? (name in g.fns || name in g.classes || name in g.instances || name in g.imports ? name : undefined) : g.exports[name];
    if (local) {
      if (g.fns[local] || g.classes[local]) return { g, local };
      if (g.instances[local] && g.instances[local] !== local) return symbol(g, g.instances[local]);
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

  /** What a local name refers to: declared in the file, or imported. */
  const symbol = (g: FileGraph, name: string): Sym | undefined => {
    if (name in g.fns) return g.fns[name] ? { g, local: name } : undefined;
    if (name in g.classes) return { g, local: name };
    if (g.instances[name] && g.instances[name] !== name) return symbol(g, g.instances[name]);
    const im = g.imports[name];
    if (!im) return undefined;
    // const load = require('./load') with module.exports = function
    return exported(resolve(g.file, im.spec), im.name === '*' ? 'default' : im.name);
  };

  /** A method of a class, or the one it inherits. */
  const method = (at: Sym | undefined, name: string, depth = 0): string | undefined => {
    if (!at || depth > 4) return undefined;
    const key = `${at.local}.${name}`;
    if (key in at.g.fns) return at.g.fns[key] ? `${at.g.file}#${key}` : undefined;
    for (const b of at.g.classes[at.local]?.bases ?? []) {
      const hit = b === at.local ? undefined : method(symbol(at.g, b), name, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };

  const fieldType = (at: Sym | undefined, field: string, depth = 0): Sym | undefined => {
    const c = at && depth <= 4 ? at.g.classes[at.local] : undefined;
    if (!at || !c) return undefined;
    if (c.fields[field]) return symbol(at.g, c.fields[field]);
    for (const b of c.bases) {
      const hit = b === at.local ? undefined : fieldType(symbol(at.g, b), field, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };

  const fnKey = (s: Sym | undefined) => (s && s.g.fns[s.local] ? `${s.g.file}#${s.local}` : undefined);

  const target = (g: FileGraph, c: CallRef): string | undefined => {
    if (c.cls) {
      const own: Sym = { g, local: c.cls };
      return method(c.field ? fieldType(own, c.field) : own, c.name);
    }
    if (c.ns) {
      const im = g.imports[c.ns];
      if (im?.name === '*') {
        const s = exported(resolve(g.file, im.spec), c.name);
        if (s) return fnKey(s);
      } else if (im && g.lang === 'python') {
        // from app import users; users.load()
        const s = exported(resolve(g.file, `${im.spec}${im.spec.endsWith('.') ? '' : '.'}${im.name}`), c.name);
        if (s) return fnKey(s);
      }
      return method(symbol(g, c.ns), c.name);
    }
    return fnKey(symbol(g, c.name));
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
      if (r.steps.some((x) => x.file === g.file && x.line !== c.line && x.line > c.loopLine && x.next && g.loopCalls.some((l) => l.line === x.line && l.name === x.next!.split('.').pop() && l.loopLine === c.loopLine))) continue;
      seen.add(at);
      const self = g.lang === 'python' ? 'self' : 'this';
      const label = `${c.cls ? `${self}.${c.field ? `${c.field}.` : ''}` : c.ns ? `${c.ns}.` : ''}${c.name}()`;
      const recursive = key === `${g.file}#${c.within}`;
      if (recursive && c.perRow) continue;
      const last = r.steps[r.steps.length - 1];
      const trace: TraceStep[] = [
        { file: g.file, line: c.line, label: c.perRow ? `${c.within}(), once per row, calls ${label}` : `loop calls ${label}` },
        ...r.steps.map((s) => ({ file: s.file, line: s.line, label: s.next ? `${s.fn}() calls ${s.next}()` : `${s.fn}() runs ${r.query.target}()` })),
      ];
      const severity: Severity = r.conditional || r.query.batch || c.batch || r.steps.length > 2 ? 'low' : rule.severity;
      out.push({
        ruleId: rule.id, title: rule.title, severity, db: r.query.db, lang: g.lang, file: g.file, line: c.line, column: c.column, snippet: c.snippet,
        message: `${c.perRow ? `\`${c.within}()\` runs once per row, calls \`${label}\`` : `\`${label}\` is called inside a loop (loop at line ${c.loopLine})${c.over ? ' over rows from an earlier query' : ''}`} and ${r.conditional ? 'can run' : 'runs'} \`${r.query.target}()\` each time (${last.file}:${last.line}).`,
        fix: c.perRow
          ? PER_ROW_FIX[g.lang === 'python' ? 'python' : 'js']
          : recursive && !r.query.write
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
  return [...out, ...linkDrf(graphs, symbol), ...linkRelations(graphs, symbol)];
}
