import type { FileGraph } from './callgraph.js';
import { digest } from './hash.js';
import { managerLoads, manyOf, relationOf, viaOf } from './relations.js';
import { RULE_MAP } from './rules.js';
import type { TSNode } from './parser.js';
import type { Finding } from './types.js';

/**
 * QD008: a Django REST Framework view returns a list through a serializer that reads related objects,
 * and the queryset doesn't load them. The serializer and the view are usually in different files, so
 * both are collected per file and joined when the call graph is linked.
 */

/** A related object the serializer reads for every row: a nested serializer, or `source="owner.name"`. */
export interface SerializerField { rel: string; line: number; many: boolean; nested?: string; /** read in a method: a relation only if the model says so */ getter?: boolean }
export interface SerializerNode { bases: string[]; fields: SerializerField[]; model?: string; /** Meta.fields, or '__all__' */ names?: string[] | '__all__'; line?: number; declared?: string[] }
/** A queryset serialized as a list. `names` are the relations it loads or mentions. */
export interface SerializedList { serializer: string; line: number; column: number; model?: string; names: string[]; snippet: string; base?: string; /** the queryset starts as helper() */ helper?: string; /** functions the queryset goes through */ calls: string[] }

const SERIALIZER = /Serializer$/;
const PLAIN = /^(serializers\.)?(Serializer|ListSerializer|BaseSerializer)$/;
const LIST_VIEW = /(ViewSet|ListAPIView|ListCreateAPIView|ListModelMixin|ListMixin)$/;

const lastName = (s: string) => s.split('.').pop()!;

function assignments(body: TSNode | null): { name: string; value: TSNode; node: TSNode }[] {
  const out: { name: string; value: TSNode; node: TSNode }[] = [];
  for (const s of body?.namedChildren ?? []) {
    const a = s.type === 'expression_statement' ? s.namedChildren[0] : null;
    const left = a?.type === 'assignment' ? a.childForFieldName('left') : null;
    const value = a?.type === 'assignment' ? a.childForFieldName('right') : null;
    if (left?.type === 'identifier' && value) out.push({ name: left.text, value, node: a! });
  }
  return out;
}

function keyword(call: TSNode, name: string): TSNode | undefined {
  const k = call.childForFieldName('arguments')?.namedChildren.find((c) => c.type === 'keyword_argument' && c.childForFieldName('name')?.text === name);
  return k?.childForFieldName('value') ?? undefined;
}

/** Relations named in a queryset, or null when it can't be read from the code. */
export function loadedNames(text: string, helper = false): string[] | null {
  // X.objects..., or a related manager: self.request.event.quotas.all()
  if (!helper && !/\.\w*objects\b|\bself\.request\.\w+(\.\w+)+\.(all|filter|exclude|select_related|prefetch_related|order_by)\(/.test(text)) return null;
  // other result shapes, one object, or relations chosen somewhere else
  if (/\.(values|values_list|raw|only|defer|dates|union|get|first|last|none|create|bulk_create|get_or_create)\(/.test(text) || /\.select_related\(\s*\)/.test(text)) return null;
  for (const m of text.matchAll(/\.(?:select_related|prefetch_related)\(([^()]*(?:\([^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*\)[^()]*)*)\)/g)) {
    const rest = m[1].replace(/#[^\n]*/g, '').replace(/"[^"\n]*"|'[^'\n]*'/g, '""');
    // every argument is a string or a Prefetch(...); anything else names relations we can't see
    if (/\*/.test(rest) || !/^\s*((""|(\w+\.)?Prefetch\([\s\S]*)\s*(,|$)\s*)*$/.test(rest)) return null;
  }
  const names = new Set<string>();
  for (const m of text.matchAll(/["']([a-z_]\w*)["']/g)) for (const p of m[1].split('__')) names.add(p);
  return [...names];
}

/** The queryset a name or expression stands for: its own text plus every assignment to it in the function. */
function querysetText(expr: TSNode, fn: TSNode | null, depth = 0): string | null {
  if (expr.type !== 'identifier') {
    const root = /^\s*\(?\s*(\w+)\s*\./.exec(expr.text)?.[1];
    if (/\.objects\b/.test(expr.text) || !root || depth > 3 || !fn) return expr.text;
    const more = querysetText({ type: 'identifier', text: root } as TSNode, fn, depth + 1);
    return more === null ? null : `${more}\n${expr.text}`;
  }
  if (!fn) return null;
  const name = expr.text;
  const parts: string[] = [];
  let unknown = false;
  const stack = [...(fn.childForFieldName('body')?.namedChildren ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === 'function_definition' || n.type === 'class_definition') continue;
    if (n.type === 'assignment' && n.childForFieldName('left')?.text === name) {
      const v = n.childForFieldName('right')?.text ?? '';
      parts.push(v);
      // X.objects..., or building on itself: qs = qs.filter(...)
      if (!/^\(?\s*[\w.]*\.objects\b/.test(v) && !new RegExp(`^\\(?\\s*${name}\\s*\\.`).test(v)) unknown = true;
      continue;
    }
    stack.push(...n.namedChildren);
  }
  return parts.length && !unknown ? parts.join('\n') : null;
}

const functionOf = (n: TSNode): TSNode | null => {
  let p = n.parent;
  while (p && p.type !== 'function_definition') p = p.parent;
  return p;
};

/** Fills `serializers` and `lists` of the graph of a Python file. */
export function collectDrf(root: TSNode, g: FileGraph, src: string, suppressed: (line: number) => boolean): void {
  if (!/[sS]erializer|self\.model\.objects/.test(src)) return;
  const snippet = (n: TSNode) => src.slice(n.startIndex, n.startIndex + 160).split('\n')[0];
  const add = (serializer: string, at: TSNode, text: string | null, base?: string, helper?: string) => {
    const names = text === null ? null : loadedNames(text, !!helper);
    const line = at.startPosition.row + 1;
    if (!names || suppressed(line)) return;
    g.lists!.push({ serializer, line, column: at.startPosition.column + 1, model: /([A-Z]\w*)\.\w*objects\b/.exec(text!)?.[1], names, calls: [...new Set([...text!.matchAll(/\b(\w+)\(/g)].map((m) => m[1]))], snippet: snippet(at), ...(base ? { base } : {}), ...(helper ? { helper } : {}) });
  };
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    stack.push(...n.namedChildren);
    if (n.type === 'class_definition') {
      const name = n.childForFieldName('name')?.text ?? '';
      const bases = (n.childForFieldName('superclasses')?.namedChildren ?? []).filter((c) => c.type === 'identifier' || c.type === 'attribute').map((c) => c.text);
      const body = n.childForFieldName('body');
      if (SERIALIZER.test(name)) {
        const fields: SerializerField[] = [];
        for (const a of assignments(body)) {
          if (a.value.type !== 'call' || /\bwrite_only\s*=\s*True/.test(a.value.text)) continue;
          const type = a.value.childForFieldName('function')?.text ?? '';
          const source = keyword(a.value, 'source')?.text.replace(/^["']|["']$/g, '');
          const line = a.node.startPosition.row + 1;
          if (source === '*') continue;
          const nested = SERIALIZER.test(type) && !PLAIN.test(type) ? type : undefined;
          if (nested) fields.push({ rel: (source ?? a.name).split('.')[0], line, many: keyword(a.value, 'many')?.text === 'True', nested });
          else if (source?.includes('.')) fields.push({ rel: source.split('.')[0], line, many: false });
        }
        g.serializers![name] = { bases, fields: [...fields, ...getterReads(body, fields)], ...meta(body), line: n.startPosition.row + 1, declared: assignments(body).map((a) => a.name) };
      } else if (bases.some((b) => LIST_VIEW.test(b))) {
        const own = assignments(body);
        // a shared base view: `def get_queryset(self): return self.model.objects.all()`
        const shared = (body?.namedChildren ?? []).find((c) => c.type === 'function_definition' && c.childForFieldName('name')?.text === 'get_queryset')?.childForFieldName('body')?.text ?? '';
        if (/\bself\.model\.objects\b/.test(shared) && !/select_related|prefetch_related/.test(shared)) g.modelViews![name] = true;
        const s = own.find((a) => a.name === 'serializer_class')?.value;
        if (!s || !SERIALIZER.test(s.text)) continue;
        const attr = own.find((a) => a.name === 'queryset');
        const methods = (body?.namedChildren ?? []).map((c) => (c.type === 'decorated_definition' ? c.childForFieldName('definition') ?? c : c)).filter((c) => c.type === 'function_definition');
        const method = (m: string) => methods.find((c) => c.childForFieldName('name')?.text === m);
        // the view builds its list, or picks its serializer, by hand
        const list = method('list')?.childForFieldName('body')?.text;
        const usual = !list || (/self\.get_queryset\(\)|super\(\)\.list\(/.test(list) && !/select_related|prefetch_related|\.values(_list)?\(/.test(list) && /get_serializer\(|super\(\)\.list\(/.test(list));
        if (!usual || method('get_serializer_class') || method('filter_queryset')) continue;
        const get = method('get_queryset');
        // safely_get_queryset(self, queryset) and other hooks of a shared base class
        const hooks = methods.filter((c) => c !== get && /queryset/i.test(c.childForFieldName('name')?.text ?? '')).map((c) => `\n${c.childForFieldName('body')?.text ?? ''}`).join('');
        if (!get) {
          if (attr) add(s.text, attr.node, attr.value.text + hooks);
          continue;
        }
        const text = get.childForFieldName('body')?.text ?? '';
        const inherits = /super\(\)|self\.queryset/.test(text);
        const model = own.find((a) => a.name === 'model')?.value.text;
        const base = inherits && !attr && model && /^[\w.]+$/.test(model) ? bases.find((b) => LIST_VIEW.test(b)) : undefined;
        if (inherits && !attr && !base) continue;
        // a helper we can't follow may load the relations
        if (/\b(?!super\b|Q\b|F\b|Prefetch\b|Count\b|Exists\b|OuterRef\b|Subquery\b|Value\b|Case\b|When\b|Coalesce\b|Max\b|Min\b|Sum\b|str\b|int\b|len\b|getattr\b|isinstance\b|list\b|set\b)(?<!\.)[a-zA-Z_]\w*\([^)]*\b(qs|queryset|query_set)\b/.test(text)) continue;
        // return get_authorized_products("view").distinct()
        const helper = !inherits && !/\.\w*objects\b/.test(text) ? /^(?:(?:"""[\s\S]*?"""|#[^\n]*)\s*)*return\s*\(?\s*([a-z_]\w*)\(/.exec(text)?.[1] : undefined;
        add(s.text, attr && inherits ? attr.node : get, (inherits ? `${attr ? attr.value.text : `${model}.objects`}\n${text}` : text) + hooks, base, helper);
      }
    } else if (n.type === 'call' && keyword(n, 'many')?.text === 'True') {
      const type = n.childForFieldName('function')?.text ?? '';
      if (!SERIALIZER.test(type) || keyword(n, 'data') || keyword(n, 'fields') || keyword(n, 'expand')) continue;
      const first = n.childForFieldName('arguments')?.namedChildren.find((c) => c.type !== 'comment');
      const value = first?.type === 'keyword_argument' ? (first.childForFieldName('name')?.text === 'instance' ? first.childForFieldName('value') : null) : first;
      if (value) add(type, n, querysetText(value, functionOf(n)));
    }
  }
}

/** `model` and `fields` of `class Meta`. */
function meta(body: TSNode | null): Pick<SerializerNode, 'model' | 'names'> {
  const m = (body?.namedChildren ?? []).find((c) => c.type === 'class_definition' && c.childForFieldName('name')?.text === 'Meta');
  const own = assignments(m?.childForFieldName('body') ?? null);
  const model = own.find((a) => a.name === 'model')?.value.text;
  const fields = own.find((a) => a.name === 'fields')?.value;
  const text = fields?.text ?? '';
  const names = /^["']__all__["']$/.test(text) ? '__all__' as const
    : fields && /^(list|tuple)$/.test(fields.type) ? fields.namedChildren.filter((c) => c.type === 'string').map((c) => c.text.replace(/["']/g, '')) : undefined;
  return { ...(model && /^[\w.]+$/.test(model) ? { model } : {}), ...(names ? { names } : {}) };
}

/** `obj.owner` and `obj.tags.all()` in get_*() and to_representation() of a serializer. */
function getterReads(body: TSNode | null, known: SerializerField[]): SerializerField[] {
  const out: SerializerField[] = [];
  const names = new Set(assignments(body).filter((a) => /SerializerMethodField\(/.test(a.value.text)).map((a) => `get_${a.name}`));
  for (const c of body?.namedChildren ?? []) {
    const fn = c.type === 'decorated_definition' ? c.childForFieldName('definition') : c;
    const name = fn?.type === 'function_definition' ? fn.childForFieldName('name')!.text : '';
    if (!names.has(name) && name !== 'to_representation') continue;
    const obj = /^\w+/.exec(fn!.childForFieldName('parameters')?.namedChildren[1]?.text ?? '')?.[0];
    if (!obj) continue;
    const stack = [fn!.childForFieldName('body')!];
    while (stack.length) {
      const n = stack.pop()!;
      stack.push(...n.namedChildren);
      if (n.type !== 'attribute' || n.childForFieldName('object')?.text !== obj) continue;
      const rel = n.childForFieldName('attribute')!.text;
      const all = n.parent?.type === 'attribute' && n.parent.childForFieldName('attribute')?.text === 'all' && n.parent.parent?.type === 'call';
      if (known.some((f) => f.rel === rel) || out.some((f) => f.rel === rel && f.many === all)) continue;
      out.push({ rel, line: n.startPosition.row + 1, many: all, getter: true });
    }
  }
  return out;
}

type Sym = { g: FileGraph; local: string };

export function linkDrf(graphs: FileGraph[], symbol: (g: FileGraph, name: string) => Sym | undefined): Finding[] {
  const rule = RULE_MAP.get('QD008')!;
  const find = (g: FileGraph, name: string): { at: Sym; node: SerializerNode } | undefined => {
    const at = symbol(g, lastName(name));
    const node = at?.g.serializers?.[at.local];
    return at && node ? { at, node } : undefined;
  };
  const isPlain = (at: Sym, node: SerializerNode, depth = 0): boolean => node.bases.some((b) => {
    if (PLAIN.test(b) && !find(at.g, b)) return true;
    const up = depth < 4 && lastName(b) !== at.local ? find(at.g, b) : undefined;
    return !!up && isPlain(up.at, up.node, depth + 1);
  });
  /** Own and inherited fields; a field the subclass declares again replaces the inherited one. */
  const fieldsOf = (at: Sym, node: SerializerNode, depth = 0): { f: SerializerField; at: Sym }[] => {
    const out = node.fields.map((f) => ({ f, at }));
    if (depth < 4) {
      for (const b of node.bases) {
        const up = lastName(b) !== at.local ? find(at.g, b) : undefined;
        if (up) for (const x of fieldsOf(up.at, up.node, depth + 1)) if (!out.some((o) => o.f.rel === x.f.rel)) out.push(x);
      }
    }
    return out;
  };
  const metaOf = <K extends 'model' | 'names'>(s: { at: Sym; node: SerializerNode }, key: K, depth = 0): { at: Sym; value: NonNullable<SerializerNode[K]> } | undefined => {
    const own = s.node[key];
    if (own) return { at: s.at, value: own as NonNullable<SerializerNode[K]> };
    for (const b of depth < 4 ? s.node.bases : []) {
      const up = lastName(b) !== s.at.local ? find(s.at.g, b) : undefined;
      const hit = up && metaOf(up, key, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };
  /** Fields that certainly read a relation: getters are checked against the model, many-to-many fields come from it. */
  const reads = (s: { at: Sym; node: SerializerNode }): { f: SerializerField; at: Sym }[] => {
    const model = metaOf(s, 'model');
    const many = model ? manyOf(symbol, model.at.g, model.value) : [];
    // a model property can't be given to prefetch_related()
    const property = (rel: string) => !!model && !!viaOf(symbol, model.at.g, model.value, rel);
    const own = fieldsOf(s.at, s.node).filter(({ f }) => !property(f.rel)).filter(({ f }) => !f.getter || (!!model && (f.many ? many.includes(f.rel) : relationOf(symbol, model.at.g, model.value, f.rel) === 'django')));
    const names = metaOf(s, 'names')?.value;
    for (const m of names ? many : []) {
      if ((names === '__all__' || names!.includes(m)) && !s.node.declared?.includes(m) && !own.some((o) => o.f.rel === m)) own.push({ f: { rel: m, line: s.node.line ?? 1, many: true }, at: s.at });
    }
    return own;
  };
  const snake = (m: string) => m.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

  /** A function of the project that doesn't load relations, and neither does anything it calls. */
  const quiet = (g: FileGraph, name: string, depth = 0): boolean => {
    const at = symbol(g, name);
    const fn = at?.g.fns[at.local];
    return !!fn && !loaders.has(name) && (depth > 2 || fn.calls.every((c) => !loaders.has(c.name) && (!symbol(at!.g, c.name) || quiet(at!.g, c.name, depth + 1))));
  };
  const loaders = new Set(graphs.flatMap((g) => g.loaders ?? []));
  const out: Finding[] = [];
  for (const g of graphs) {
    for (const l of g.lists ?? []) {
      if (l.calls.some((c) => loaders.has(c)) || (l.model && managerLoads(symbol, g, l.model))) continue;
      if (l.base) {
        const b = symbol(g, lastName(l.base));
        if (!b?.g.modelViews?.[b.local]) continue;
      }
      if (l.helper && !quiet(g, l.helper)) continue;
      const s = find(g, l.serializer);
      if (!s || isPlain(s.at, s.node)) continue;
      const loaded = new Set(l.names);
      const missing: { path: string; many: boolean; f: SerializerField; at: Sym }[] = [];
      for (const { f, at } of reads(s)) {
        const nested = f.nested ? find(at.g, f.nested) : undefined;
        // a nested serializer we can't see, or one for plain data, may not be a relation
        if (f.nested && (!nested || isPlain(nested.at, nested.node))) continue;
        if (!loaded.has(f.rel)) { if (!missing.some((m) => m.path === f.rel)) missing.push({ path: f.rel, many: f.many, f, at }); continue; }
        if (!nested) continue;
        for (const d of reads(nested)) {
          // child.parent is the row it was reached from
          if (l.model && snake(l.model).endsWith(d.f.rel)) continue;
          const deep = d.f.nested ? find(d.at.g, d.f.nested) : undefined;
          if (d.f.nested && (!deep || isPlain(deep.at, deep.node))) continue;
          if (!loaded.has(d.f.rel) && d.f.rel !== f.rel) missing.push({ path: `${f.rel}__${d.f.rel}`, many: f.many || d.f.many, f: d.f, at: d.at });
        }
      }
      if (!missing.length) continue;
      const list = missing.map((m) => `\`${m.path}\``).join(', ');
      const one = missing.filter((m) => !m.many).map((m) => `"${m.path}"`);
      const many = missing.filter((m) => m.many).map((m) => `"${m.path}"`);
      const fix = [one.length ? `.select_related(${one.join(', ')})` : '', many.length ? `.prefetch_related(${many.join(', ')})` : ''].filter(Boolean).join('');
      const name = lastName(l.serializer);
      out.push({
        ruleId: rule.id, title: rule.title, severity: rule.severity, db: 'sql', lang: g.lang, file: g.file, line: l.line, column: l.column, snippet: l.snippet,
        message: `\`${name}\` reads ${list} for every row, but the ${l.model ? `\`${l.model}\` ` : ''}queryset doesn't load ${missing.length > 1 ? 'them' : 'it'}: a list of N rows can run ${missing.length > 1 ? `${missing.length} × N` : 'N'} extra queries.`,
        fix: `Add ${fix} to the queryset. Use prefetch_related() for many-to-many and reverse relations.`,
        confidence: 'medium', fingerprint: digest(`${rule.id}|${g.file}|${name}|${l.model ?? ''}|${missing.map((m) => m.path).join()}`).slice(0, 16),
        trace: [{ file: g.file, line: l.line, label: `list serialized with ${name}` }, ...missing.slice(0, 4).map((m) => ({ file: m.at.g.file, line: m.f.line, label: `reads ${m.path}` }))],
        advisory: true,
      });
    }
  }
  return out;
}
