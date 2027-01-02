import type { FileGraph } from './callgraph.js';
import { digest } from './hash.js';
import { RULE_MAP } from './rules.js';
import type { TSNode } from './parser.js';
import type { Finding } from './types.js';

/**
 * QD004 with proof from the model: `for rp in ReleaseProject.objects.filter(...): rp.project` runs one
 * query per row, but only the model, usually in another file, says that `project` is a relation and
 * not a column. Models and loops are collected per file and joined when the call graph is linked.
 */

export type OrmId = 'django' | 'sqlalchemy';
export interface ModelNode {
  bases: string[];
  rels: Record<string, OrmId>;
  /** model a relation points to, and the name of the way back (`related_name`) */
  to?: Record<string, { model: string; back?: string }>;
  many?: string[];
  /** classes of `objects` and other managers */
  managers?: string[];
  /** properties and methods, with the attributes of `self` they always read */
  via?: Record<string, string[]>;
}
/**
 * Rows of a query. `model` is a class name, or where the model comes from when only other files know it:
 * `@self:Manager` (self.filter() in a manager), `@rel:name` (project.issues.all()), `@fn:name` (a function that returns rows).
 */
export interface Rows { model: string; orm: OrmId; loaded: string[]; /** related rows read with a plain .all(), which a prefetch fills */ cached?: boolean }
/** `row.a.b` in a loop over rows, or `notify(row)`. */
export interface RelationRead { rows: Rows; path: string[]; row: string; line: number; column: number; loopLine: number; snippet: string; to?: { fn: string; at: number | string } }
/** `update_all(rows)`: the function may loop over them. */
export interface RowsPassed { rows: Rows; fn: string; at: number | string; line: number; column: number; snippet: string }
/** What a module-level function does with its parameters and returns. */
export interface RowFunction { params: string[]; loops: { param: string; path: string[]; line: number }[]; returns?: Rows }

const DJANGO_FK = /^(?:\w+\.)*(?:\w*ForeignKey|OneToOneField)\(/;
const SQLA_REL = /^(?:\w+\.)*relationship\(/;
/** Queryset methods that keep plain model rows; a custom manager method may load relations itself. */
const PLAIN_QS = /^(filter|exclude|order_by|distinct|annotate|alias|all|using|db_manager|reverse|iterator|select_related|prefetch_related|select_for_update|get_queryset|extra)$/;
const LOADS = /\b(select_related|prefetch_related|prefetch_related_objects)\(/;
const WRAPPERS = /^(list|sorted|tuple|set|reversed|enumerate)$/;

/** The expression with strings and nested arguments blanked, so only the chain itself is left. */
function chainOf(text: string): string {
  let out = '', depth = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (/[([{]/.test(c)) { if (!depth++) out += c; continue; }
    if (/[)\]}]/.test(c)) { if (!--depth) out += c; continue; }
    if (!depth && !/\s/.test(c)) out += c;
  }
  return out;
}

const unwrap = (n: TSNode): TSNode => {
  let e = n;
  for (let i = 0; i < 6; i++) {
    if (e.type === 'parenthesized_expression' && e.namedChildren[0]) e = e.namedChildren[0];
    else if (e.type === 'call' && WRAPPERS.test(e.childForFieldName('function')?.text ?? '')) {
      const first = e.childForFieldName('arguments')?.namedChildren[0];
      if (!first) return e;
      e = first;
    } else return e;
  }
  return e;
};

/** The model and loaded relations of a query expression, or undefined when it isn't certain. */
export function rowsOf(expr: TSNode, fn: TSNode | null, depth = 0): Rows | undefined {
  const e = unwrap(expr);
  if (depth > 5) return undefined;
  if (e.type === 'identifier') return fn ? variable(e.text, fn, depth) : undefined;
  const text = e.text;
  const chain = chainOf(text);

  // X.objects..., self... in a manager, parent.children.all()..., helper(...)
  const call = /^([a-z_]\w*)\(\)$/.exec(chain);
  if (call && e.type === 'call' && e.childForFieldName('function')?.type === 'identifier') return { model: `@fn:${call[1]}`, orm: 'django', loaded: [] };
  const dj = /^(?:\w+\.)*?([A-Z]\w*)\.\w*objects((?:\.\w+\(\)|\[\])*)$/.exec(chain);
  const self = dj ? null : /^self((?:\.\w+\(\)|\[\])+)$/.exec(chain);
  const on = dj || self || /^session\b/.test(chain) ? null : /^([a-z_]\w*)((?:\.\w+\(\)|\[\])+)$/.exec(chain);
  const rel = dj || self || on ? null : /^(?:\w+(?:\(\))?\.)+([a-z]\w*)((?:\.(?:all|filter|exclude|order_by|select_related|prefetch_related)\(\))(?:\.\w+\(\)|\[\])*)$/.exec(chain);
  const tail = dj?.[2] ?? self?.[1] ?? on?.[2] ?? rel?.[2];
  if (tail !== undefined) {
    const methods = [...tail.matchAll(/\.(\w+)/g)].map((m) => m[1]);
    if (!methods.every((m) => PLAIN_QS.test(m))) return undefined;
    let from: Rows | undefined;
    if (dj) from = { model: dj[1], orm: 'django', loaded: [] };
    else if (self) { const cls = classOf(e); from = cls && /(Manager|QuerySet)/.test(cls) ? { model: `@self:${cls}`, orm: 'django', loaded: [] } : undefined; }
    else if (rel) from = /objects$/.test(rel[1]) ? undefined : { model: `@rel:${rel[1]}`, orm: 'django', loaded: [], ...(methods.every((m) => m === 'all') ? { cached: true } : {}) };
    else from = fn ? variable(on![1], fn, depth + 1) : undefined;
    if (!from || from.orm !== 'django') return undefined;
    const loaded = eagerNames(e);
    return loaded && { ...from, loaded: [...from.loaded, ...loaded] };
  }

  // session.scalars(select(M)...), session.execute(select(M)).scalars().all(), session.query(M)...all()
  const body = /\b(?:select|query)\(\s*((?:\w+\.)*[A-Z]\w*)\s*\)/.exec(text);
  if (!/^(?:\w+\.)*session\.(scalars|execute|query)\(\)/.test(chain)) return undefined;
  if (/\.execute\(\)/.test(chain) && !/\.scalars\(\)/.test(chain)) return undefined;
  if (!/^(?:\w+\.)*session\.\w+\(\)(\.(scalars|all|unique|filter|filter_by|order_by|limit|offset|options|join|outerjoin|where|distinct)\(\))*$/.test(chain)) return undefined;
  let source = text;
  if (!body) {
    const arg = /\.(?:scalars|execute)\(\s*(\w+)\s*\)/.exec(text)?.[1];
    const made = arg && fn ? assigned(arg, fn) : undefined;
    if (!made?.length) return undefined;
    source = made.map((n) => n.text).join('\n');
  }
  const models = [...source.matchAll(/\b(?:select|query)\(\s*((?:\w+\.)*[A-Z]\w*)\s*(,|\))/g)];
  if (models.length !== 1 || models[0][2] === ',' || /load_only|with_entities|defer\(|lazyload|contains_eager|options\(\s*(\*|[a-z_]\w*\s*[,)])/.test(source)) return undefined;
  const loaded = [...source.matchAll(/\b(?:joinedload|selectinload|subqueryload|immediateload|raiseload|noload)\(\s*([\w.]+)\s*\)((?:\s*\.\s*(?:joinedload|selectinload|subqueryload)\(\s*[\w.]+\s*\))*)/g)]
    .map((m) => [m[1], ...[...m[2].matchAll(/\(\s*([\w.]+)/g)].map((x) => x[1])].map((x) => x.split('.').pop()!).join('__'));
  return { model: models[0][1].split('.').pop()!, orm: 'sqlalchemy', loaded };
}

/** Prefetch("votes", queryset=Vote.objects.select_related("actor")) also loads votes__actor; a queryset we can't read may load anything. */
function inPrefetch(call: TSNode, name: string): string[] {
  const args = call.childForFieldName('arguments')?.namedChildren ?? [];
  const qs = args.find((a) => a.type === 'keyword_argument' && a.childForFieldName('name')?.text === 'queryset')?.childForFieldName('value') ?? args.slice(1).find((a) => a.type !== 'keyword_argument');
  if (!qs) return [];
  const inner = /\.\w*objects\b/.test(qs.text) ? eagerNames(qs) : undefined;
  return inner ? inner.map((n) => `${name}__${n}`) : [`${name}__*`];
}

const classOf = (n: TSNode): string | undefined => {
  let p = n.parent;
  while (p && p.type !== 'class_definition') p = p.parent;
  return p?.childForFieldName('name')?.text;
};

/** Names in select_related()/prefetch_related(); undefined when they are chosen somewhere else. */
function eagerNames(chain: TSNode): string[] | undefined {
  const out: string[] = [];
  let n: TSNode | null = chain;
  while (n) {
    if (n.type === 'call') {
      const f: TSNode | null = n.childForFieldName('function');
      if (/^(select|prefetch)_related$/.test(f?.childForFieldName('attribute')?.text ?? '')) {
        const args = (n.childForFieldName('arguments')?.namedChildren ?? []).filter((a) => a.type !== 'comment');
        if (!args.length) return undefined;
        for (const a of args) {
          const s = a.type === 'string' ? a.text : a.type === 'call' && /(^|\.)Prefetch$/.test(a.childForFieldName('function')?.text ?? '') ? a.childForFieldName('arguments')?.namedChildren[0]?.text : undefined;
          if (!s || !/^["']/.test(s)) return undefined;
          out.push(s.replace(/["']/g, ''), ...(a.type === 'call' ? inPrefetch(a, s.replace(/["']/g, '')) : []));
        }
      }
      n = f;
    } else if (n.type === 'attribute') n = n.childForFieldName('object');
    else if (n.type === 'subscript') n = n.childForFieldName('value');
    else if (n.type === 'parenthesized_expression') n = n.namedChildren[0] ?? null;
    else break;
  }
  return out;
}

/** Every value assigned to each name of a function; null when one is set in a way we can't read. */
type Values = Map<string, TSNode[] | null>;
let cache: { key: string; values: Values }[] = [];
function valuesIn(fn: TSNode): Values {
  const key = `${fn.startIndex}:${fn.endIndex}`;
  const hit = cache.find((c) => c.key === key);
  if (hit) return hit.values;
  const values: Values = new Map();
  for (const p of paramNames(fn)) values.set(p, null);
  const unknown = (n: TSNode) => { for (const m of n.text.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) values.set(m[0], null); };
  const stack = [...(fn.childForFieldName('body')?.namedChildren ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === 'function_definition' || n.type === 'class_definition') continue;
    if (n.type === 'assignment' || n.type === 'augmented_assignment' || n.type === 'for_statement') {
      const left = n.childForFieldName('left');
      const right = n.childForFieldName('right');
      if (left?.type === 'identifier' && n.type === 'assignment') {
        if (right && values.get(left.text) !== null) values.set(left.text, [...(values.get(left.text) ?? []), right]);
      } else if (left && left.type !== 'attribute' && left.type !== 'subscript') unknown(left);
    }
    if (n.type === 'as_pattern' || n.type === 'named_expression') { const t = n.namedChildren[n.type === 'as_pattern' ? n.namedChildCount - 1 : 0]; if (t) unknown(t); }
    stack.push(...n.namedChildren);
  }
  cache.unshift({ key, values });
  if (cache.length > 8) cache.pop();
  return values;
}
const assigned = (name: string, fn: TSNode): TSNode[] => valuesIn(fn).get(name) ?? [];

function variable(name: string, fn: TSNode, depth: number): Rows | undefined {
  const values = assigned(name, fn);
  if (!values.length || new RegExp(`prefetch_related_objects\\(\\s*${name}\\b`).test(fn.childForFieldName('body')?.text ?? '')) return undefined;
  // qs = qs.filter(...) builds on the others
  const first = values.filter((v) => !new RegExp(`^[(\\s]*${name}\\b`).test(v.text));
  const own = values.filter((v) => !first.includes(v));
  if (!first.length) return undefined;
  let out: Rows | undefined;
  for (const v of first) {
    const r = rowsOf(v, fn, depth + 1);
    if (!r || (out && (out.model !== r.model || out.orm !== r.orm))) return undefined;
    out = out ? { ...out, loaded: [...out.loaded, ...r.loaded] } : { ...r, loaded: [...r.loaded] };
  }
  for (const v of own) {
    const methods = [...chainOf(unwrap(v).text).matchAll(/\.(\w+)/g)].map((m) => m[1]);
    const more = eagerNames(unwrap(v));
    if (!more || (out!.orm === 'django' && !methods.every((m) => PLAIN_QS.test(m))) || (out!.orm === 'sqlalchemy' && /load\(/.test(v.text))) return undefined;
    out!.loaded.push(...more);
  }
  return out;
}

const functionOf = (n: TSNode): TSNode | null => {
  let p = n.parent;
  while (p && p.type !== 'function_definition') p = p.parent;
  return p;
};

/** `name.attr` reads that run every time the function does: not in a branch, a nested function or a write. */
function certainReads(fn: TSNode, name: string): string[] {
  const out = new Set<string>();
  const stack = [fn.childForFieldName('body')!];
  while (stack.length) {
    const n = stack.pop()!;
    if (/^(function_definition|class_definition|lambda|except_clause|comment)$/.test(n.type)) continue;
    if (/^(if_statement|while_statement)$/.test(n.type)) { stack.push(n.childForFieldName('condition')!); continue; }
    if (n.type === 'conditional_expression') { if (n.namedChildren[1]) stack.push(n.namedChildren[1]); continue; }
    if (n.type === 'boolean_operator') { stack.push(n.childForFieldName('left')!); continue; }
    if (n.type === 'assignment') {
      const l = n.childForFieldName('left');
      if (l?.text === name) return [];
      const r = n.childForFieldName('right');
      if (r) stack.push(r);
      continue;
    }
    if (n.type === 'block') {
      // after `if cached: return ...` the rest may not run
      for (const c of n.namedChildren) {
        stack.push(c);
        if (c.type === 'if_statement' && /\b(return|raise|continue)\b/.test(c.childForFieldName('consequence')?.text ?? '')) break;
      }
      continue;
    }
    if (n.type === 'attribute' && n.childForFieldName('object')?.type === 'identifier' && n.childForFieldName('object')!.text === name) {
      out.add(n.childForFieldName('attribute')!.text);
      continue;
    }
    stack.push(...n.namedChildren);
  }
  return [...out];
}

const paramNames = (fn: TSNode): string[] => (fn.childForFieldName('parameters')?.namedChildren ?? []).map((c) => /^\w+/.exec(c.text)?.[0] ?? '');

export function collectModels(cls: TSNode): ModelNode | undefined {
  const rels: Record<string, OrmId> = Object.create(null);
  const many: string[] = [];
  let any = false;
  const managers: string[] = [];
  const to: NonNullable<ModelNode['to']> = Object.create(null);
  const via: Record<string, string[]> = Object.create(null);
  for (const s of cls.childForFieldName('body')?.namedChildren ?? []) {
    const fn = s.type === 'decorated_definition' ? s.childForFieldName('definition') : s;
    if (fn?.type === 'function_definition') {
      if (/@(classmethod|staticmethod)\b/.test(s.text.slice(0, 60)) || paramNames(fn)[0] !== 'self') continue;
      const reads = certainReads(fn, 'self');
      if (reads.length) via[fn.childForFieldName('name')!.text] = reads;
      continue;
    }
    const a = s.type === 'expression_statement' ? s.namedChildren[0] : null;
    const name = a?.type === 'assignment' ? a.childForFieldName('left') : null;
    const value = a?.type === 'assignment' ? a.childForFieldName('right')?.text ?? '' : '';
    // organization_id = HybridCloudForeignKey(...): a number, not an object
    if (name?.type !== 'identifier' || name.text.endsWith('_id')) continue;
    const orm = DJANGO_FK.test(value) ? 'django' : SQLA_REL.test(value) && !/\blazy\s*=\s*["'](?!select["']|True)|viewonly_cache/.test(value) ? 'sqlalchemy' : undefined;
    if (/objects$/.test(name.text)) {
      const m = /^(?:\w+\.)*([A-Z]\w*)(?:\.from_queryset\(\s*(\w+)|\.as_manager)?\(?/.exec(value);
      if (m) managers.push(m[1], ...(m[2] ? [m[2]] : []));
    }
    if (orm) {
      rels[name.text] = orm;
      any = true;
      const target = /^[\w.]+(?:\[[^\]]*\])?\(\s*(?:to\s*=\s*)?["']?([\w.]+)/.exec(value)?.[1];
      if (target) to[name.text] = { model: target.split('.').pop()!, ...(/related_name\s*=\s*["'](\w+)["']/.test(value) ? { back: /related_name\s*=\s*["'](\w+)["']/.exec(value)![1] } : {}) };
    }
    if (/^(?:\w+\.)*ManyToManyField\(/.test(value)) { many.push(name.text); any = true; }
  }
  const bases = (cls.childForFieldName('superclasses')?.namedChildren ?? []).filter((c) => c.type === 'identifier' || c.type === 'attribute').map((c) => c.text);
  return any || bases.length || managers.length ? { bases, rels, ...(Object.keys(to).length ? { to } : {}), ...(Object.keys(via).length ? { via } : {}), ...(managers.length ? { managers } : {}), ...(many.length ? { many } : {}) } : undefined;
}

/** `row.attr` reads in loops and comprehensions over rows of a known model. */
export function collectRelationReads(root: TSNode, g: FileGraph, src: string, suppressed: (line: number) => boolean): void {
  cache = [];
  const lines = src.split('\n');
  const snippet = (line: number) => lines[line - 1].trim().slice(0, 160);
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    stack.push(...n.namedChildren);
    if (n.type === 'function_definition' && isTopLevel(n)) {
      const returns = /objects|session|\.(all|filter)\(/.test(n.text) ? returnedRows(n) : undefined;
      if (returns) rowFunction(g, n).returns = returns;
      const params = paramNames(n);
      const reads: Record<string, string[]> = Object.create(null);
      for (const p of params) { const r = p ? certainReads(n, p) : []; if (r.length) reads[p] = r; }
      if (Object.keys(reads).length) g.paramReads![n.childForFieldName('name')!.text] = { params, reads };
    }
    // a helper that returns Prefetch("votes", queryset=...)
    if (n.type === 'call' && /(^|\.)Prefetch$/.test(n.childForFieldName('function')?.text ?? '')) {
      const name = /^\(\s*["']([a-z_]\w*)["']/.exec(n.childForFieldName('arguments')?.text ?? '')?.[1];
      if (name) g.eager!.push(`${name}__*`);
    }
    if (n.type === 'call' && /^(select|prefetch)_related$/.test(n.childForFieldName('function')?.childForFieldName('attribute')?.text ?? '')) {
      for (const m of (n.childForFieldName('arguments')?.text ?? '').matchAll(/(Prefetch\(\s*)?["']([a-z_]\w*)["']/g)) g.eager!.push(m[1] ? `${m[2]}__*` : m[2]);
    }
    if (n.type === 'function_definition' && LOADS.test(src)) {
      const name = n.childForFieldName('name')!.text;
      if (LOADS.test(n.childForFieldName('body')?.text ?? '')) {
        if (name !== 'get_queryset') g.loaders!.push(name);
        else {
          let p = n.parent;
          while (p && p.type !== 'class_definition') p = p.parent;
          if (p) g.managers![p.childForFieldName('name')!.text] = true;
        }
      }
    }
    if (n.type === 'class_definition') {
      const name = n.childForFieldName('name')?.text;
      // what `row.x` can be when it loads something: a relation, its reverse name, or a property
      if (name) g.lazyNames!.push(name.toLowerCase());
      for (const c of n.childForFieldName('body')?.namedChildren ?? []) {
        const d = c.type === 'decorated_definition' ? c.childForFieldName('definition') : null;
        if (d?.type === 'function_definition') g.lazyNames!.push(d.childForFieldName('name')!.text);
        const a = c.type === 'expression_statement' && c.namedChildren[0]?.type === 'assignment' ? c.namedChildren[0] : null;
        const made = a?.childForFieldName('right')?.text ?? '';
        if (!/(Key|Field|relationship|Rel|backref|association_proxy|Relation|Descriptor)\w*\(/.test(made.slice(0, 80))) continue;
        g.lazyNames!.push(a!.childForFieldName('left')!.text.replace(/\W.*$/s, ''));
        for (const r of made.matchAll(/\b(?:related_name|backref|back_populates)\s*=\s*(?:\w+\()?["'](\w+)["']/g)) g.lazyNames!.push(r[1]);
      }
      const m = collectModels(n);
      if (name && m) g.models![name] = m;
      continue;
    }
    const clause = n.type === 'for_statement' || n.type === 'for_in_clause' ? n : null;
    if (n.type === 'call' && n.childForFieldName('function')?.type === 'identifier' && !/^(list|sorted|tuple|set|len|str|print|isinstance|enumerate|zip|bool|next|iter|any|all|sum|max|min|reversed)$/.test(n.childForFieldName('function')!.text) && !/^[A-Z]/.test(n.childForFieldName('function')!.text)) {
      (n.childForFieldName('arguments')?.namedChildren ?? []).forEach((a, i) => {
        const value = a.type === 'keyword_argument' ? a.childForFieldName('value')! : a;
        if (value.type !== 'identifier' && value.type !== 'call') return;
        const rows = rowsOf(value, functionOf(n));
        const line = n.startPosition.row + 1;
        if (rows && !rows.model.startsWith('@fn:') && !suppressed(line)) g.passed!.push({ rows, fn: n.childForFieldName('function')!.text, at: a.type === 'keyword_argument' ? a.childForFieldName('name')!.text : i, line, column: n.startPosition.column + 1, snippet: snippet(line) });
      });
    }
    if (!clause) continue;
    const right = clause.childForFieldName('right');
    let left = clause.childForFieldName('left');
    if (!right || !left) continue;
    if (/^enumerate\(/.test(right.text) && left.namedChildren.length === 2) left = left.namedChildren[1];
    if (left.type !== 'identifier') continue;
    const fn = functionOf(n);
    const rows = rowsOf(right, fn);
    // for x in param: what it reads depends on the rows the caller passes
    const param = !rows && right.type === 'identifier' && fn && isTopLevel(fn) && paramNames(fn).includes(right.text) ? right.text : undefined;
    if (!rows && !param) continue;
    const row = left.text;
    const scope = n.type === 'for_statement' ? n.childForFieldName('body') : n.parent;
    if (!scope) continue;
    const loopLine = (n.type === 'for_statement' ? n : scope).startPosition.row + 1;
    const reads = new Map<string, { path: string[]; at: TSNode }>();
    const written = new Set<string>();
    const passed: { fn: string; at: number | string; node: TSNode }[] = [];
    const inner = [scope];
    while (inner.length) {
      const x = inner.pop()!;
      if (x.type === 'function_definition' || x.type === 'lambda') continue;
      if (x.type === 'assignment') {
        const l = x.childForFieldName('left');
        if (l?.text === row) written.add('*');
        else if (l?.type === 'attribute' && l.childForFieldName('object')?.text === row) {
          written.add(l.childForFieldName('attribute')!.text);
          const r = x.childForFieldName('right');
          if (r) inner.push(r);
          continue;
        }
      }
      if (x.type === 'call' && x.childForFieldName('function')?.type === 'identifier') {
        (x.childForFieldName('arguments')?.namedChildren ?? []).forEach((a, i) => {
          const value = a.type === 'keyword_argument' ? a.childForFieldName('value')! : a;
          if (value.type === 'identifier' && value.text === row) passed.push({ fn: x.childForFieldName('function')!.text, at: a.type === 'keyword_argument' ? a.childForFieldName('name')!.text : i, node: x });
        });
      }
      if (x.type === 'attribute') {
        // row.project.organization: the whole path
        const path: string[] = [];
        let o: TSNode | null = x;
        while (o?.type === 'attribute') { path.unshift(o.childForFieldName('attribute')!.text); o = o.childForFieldName('object'); }
        if (o?.type === 'identifier' && o.text === row) {
          const key = path.slice(0, 4).join('.');
          const at = reads.get(key)?.at;
          if (!at || x.startIndex < at.startIndex) reads.set(key, { path: path.slice(0, 4), at: x });
          continue;
        }
      }
      inner.push(...x.namedChildren);
    }
    if (written.has('*')) continue;
    if (!rows) {
      const f = rowFunction(g, fn!);
      for (const r of reads.values()) if (!written.has(r.path[0])) f.loops.push({ param: param!, path: r.path, line: r.at.startPosition.row + 1 });
      continue;
    }
    const push = (at: TSNode, rest: Pick<RelationRead, 'path' | 'to'>) => {
      const line = at.startPosition.row + 1;
      if (!suppressed(line)) g.reads!.push({ rows, row, line, column: at.startPosition.column + 1, loopLine, snippet: snippet(line), ...rest });
    };
    if (!written.size) for (const p of passed) push(p.node, { path: [], to: { fn: p.fn, at: p.at } });
    for (const r of reads.values()) if (!written.has(r.path[0])) push(r.at, { path: r.path });
  }
  cache = [];
}

const isTopLevel = (fn: TSNode) => fn.parent?.type === 'module' || fn.parent?.parent?.type === 'module';

function rowFunction(g: FileGraph, fn: TSNode): RowFunction {
  return (g.rowFns![fn.childForFieldName('name')!.text] ??= { params: paramNames(fn), loops: [] });
}

/** The rows a function returns, when every `return` gives rows of the same query. */
function returnedRows(fn: TSNode): Rows | undefined {
  let out: Rows | undefined;
  const stack = [fn.childForFieldName('body')!];
  while (stack.length) {
    const n = stack.pop()!;
    if (/^(function_definition|class_definition|lambda)$/.test(n.type)) continue;
    if (n.type === 'yield') return undefined;
    if (n.type === 'return_statement') {
      const v = n.namedChildren[0];
      if (!v || /^(\[\]|None|\{\}|\(\)|[\w.]+\.none\(\))$/.test(v.text)) continue;
      const r = rowsOf(v, fn);
      if (!r || r.model.startsWith('@fn:') || (out && (out.model !== r.model || out.orm !== r.orm))) return undefined;
      out = out ? { ...out, loaded: [...out.loaded, ...r.loaded] } : r;
      continue;
    }
    stack.push(...n.namedChildren);
  }
  return out;
}

type Sym = { g: FileGraph; local: string };
type Lookup = (g: FileGraph, name: string) => Sym | undefined;

/** The ORM when `attr` is a relation of the model, looking through base classes. */
export function relationOf(symbol: Lookup, g: FileGraph, model: string, attr: string, depth = 0): OrmId | undefined {
  const at = symbol(g, model.split('.').pop()!);
  const m = at?.g.models?.[at.local];
  if (!at || !m || depth > 4) return undefined;
  if (m.rels[attr]) return m.rels[attr];
  for (const b of m.bases) {
    const hit = b.split('.').pop() !== at.local ? relationOf(symbol, at.g, b, attr, depth + 1) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

/** Relations that reading `row.attr` loads: the relation itself, or those a property or method always reads. */
function loads(symbol: Lookup, g: FileGraph, model: string, attr: string, orm: OrmId, depth = 0): string[] {
  if (relationOf(symbol, g, model, attr) === orm) return [attr];
  const reads = depth < 3 ? viaOf(symbol, g, model, attr) : undefined;
  return reads ? [...new Set(reads.filter((a) => a !== attr).flatMap((a) => loads(symbol, g, model, a, orm, depth + 1)))] : [];
}

export function viaOf(symbol: Lookup, g: FileGraph, model: string, name: string, depth = 0): string[] | undefined {
  const at = symbol(g, model.split('.').pop()!);
  const m = at?.g.models?.[at.local];
  if (!at || !m || depth > 4) return undefined;
  if (m.via?.[name]) return m.via[name];
  for (const b of m.bases) {
    const hit = b.split('.').pop() !== at.local ? viaOf(symbol, at.g, b, name, depth + 1) : undefined;
    if (hit) return hit;
  }
  return undefined;
}

/** Does the default manager of the model load relations on its own? */
export function managerLoads(symbol: Lookup, g: FileGraph, model: string, depth = 0): boolean {
  const at = symbol(g, model.split('.').pop()!);
  const m = at?.g.models?.[at.local];
  if (!at || !m || depth > 4) return false;
  if (m.managers) {
    const loads = (from: FileGraph, name: string, d: number): boolean => {
      const c = symbol(from, name);
      return !!c && d < 4 && (!!c.g.managers?.[c.local] || (c.g.classes[c.local]?.bases ?? []).some((b) => b !== c.local && loads(c.g, b, d + 1)));
    };
    return m.managers.some((x) => loads(at.g, x, 0));
  }
  return m.bases.some((b) => b.split('.').pop() !== at.local && managerLoads(symbol, at.g, b, depth + 1));
}

/** Many-to-many fields of a model and its bases. */
export function manyOf(symbol: Lookup, g: FileGraph, model: string, depth = 0): string[] {
  const at = symbol(g, model.split('.').pop()!);
  const m = at?.g.models?.[at.local];
  if (!at || !m || depth > 4) return [];
  return [...(m.many ?? []), ...m.bases.flatMap((b) => (b.split('.').pop() !== at.local ? manyOf(symbol, at.g, b, depth + 1) : []))];
}

/**
 * Drops guesses that no model supports: `condition.lhs.name` looks like a relation, but when the
 * project's models are known and nothing in them is called `lhs`, it's a plain object.
 */
export function unsupportedGuess(graphs: FileGraph[]): (f: Finding) => boolean {
  const names = new Set(graphs.flatMap((g) => g.lazyNames ?? []));
  const known = graphs.some((g) => Object.values(g.models ?? {}).some((m) => Object.keys(m.rels).length));
  return (f) => {
    if (!known || f.ruleId !== 'QD004' || f.lang !== 'python') return false;
    const rel = f.message.split('`')[1]?.split('.').pop() ?? '';
    return !names.has(rel) && !names.has(rel.replace(/_/g, '')) && !rel.endsWith('_set');
  };
}

/** Finds a model by name from a file, or anywhere in the project when only one class has that name. */
function modelLookup(graphs: FileGraph[], symbol: Lookup): Lookup {
  const byName = new Map<string, Sym | null>();
  for (const g of graphs) for (const [name, m] of Object.entries(g.models ?? {})) if (Object.keys(m.rels).length || m.managers) byName.set(name, byName.has(name) ? null : { g, local: name });
  return (g, name) => symbol(g, name) ?? byName.get(name) ?? undefined;
}

export function linkRelations(graphs: FileGraph[], plain: Lookup): Finding[] {
  const rule = RULE_MAP.get('QD004')!;
  const symbol = modelLookup(graphs, plain);
  const all = graphs.flatMap((g) => Object.entries(g.models ?? {}).map(([name, m]) => ({ g, name, m })));
  const unique = new Map<string, { g: FileGraph; model: string; fk?: string } | null>();
  const index = (key: string, v: { g: FileGraph; model: string; fk?: string }) => unique.set(key, unique.has(key) ? null : v);
  for (const { g, name, m } of all) {
    for (const x of m.managers ?? []) index(`self:${x}`, { g, model: name });
    for (const [fk, t] of Object.entries(m.to ?? {})) if (m.rels[fk] === 'django') index(`rel:${t.back ?? `${name.toLowerCase()}_set`}`, { g, model: name, fk });
  }
  // everything any queryset in the project loads: a plain parent.children.all() may come from one of them
  const eager = graphs.flatMap((g) => g.eager ?? []);

  interface At { g: FileGraph; model: string; loaded: string[]; skip?: string; orm: OrmId }
  const resolveRows = (g: FileGraph, r: Rows, depth = 0): At | undefined => {
    const [kind, name] = r.model.startsWith('@') ? r.model.slice(1).split(':') : ['', r.model];
    if (!kind) return { g, model: name, loaded: r.loaded, orm: r.orm };
    if (kind === 'fn') {
      const at = depth < 2 ? plain(g, name) : undefined;
      const made = at?.g.rowFns?.[at.local]?.returns;
      const from = made && resolveRows(at!.g, made, depth + 1);
      return from && { ...from, loaded: [...from.loaded, ...r.loaded] };
    }
    const hit = unique.get(`${kind}:${name}`);
    if (!hit) return undefined;
    // rows of project.issues.all() know their project already
    const loaded = kind === 'rel' && r.cached ? [...r.loaded, ...eager.filter((e) => e.split('__').includes(name)).map((e) => e.slice(e.indexOf(name) + name.length + 2)).filter(Boolean)] : r.loaded;
    return { g: hit.g, model: hit.model, loaded, orm: 'django', ...(kind === 'rel' ? { skip: hit.fk } : {}) };
  };
  const has = (loaded: string[], path: string) => loaded.some((l) => l === path || l.startsWith(`${path}__`) || l === '*' || (l.endsWith('__*') && path.startsWith(l.slice(0, -1))));

  /** The first relation on the path that the query doesn't load, and what reads it when that isn't the path itself. */
  const missing = (at: At, path: string[]): { rel: string; via?: string }[] => {
    let { g, model } = at;
    let prefix = '';
    for (const attr of path) {
      if (relationOf(symbol, g, model, attr) !== at.orm) {
        return loads(symbol, g, model, attr, at.orm).filter((rel) => !has(at.loaded, prefix + rel) && prefix + rel !== at.skip).map((rel) => ({ rel: prefix + rel, via: attr }));
      }
      if (managerLoads(symbol, g, model)) return [];
      const rel = prefix + attr;
      if (rel === at.skip) return [];
      if (!has(at.loaded, rel)) return [{ rel }];
      const next = target(symbol, g, model, attr);
      if (!next) return [];
      ({ g, model } = next);
      prefix = `${rel}__`;
    }
    return [];
  };

  const out: Finding[] = [];
  const seen = new Set<string>();
  const report = (g: FileGraph, at: At, rel: string, o: { line: number; column: number; snippet: string; row: string; where: string; how: string; key: string }) => {
    const key = `${g.file}:${o.key}:${rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    const dotted = rel.replace(/__/g, '.');
    out.push({
      ruleId: rule.id, title: rule.title, severity: rule.severity, db: 'sql', lang: g.lang, file: g.file, line: o.line, column: o.column, snippet: o.snippet,
      message: `\`${o.row}.${dotted}\` is lazy-loaded for every row of \`${at.model}\` (${o.where}): one extra query per row.${o.how}${at.loaded.length ? ' The query loads other relations, but not this one.' : ''}`,
      fix: at.orm === 'django'
        ? `Add .select_related("${rel}") to the ${at.model} query.${o.how || rel.includes('__') ? '' : ` If you only need the id, read \`${o.row}.${rel}_id\`.`}`
        : `Add .options(joinedload(${at.model}.${dotted})) to the query, or selectinload() for a collection.`,
      confidence: o.how ? 'medium' : 'high', fingerprint: digest(`${rule.id}|${g.file}|${at.model}|${o.row}.${dotted}`).slice(0, 16),
    });
  };
  for (const g of graphs) {
    for (const r of g.reads ?? []) {
      const at = resolveRows(g, r.rows);
      if (!at || managerLoads(symbol, at.g, at.model)) continue;
      let paths = [r.path];
      if (r.to) {
        const s = plain(g, r.to.fn);
        const fn = s?.g.paramReads?.[s.local];
        paths = (fn ? fn.reads[typeof r.to.at === 'number' ? fn.params[r.to.at] : r.to.at] ?? [] : []).map((a) => [a]);
      }
      for (const m of paths.flatMap((p) => missing(at, p))) {
        const how = r.to ? ` \`${r.to.fn}()\` reads it.` : m.via ? ` \`${r.row}.${r.path.slice(0, r.path.indexOf(m.via) + 1).join('.')}\` reads it.` : '';
        report(g, at, m.rel, { ...r, where: `loop at line ${r.loopLine}`, how, key: `${r.loopLine}:${r.row}` });
      }
    }
    for (const p of g.passed ?? []) {
      const s = plain(g, p.fn);
      const fn = s?.g.rowFns?.[s.local];
      if (!fn?.loops.length) continue;
      const at = resolveRows(g, p.rows);
      if (!at || managerLoads(symbol, at.g, at.model)) continue;
      const param = typeof p.at === 'number' ? fn.params[p.at] : p.at;
      for (const l of fn.loops) {
        if (l.param !== param) continue;
        for (const m of missing(at, l.path)) report(g, at, m.rel, { ...p, row: 'row', where: `loop in \`${p.fn}()\`, ${s!.g.file}:${l.line}`, how: '', key: `${p.line}:${p.fn}` });
      }
    }
  }
  return out;
}

/** The model a relation points to. */
function target(symbol: Lookup, g: FileGraph, model: string, attr: string, depth = 0): { g: FileGraph; model: string } | undefined {
  const at = symbol(g, model.split('.').pop()!);
  const m = at?.g.models?.[at.local];
  if (!at || !m || depth > 4) return undefined;
  const t = m.to?.[attr];
  if (t) return { g: at.g, model: t.model === 'self' ? at.local : t.model };
  for (const b of m.bases) {
    const hit = b.split('.').pop() !== at.local ? target(symbol, at.g, b, attr, depth + 1) : undefined;
    if (hit) return hit;
  }
  return undefined;
}
