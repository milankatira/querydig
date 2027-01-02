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
export interface ModelNode { bases: string[]; rels: Record<string, OrmId>; many?: string[]; /** class of `objects` */ manager?: string; /** properties and methods, with the attributes of `self` they always read */ via?: Record<string, string[]> }
/** `row.attr` in a loop over rows of `model`, with the relations the query loads. */
export interface RelationRead { model: string; orm: OrmId; attr: string; row: string; line: number; column: number; loopLine: number; snippet: string; loaded: string[]; /** the row is passed to this function: `notify(row)` */ to?: { fn: string; at: number | string } }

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

interface Rows { model: string; orm: OrmId; loaded: string[] }

/** The model and loaded relations of a query expression, or undefined when it isn't certain. */
export function rowsOf(expr: TSNode, fn: TSNode | null, depth = 0): Rows | undefined {
  const e = unwrap(expr);
  if (depth > 5) return undefined;
  if (e.type === 'identifier') return fn ? variable(e.text, fn, depth) : undefined;
  const text = e.text;
  const chain = chainOf(text);

  const dj = /^(?:\w+\.)*?([A-Z]\w*)\.objects((?:\.\w+\(\)|\[\])*)$/.exec(chain);
  const on = dj || /^session\b/.test(chain) ? undefined : /^([a-z_]\w*)((?:\.\w+\(\)|\[\])+)$/.exec(chain);
  if (dj || on) {
    const methods = [...(dj ?? on)![2].matchAll(/\.(\w+)/g)].map((m) => m[1]);
    if (!methods.every((m) => PLAIN_QS.test(m))) return undefined;
    if (!dj && !fn) return undefined;
    const from = dj ? { model: dj[1], orm: 'django' as const, loaded: [] } : variable(on![1], fn!, depth + 1);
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
  const loaded = [...source.matchAll(/\b(?:joinedload|selectinload|subqueryload|immediateload|raiseload|noload)\(\s*([\w.]+)/g)].map((m) => m[1].split('.').pop()!);
  return { model: models[0][1].split('.').pop()!, orm: 'sqlalchemy', loaded };
}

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
          out.push(s.replace(/["']/g, '').split('__')[0]);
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

/** Every value assigned to a name in the function; empty when it's also set in a way we can't read. */
function assigned(name: string, fn: TSNode): TSNode[] {
  const out: TSNode[] = [];
  const stack = [...(fn.childForFieldName('body')?.namedChildren ?? [])];
  if (new RegExp(`\\b${name}\\b`).test(fn.childForFieldName('parameters')?.text ?? '')) return [];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === 'function_definition' || n.type === 'class_definition') continue;
    const left = n.type === 'assignment' || n.type === 'augmented_assignment' || n.type === 'for_statement' ? n.childForFieldName('left') : null;
    if (left && new RegExp(`(^|[^\\w.])${name}($|[^\\w.(\\[])`).test(left.text)) {
      const right = n.type === 'assignment' && left.type === 'identifier' ? n.childForFieldName('right') : null;
      if (!right) return [];
      out.push(right);
    }
    if (n.type === 'as_pattern' && n.text.endsWith(` ${name}`)) return [];
    stack.push(...n.namedChildren);
  }
  return out;
}

function variable(name: string, fn: TSNode, depth: number): Rows | undefined {
  const text = fn.childForFieldName('body')?.text ?? '';
  if (new RegExp(`prefetch_related_objects\\(\\s*${name}\\b`).test(text)) return undefined;
  const values = assigned(name, fn);
  // qs = qs.filter(...) builds on the others
  const first = values.filter((v) => !new RegExp(`^[(\\s]*${name}\\b`).test(v.text));
  const own = values.filter((v) => !first.includes(v));
  if (!first.length) return undefined;
  let out: Rows | undefined;
  for (const v of first) {
    const r = rowsOf(v, fn, depth + 1);
    if (!r || (out && (out.model !== r.model || out.orm !== r.orm))) return undefined;
    out = out ? { ...out, loaded: [...out.loaded, ...r.loaded] } : r;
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
  let manager: string | undefined;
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
    if (name.text === 'objects') manager = /^(?:\w+\.)*([A-Z]\w*)(?:\.from_queryset)?\(/.exec(value)?.[1];
    if (orm) { rels[name.text] = orm; any = true; }
    if (/^(?:\w+\.)*ManyToManyField\(/.test(value)) { many.push(name.text); any = true; }
  }
  const bases = (cls.childForFieldName('superclasses')?.namedChildren ?? []).filter((c) => c.type === 'identifier' || c.type === 'attribute').map((c) => c.text);
  return any || bases.length || manager ? { bases, rels, ...(Object.keys(via).length ? { via } : {}), ...(manager ? { manager } : {}), ...(many.length ? { many } : {}) } : undefined;
}

/** `row.attr` reads in loops and comprehensions over rows of a known model. */
export function collectRelationReads(root: TSNode, g: FileGraph, src: string, suppressed: (line: number) => boolean): void {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    stack.push(...n.namedChildren);
    if (n.type === 'function_definition' && (n.parent?.type === 'module' || n.parent?.parent?.type === 'module')) {
      const params = paramNames(n);
      const reads: Record<string, string[]> = Object.create(null);
      for (const p of params) { const r = p ? certainReads(n, p) : []; if (r.length) reads[p] = r; }
      if (Object.keys(reads).length) g.paramReads![n.childForFieldName('name')!.text] = { params, reads };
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
    if (!clause || !/objects|session/.test(src)) continue;
    const right = clause.childForFieldName('right');
    let left = clause.childForFieldName('left');
    if (!right || !left) continue;
    if (/^enumerate\(/.test(right.text) && left.namedChildren.length === 2) left = left.namedChildren[1];
    if (left.type !== 'identifier') continue;
    const rows = rowsOf(right, functionOf(n));
    if (!rows) continue;
    const row = left.text;
    const scope = n.type === 'for_statement' ? n.childForFieldName('body') : n.parent;
    if (!scope) continue;
    const loopLine = (n.type === 'for_statement' ? n : scope).startPosition.row + 1;
    const reads = new Map<string, TSNode>();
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
      if (x.type === 'attribute' && x.childForFieldName('object')?.type === 'identifier' && x.childForFieldName('object')!.text === row) {
        const attr = x.childForFieldName('attribute')!.text;
        // .pk and .id are on the row already in Django's foreign keys only as row.rel_id, so they query too
        const at = reads.get(attr);
        if (!at || x.startIndex < at.startIndex) reads.set(attr, x);
        continue;
      }
      inner.push(...x.namedChildren);
    }
    if (written.has('*')) continue;
    for (const p of passed) {
      const line = p.node.startPosition.row + 1;
      if (written.size || suppressed(line)) continue;
      g.reads!.push({ model: rows.model, orm: rows.orm, attr: '', row, line, column: p.node.startPosition.column + 1, loopLine, snippet: src.split('\n', line)[line - 1].trim().slice(0, 160), loaded: rows.loaded, to: { fn: p.fn, at: p.at } });
    }
    for (const [attr, at] of reads) {
      const line = at.startPosition.row + 1;
      if (written.has(attr) || rows.loaded.includes(attr) || suppressed(line)) continue;
      g.reads!.push({ model: rows.model, orm: rows.orm, attr, row, line, column: at.startPosition.column + 1, loopLine, snippet: src.split('\n', line)[line - 1].trim().slice(0, 160), loaded: rows.loaded });
    }
  }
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
  if (m.manager) {
    const loads = (from: FileGraph, name: string, d: number): boolean => {
      const c = symbol(from, name);
      return !!c && d < 4 && (!!c.g.managers?.[c.local] || (c.g.classes[c.local]?.bases ?? []).some((b) => b !== c.local && loads(c.g, b, d + 1)));
    };
    return loads(at.g, m.manager, 0);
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

export function linkRelations(graphs: FileGraph[], symbol: Lookup): Finding[] {
  const rule = RULE_MAP.get('QD004')!;
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const g of graphs) {
    for (const r of g.reads ?? []) {
      if (managerLoads(symbol, g, r.model)) continue;
      let attrs = [r.attr];
      if (r.to) {
        const at = symbol(g, r.to.fn);
        const fn = at?.g.paramReads?.[at.local];
        attrs = fn ? fn.reads[typeof r.to.at === 'number' ? fn.params[r.to.at] : r.to.at] ?? [] : [];
      }
      for (const rel of new Set(attrs.flatMap((a) => loads(symbol, g, r.model, a, r.orm)))) {
        const key = `${g.file}:${r.loopLine}:${r.row}.${rel}`;
        if (r.loaded.includes(rel) || seen.has(key)) continue;
        seen.add(key);
        const how = r.to ? ` \`${r.to.fn}()\` reads it.` : rel !== r.attr ? ` \`${r.row}.${r.attr}\` reads it.` : '';
        out.push({
          ruleId: rule.id, title: rule.title, severity: rule.severity, db: 'sql', lang: g.lang, file: g.file, line: r.line, column: r.column, snippet: r.snippet,
          message: `\`${r.row}.${rel}\` is lazy-loaded for every row of \`${r.model}\` (loop at line ${r.loopLine}): one extra query per row.${how}${r.loaded.length ? ' The query loads other relations, but not this one.' : ''}`,
          fix: r.orm === 'django'
            ? `Add .select_related("${rel}") to the ${r.model} query.${how ? '' : ` If you only need the id, read \`${r.row}.${rel}_id\`.`}`
            : `Add .options(joinedload(${r.model}.${rel})) to the query, or selectinload() for a collection.`,
          confidence: how ? 'medium' : 'high', fingerprint: digest(`${rule.id}|${g.file}|${r.model}|${r.row}.${rel}`).slice(0, 16),
        });
      }
    }
  }
  return out;
}
