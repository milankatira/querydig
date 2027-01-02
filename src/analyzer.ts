import { GraphBuilder, PER_ROW_FIX, type FileGraph } from './callgraph.js';
import { digest } from './hash.js';
import { LANGS, type LangSpec } from './languages.js';
import { PLUGINS, type CallInfo, type LangPlugin } from './langs/index.js';
import { getParser, type TSNode, type TSTree } from './parser.js';
import { checkClientPerCall, checkLazyAccess } from './lazy.js';
import { RULE_MAP } from './rules.js';
import type { Autofix, Confidence, Db, Finding, LangId, QueryShape, Severity, SortKey } from './types.js';

// ---------------------------------------------------------------------------
// Operation catalogue
// ---------------------------------------------------------------------------

export type Kind = 'read' | 'readMany' | 'write' | 'batchWrite' | 'count' | 'aggregate' | 'raw';
export type Hint = 'none' | 'weak' | 'strong';
export interface OpDef { kind: Kind; db: Db | 'any'; hint: Hint; orm?: string }

export const op = (kind: Kind, db: Db | 'any', hint: Hint = 'none', orm?: string): OpDef => ({ kind, db, hint, orm });

const JS_OPS: Record<string, OpDef> = {
  find: op('readMany', 'any', 'weak'),
  findOne: op('read', 'any', 'weak'),
  findById: op('read', 'mongodb', 'weak', 'mongoose'),
  exists: op('count', 'mongodb', 'weak'),
  countDocuments: op('count', 'mongodb'),
  estimatedDocumentCount: op('count', 'mongodb'),
  count: op('count', 'any', 'weak'),
  aggregate: op('aggregate', 'any', 'weak'),
  distinct: op('readMany', 'mongodb', 'weak'),
  mapReduce: op('aggregate', 'mongodb', 'weak'),
  updateOne: op('write', 'mongodb'),
  updateMany: op('write', 'any', 'weak'),
  deleteOne: op('write', 'mongodb'),
  deleteMany: op('write', 'any', 'weak'),
  insertOne: op('write', 'mongodb'),
  insertMany: op('batchWrite', 'mongodb'),
  replaceOne: op('write', 'mongodb'),
  bulkWrite: op('batchWrite', 'mongodb'),
  findOneAndUpdate: op('write', 'mongodb'),
  findOneAndDelete: op('write', 'mongodb'),
  findOneAndReplace: op('write', 'mongodb'),
  findByIdAndUpdate: op('write', 'mongodb', 'none', 'mongoose'),
  findByIdAndDelete: op('write', 'mongodb', 'none', 'mongoose'),
  findByIdAndRemove: op('write', 'mongodb', 'none', 'mongoose'),
  create: op('write', 'any', 'weak'),
  save: op('write', 'any', 'weak'),
  insert: op('write', 'any', 'strong'),
  update: op('write', 'any', 'strong'),
  delete: op('write', 'any', 'strong'),
  remove: op('write', 'any', 'strong'),
  upsert: op('write', 'any', 'strong'),
  // Prisma
  findUnique: op('read', 'sql', 'none', 'prisma'),
  findUniqueOrThrow: op('read', 'sql', 'none', 'prisma'),
  findFirst: op('read', 'sql', 'none', 'prisma'),
  findFirstOrThrow: op('read', 'sql', 'none', 'prisma'),
  findMany: op('readMany', 'sql', 'none', 'prisma'),
  createMany: op('batchWrite', 'sql', 'none', 'prisma'),
  $queryRaw: op('raw', 'sql'), $queryRawUnsafe: op('raw', 'sql'), $executeRaw: op('raw', 'sql'), $executeRawUnsafe: op('raw', 'sql'),
  // TypeORM
  findOneBy: op('read', 'sql', 'none', 'typeorm'),
  findOneOrFail: op('read', 'sql', 'none', 'typeorm'),
  findOneByOrFail: op('read', 'sql', 'none', 'typeorm'),
  findBy: op('readMany', 'sql', 'none', 'typeorm'),
  findAndCount: op('readMany', 'sql', 'none', 'typeorm'),
  findAndCountBy: op('readMany', 'sql', 'none', 'typeorm'),
  countBy: op('count', 'sql', 'none', 'typeorm'),
  getMany: op('readMany', 'sql', 'none', 'typeorm'),
  getOne: op('read', 'sql', 'none', 'typeorm'),
  getRawMany: op('readMany', 'sql', 'none', 'typeorm'),
  getRawOne: op('read', 'sql', 'none', 'typeorm'),
  // Sequelize
  findAll: op('readMany', 'sql', 'none', 'sequelize'),
  findByPk: op('read', 'sql', 'none', 'sequelize'),
  findOrCreate: op('write', 'sql', 'none', 'sequelize'),
  bulkCreate: op('batchWrite', 'sql', 'none', 'sequelize'),
  // raw drivers (pg, mysql2, knex.raw, sequelize.query, typeorm query)
  query: op('raw', 'sql', 'strong'),
  execute: op('raw', 'sql', 'strong'),
  raw: op('raw', 'sql', 'strong'),
};

const PY_OPS: Record<string, OpDef> = {
  find: op('readMany', 'mongodb', 'weak', 'pymongo'),
  find_one: op('read', 'mongodb', 'none', 'pymongo'),
  count_documents: op('count', 'mongodb', 'none', 'pymongo'),
  estimated_document_count: op('count', 'mongodb', 'none', 'pymongo'),
  aggregate: op('aggregate', 'mongodb', 'weak', 'pymongo'),
  distinct: op('readMany', 'mongodb', 'weak', 'pymongo'),
  map_reduce: op('aggregate', 'mongodb', 'weak', 'pymongo'),
  update_one: op('write', 'mongodb', 'none', 'pymongo'),
  update_many: op('write', 'mongodb', 'none', 'pymongo'),
  insert_one: op('write', 'mongodb', 'none', 'pymongo'),
  insert_many: op('batchWrite', 'mongodb', 'none', 'pymongo'),
  delete_one: op('write', 'mongodb', 'none', 'pymongo'),
  delete_many: op('write', 'mongodb', 'none', 'pymongo'),
  replace_one: op('write', 'mongodb', 'none', 'pymongo'),
  bulk_write: op('batchWrite', 'mongodb', 'none', 'pymongo'),
  find_one_and_update: op('write', 'mongodb', 'none', 'pymongo'),
  find_one_and_delete: op('write', 'mongodb', 'none', 'pymongo'),
  find_one_and_replace: op('write', 'mongodb', 'none', 'pymongo'),
  // raw DB-API cursors / SQLAlchemy
  execute: op('raw', 'sql', 'strong'),
  executemany: op('raw', 'sql', 'strong'),
  scalars: op('raw', 'sql', 'strong', 'sqlalchemy'),
  scalar: op('raw', 'sql', 'strong', 'sqlalchemy'),
};

/** Django manager / queryset methods, only when the receiver goes through `.objects` or `*_set`. */
const DJANGO_OPS: Record<string, Kind> = {
  get: 'read', first: 'read', last: 'read', earliest: 'read', latest: 'read',
  filter: 'readMany', all: 'readMany', exclude: 'readMany', values: 'readMany', values_list: 'readMany',
  count: 'count', exists: 'count', aggregate: 'aggregate',
  create: 'write', update: 'write', delete: 'write', get_or_create: 'write', update_or_create: 'write',
  bulk_create: 'batchWrite', bulk_update: 'batchWrite',
};

/** SQLAlchemy session methods, only when the receiver looks like a session. */
const SQLA_OPS: Record<string, Kind> = { query: 'readMany', get: 'read', add: 'write', merge: 'write', delete: 'write' };

const GO_OPS: Record<string, OpDef> = {
  FindOne: op('read', 'mongodb', 'none', 'mongo-go-driver'),
  CountDocuments: op('count', 'mongodb', 'none', 'mongo-go-driver'),
  EstimatedDocumentCount: op('count', 'mongodb', 'none', 'mongo-go-driver'),
  Aggregate: op('aggregate', 'mongodb', 'none', 'mongo-go-driver'),
  Distinct: op('readMany', 'mongodb', 'none', 'mongo-go-driver'),
  UpdateOne: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  UpdateMany: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  UpdateByID: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  InsertOne: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  InsertMany: op('batchWrite', 'mongodb', 'none', 'mongo-go-driver'),
  DeleteOne: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  DeleteMany: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  ReplaceOne: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  BulkWrite: op('batchWrite', 'mongodb', 'none', 'mongo-go-driver'),
  FindOneAndUpdate: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  FindOneAndDelete: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  FindOneAndReplace: op('write', 'mongodb', 'none', 'mongo-go-driver'),
  // database/sql, sqlx, pgx
  Query: op('raw', 'sql', 'weak'),
  QueryContext: op('raw', 'sql', 'weak'),
  QueryRow: op('raw', 'sql', 'weak'),
  QueryRowContext: op('raw', 'sql', 'weak'),
  Exec: op('raw', 'sql', 'weak'),
  ExecContext: op('raw', 'sql', 'weak'),
  Raw: op('raw', 'sql', 'weak', 'gorm'),
  // gorm
  First: op('read', 'sql', 'weak', 'gorm'),
  Take: op('read', 'sql', 'weak', 'gorm'),
  Last: op('read', 'sql', 'weak', 'gorm'),
  Create: op('write', 'sql', 'weak', 'gorm'),
  Save: op('write', 'sql', 'weak', 'gorm'),
  Updates: op('write', 'sql', 'weak', 'gorm'),
  CreateInBatches: op('batchWrite', 'sql', 'weak', 'gorm'),
  Count: op('count', 'sql', 'weak', 'gorm'),
};

export const HINT_RE = /(model|collection|\bcoll\b|repo|repository|\bdb\b|_db\b|db_|database|prisma|session|cursor|\bcur\b|pool|client|\bconn\b|connection|knex|sequelize|objects|\btx\b|\btrx\b|dao|datasource|\bem\b|entitymanager|mongo|gorm|stmt)/i;
export const SQL_RECEIVER_RE = /(prisma|repository|repo\b|objects|session|entitymanager|\bem\b|knex|sequelize|gorm|_set$)/i;
export const SQL_TEXT_RE = /^\s*(select|insert|update|delete|with|replace)\b/i;

const MONGO_FILE_RE = /\b(mongoose|mongodb|pymongo|motor|mongoengine|go\.mongodb\.org|bson)\b/;
const SQL_FILE_RE = /(@prisma\/client|\bprisma\b|typeorm|sequelize|\bknex\b|['"]pg['"]|mysql|sqlite|sqlalchemy|\bdjango\b|gorm\.io|database\/sql|sqlx|psycopg|drizzle|kysely|pgx|@supabase\/)/;

/** Receivers that hold a query-builder handle: `db`, `tx`, `this.db`, `ctx.db`… */
const BUILDER_RECV_RE = /(^|\.)(db|tx|trx|database|drizzle|kysely|qb|conn)$/i;
/** Query-builder ORMs whose queries are fluent chains (`db.select().from(t).where(…)`). */
const BUILDER_ORMS = new Set(['drizzle', 'kysely', 'supabase']);
/** Chain links that neither filter nor bound a builder read. Anything else (where, eq, limit, single…) does. */
const NON_BOUNDING: Record<string, RegExp> = {
  drizzle: /^(from|orderBy|leftJoin|rightJoin|innerJoin|fullJoin|crossJoin|execute|then)$/,
  kysely: /^(select|selectAll|distinct|orderBy|leftJoin|rightJoin|innerJoin|fullJoin|execute)$/,
  supabase: /^(select|order|returns|throwOnError|then)$/,
};

const BUILTIN_ROOTS = new Set([
  'Object', 'Array', 'Promise', 'JSON', 'Math', 'Date', 'Reflect', 'Number', 'String', 'Symbol', 'Map', 'Set',
  'WeakMap', 'Intl', 'Buffer', 'process', 'console', 'window', 'document', 'localStorage', 'sessionStorage',
  'React', 'Vue', 'URL', 'Error', 'RegExp', 'Proxy', 'BigInt', 'Atomics', 'Event', 'Blob', 'File', 'FormData',
  'strings', 'bytes', 'sort', 'slices', 'maps', 'os', 'fmt', 're', 'json', 'math', 'time', 'path', 'filepath',
]);

const DEFAULT_TEST_LOOP_BREAKERS = new Set(['while_statement', 'do_statement']);

// ---------------------------------------------------------------------------

const IGNORE_RE = /querydig-ignore(?!-file)(?:[\s:]+((?:[A-Z]{2}\d{3}[\s,]*)+))?/;
const BRANCHES = new Set(['if_statement', 'ternary_expression', 'binary_expression', 'switch_case', 'switch_default', 'catch_clause', 'statement_block', 'conditional_expression', 'boolean_operator', 'except_clause', 'block']);
/** Members of a list: `chunk.map(...)` uses the batch as a whole, `batch.id` means it is one record. */
const LIST_MEMBERS = '(?:map|flatMap|filter|forEach|reduce|some|every|find|includes|indexOf|length|slice|join|at|keys|values|entries|sort|concat|size|stream|isEmpty|toArray|get|add|addAll|append|extend|index|count|all|pluck|toList|first|last)';
const BATCH_RE = /batch|chunk|(^|[^a-z])pages?\b|attempt|retries/i;

export interface ChainLink { name: string; args: string; node: TSNode }
export interface QueryCall {
  node: TSNode;
  top: TSNode;
  method: string;
  kind: Kind;
  db: Db;
  orm?: string;
  receiver: string;
  receiverText: string;
  collection?: string;
  args: TSNode[];
  argsText: string;
  chain: ChainLink[];
  confidence: Confidence;
  shapeId?: string;
}
export interface Ctx {
  /** inside a method that runs once per row */
  perRow?: { kind: 'serializer' | 'graphql'; name: string; row?: string };
  /** inside a while loop that walks up a tree */
  walk?: { vars: string[]; line: number };
  depth: number; over: boolean; loopLine?: number; overVar?: string; loopVars?: string[]; iterName?: string;
  /** loops that run once per item (not per batch or retry), and the line of the innermost one */
  itemLoops?: number; itemLoopLine?: number }

export interface AnalyzeOptions { relPath: string; lang: LangId }

export const same = (a: TSNode | null | undefined, b: TSNode | null | undefined) =>
  !!a && !!b && a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type;

export const stripQuotes = (s: string) => s.replace(/^[rRbBuUfF]{0,2}(['"`]{1,3})([\s\S]*?)\1$/, '$2');

export interface AnalyzeResult { findings: Finding[]; shapes: QueryShape[]; graph?: FileGraph }

export async function analyzeSourceFull(source: string, opts: AnalyzeOptions): Promise<AnalyzeResult> {
  if (/querydig-ignore-file/.test(source.slice(0, 2000))) return { findings: [], shapes: [] };
  return analyzeWithParser(await getParser(opts.lang), source, opts);
}

/** Synchronous analysis with an already-loaded parser (used by the ESLint plugin, whose rules must be sync). */
export function analyzeWithParser(parser: { parse(src: string): TSTree }, source: string, opts: AnalyzeOptions): AnalyzeResult {
  if (/querydig-ignore-file/.test(source.slice(0, 2000))) return { findings: [], shapes: [] };
  const tree = parser.parse(source);
  try {
    const a = new Analyzer(source, opts, LANGS[opts.lang]);
    const findings = a.run(tree.rootNode);
    return { findings, shapes: a.shapes, graph: a.calls?.graph };
  } finally {
    tree.delete();
  }
}

export async function analyzeSource(source: string, opts: AnalyzeOptions): Promise<Finding[]> {
  return (await analyzeSourceFull(source, opts)).findings;
}

/** Table name and WHERE / ORDER BY columns from a SQL string (best effort). */
export function sqlShape(sql: string): { table?: string; filterKeys: string[]; sortKeys: SortKey[]; hasLimit: boolean } {
  const unq = (x: string) => x.replace(/["`\[\]]/g, '').split('.').pop()!;
  const table = /\b(?:from|update|into)\s+([\w."`\[\]]+)/i.exec(sql)?.[1];
  const where = /\bwhere\b([\s\S]*?)(\border\s+by\b|\bgroup\s+by\b|\blimit\b|\boffset\b|\breturning\b|$)/i.exec(sql)?.[1] ?? '';
  const filterKeys = [...where.matchAll(/([\w."`]+)\s*(?:=|<>|!=|<=|>=|<|>|\bin\b|\blike\b|\bilike\b|\bis\b|\bbetween\b)/gi)]
    .map((m) => unq(m[1])).filter((k) => !/^(and|or|not|\d+)$/i.test(k));
  const order = /\border\s+by\s+([\s\S]*?)(\blimit\b|\boffset\b|$)/i.exec(sql)?.[1] ?? '';
  const sortKeys: SortKey[] = order.split(',').map((p) => p.trim()).filter((p) => /^[\w."`]+/.test(p) && !/\(/.test(p))
    .map((p) => ({ key: unq(p.split(/\s+/)[0]), dir: /\bdesc\b/i.test(p) ? -1 : 1 }) as SortKey);
  return { table: table ? unq(table) : undefined, filterKeys: [...new Set(filterKeys)], sortKeys, hasLimit: /\blimit\b|\bfetch\s+first\b/i.test(sql) };
}

/** React Query's in-memory cache, and Prisma's SQL fragment helpers (`Prisma.raw('t.id')`). */
const NOT_A_DB_RE = /(^|\.)(queryClient|getQueryCache\(\)|queryCache|Prisma)$|QueryCache\(\)/;

const STRIPE_RESOURCE_RE = /^(subscriptions|subscriptionItems|customers|invoices|invoiceItems|prices|products|paymentIntents|paymentMethods|refunds|charges|coupons|promotionCodes)$/;

const NOT_PER_ROW = /^get_(queryset|fields?|attrs|extra_kwargs|serializer\w*|initial|default\w*|validators|unique\w*|validation\w*|field_names|model\w*|build\w*|object|context\w*|value|attribute)$/;

/** Methods that a serializer (DRF, Sentry) or GraphQL runs for every row it returns. */
function perRowMethod(node: TSNode, lang: LangId): Ctx['perRow'] {
  const name = node.childForFieldName('name')?.text;
  if (!name) return undefined;
  if (lang === 'python') {
    if (node.type !== 'function_definition' || !/^(get_\w+|to_representation|serialize)$/.test(name) || NOT_PER_ROW.test(name)) return undefined;
    let p = node.parent;
    if (p?.type === 'decorated_definition') p = p.parent;
    const cls = p?.type === 'block' ? p.parent : null;
    if (cls?.type !== 'class_definition') return undefined;
    if (!/Serializer/.test(`${cls.childForFieldName('name')?.text} ${cls.childForFieldName('superclasses')?.text ?? ''}`)) return undefined;
    // (self, obj): one object, not a list
    const params = (node.childForFieldName('parameters')?.namedChildren ?? []).map((c) => /^\w+/.exec(c.text)?.[0] ?? '');
    const obj = params[1];
    return params[0] === 'self' && obj && !/(list|items|objs|objects|queryset|data)$/i.test(obj) ? { kind: 'serializer', name, row: obj } : undefined;
  }
  if (node.type !== 'method_definition') return undefined;
  for (let d = previousNamed(node); d?.type === 'decorator'; d = previousNamed(d)) {
    // a field that doesn't read its parent belongs to a single object (site-wide counts, settings)
    if (/^@(ResolveField|FieldResolver)\b/.test(d.text)) return /@(Parent|Root)\(/.test(node.childForFieldName('parameters')?.text ?? '') || /\bthis\.(id|\w+Id)\b/.test(node.childForFieldName('body')?.text ?? '') ? { kind: 'graphql', name } : undefined;
  }
  return undefined;
}

function previousNamed(node: TSNode): TSNode | undefined {
  const all = node.parent?.namedChildren ?? [];
  const i = all.findIndex((c) => same(c, node));
  return i > 0 ? all[i - 1] : undefined;
}

export class Analyzer {
  lines: string[];
  findings: Finding[] = [];
  shapes: QueryShape[] = [];
  queryVars = new Set<string>();
  lazySeen = new Set<string>();
  /** variables that hold one row: loop variables, and the object a serializer method gets */
  rows: string[] = [];
  hasMongo: boolean;
  hasSql: boolean;
  hasMongoose: boolean;
  hasDrizzle: boolean;
  hasKysely: boolean;
  hasSupabase: boolean;
  isJs: boolean;

  readonly plugin: LangPlugin | undefined;
  /** call graph for QD006 (JS/TS, Python) */
  readonly calls: GraphBuilder | undefined;

  constructor(readonly src: string, readonly opts: AnalyzeOptions, readonly spec: LangSpec) {
    this.lines = src.split('\n');
    this.plugin = PLUGINS[spec.id];
    const hints = this.plugin?.fileHints;
    this.hasMongo = MONGO_FILE_RE.test(src) || !!hints?.mongo?.test(src);
    this.hasSql = SQL_FILE_RE.test(src) || !!hints?.sql?.test(src);
    this.hasMongoose = /\bmongoose\b/.test(src) || /@nestjs\/mongoose|InjectModel/.test(src);
    this.hasDrizzle = /drizzle-orm/.test(src);
    this.hasKysely = /\bkysely\b/i.test(src);
    this.hasSupabase = /@supabase\//.test(src);
    this.isJs = spec.id === 'javascript' || spec.id === 'typescript' || spec.id === 'tsx';
    if (this.isJs || spec.id === 'python') this.calls = new GraphBuilder(opts.relPath, opts.lang, src);
  }

  run(root: TSNode): Finding[] {
    this.calls?.collectModule(root, (rule, line) => this.isSuppressed(rule, line));
    this.visit(root, { depth: 0, over: false });
    this.plugin?.finish?.(root, this);
    // a relation that is itself queried (`u.orders.where(...)`) is already reported by QD001-QD003
    const queried = new Set(this.findings.filter((f) => /^QD00[123]$/.test(f.ruleId)).map((f) => f.line));
    this.findings = this.findings.filter((f) => f.ruleId !== 'QD004' || !queried.has(f.line));
    return this.applySuppressions();
  }

  /** `receiver.method(args)` parts of a call node, via the plugin or the `function` field. */
  callInfo(node: TSNode): CallInfo | null {
    if (this.plugin?.callInfo) return this.plugin.callInfo(node);
    const callee = node.childForFieldName('function');
    if (!callee) return null;
    const mf = this.spec.member[callee.type];
    const args = node.childForFieldName('arguments');
    if (!mf) return { method: callee.text, methodNode: callee, receiver: null, args };
    const m = callee.childForFieldName(mf[1]);
    return { method: m?.text ?? '', methodNode: m, receiver: callee.childForFieldName(mf[0]), args };
  }

  /** The call that uses `node` as its receiver (`node.next()`), if any. */
  parentCall(node: TSNode): TSNode | null {
    for (let p = node.parent, i = 0; p && i < 2; p = p.parent, i++) {
      if (this.spec.call.includes(p.type)) {
        const ci = this.callInfo(p);
        return ci && same(ci.receiver, node) ? p : null;
      }
      if (!this.spec.member[p.type]) return null;
    }
    return null;
  }

  // ------------------------------------------------------------- traversal

  visit(node: TSNode, ctx: Ctx): void {
    if (this.calls && (this.spec.functions.includes(node.type) || this.spec.lambdas.includes(node.type))) {
      const leave = this.calls.enter(node);
      this.visitNode(node, ctx);
      leave();
    } else this.visitNode(node, ctx);
  }

  private visitNode(node: TSNode, ctx: Ctx): void {
    const t = node.type;
    if (t === 'comment') return;
    if (this.spec.functions.includes(t)) ctx = { depth: 0, over: false, perRow: this.calls ? perRowMethod(node, this.spec.id) : undefined };
    else if (ctx.perRow && this.spec.lambdas.includes(t) && this.spec.id === 'python') ctx = { ...ctx, perRow: undefined };
    if (ctx.depth > 0 && ctx.loopVars?.length) checkLazyAccess(this, node, ctx, this.lazySeen);
    if (t === 'new_expression') checkClientPerCall(this, node);

    if (this.spec.loops.includes(t)) return this.visitLoop(node, ctx);
    if (this.spec.call.includes(t)) return this.visitCall(node, ctx);
    if (this.spec.strings.includes(t)) this.checkSqlString(node);

    if (this.calls && BRANCHES.has(t)) return this.visitBranch(node, ctx, this.calls);
    for (const c of node.namedChildren) this.visit(c, ctx);
  }

  /** Visit the children, marking the ones that may not run. */
  private visitBranch(node: TSNode, ctx: Ctx, calls: GraphBuilder): void {
    const t = node.type;
    const before = calls.conditional;
    let always: TSNode | null = null;
    if (t === 'if_statement' || t === 'ternary_expression') always = node.childForFieldName('condition');
    else if (t === 'conditional_expression') always = node.namedChildren[1] ?? null; // a if cond else b
    else if (t === 'boolean_operator') always = node.childForFieldName('left');
    else if (t === 'binary_expression') always = /^(&&|\|\||\?\?)$/.test(node.childForFieldName('operator')?.type ?? '') ? node.childForFieldName('left') : node;
    const block = t === 'statement_block' || t === 'block';
    for (const c of node.namedChildren) {
      if (!block) calls.conditional = before + (always === node || same(c, always) ? 0 : 1);
      this.visit(c, ctx);
      // `if (cached) return cached;`: what follows only runs on a cache miss
      if (block && c.type === 'if_statement' && /cache|memo/i.test(c.childForFieldName('condition')?.text ?? '') && /\breturn\b/.test(c.childForFieldName('consequence')?.text ?? '')) calls.conditional++;
    }
    calls.conditional = before;
  }

  /** Record `helper()` / `ns.helper()` for the call graph, and whether it runs once per item of a loop. */
  private recordCall(callee: TSNode, node: TSNode, ctx: Ctx, over = ctx.over): void {
    const ref = this.calleeRef(callee);
    const line = node.startPosition.row + 1;
    if (!ref || this.isSuppressed('QD006', line)) return;
    this.calls!.addCall({ ...ref, line });
    const perRow = !!ctx.perRow && !ctx.itemLoops;
    // save(doc, attempt + 1): a function trying again, not a query per item
    if (ref.name === this.calls!.owner?.name.split('.').pop() && this.argNodes(node).some((x) => /retr(y|ies)|attempt|tries/i.test(x.text.slice(0, 80)))) return;
    if ((!ctx.itemLoops && !perRow) || (!ref.cls && ctx.loopVars?.includes(ref.ns ?? ref.name))) return;
    if (!perRow && (this.endsLoop(node, ctx) || this.onlyOnce(node, ctx))) return;
    const endRow = Math.min(node.endPosition.row, node.startPosition.row + 2);
    this.calls!.graph.loopCalls.push({
      ...ref, line, ...(perRow ? { perRow } : {}), ...(this.takesBatch(node) ? { batch: true } : {}), column: node.startPosition.column + 1, conditional: false, loopLine: ctx.itemLoopLine ?? line, over, within: this.calls!.owner?.name,
      snippet: this.lines.slice(node.startPosition.row, endRow + 1).map((l) => l.replace(/\s+$/, '')).join('\n').trim(),
    });
  }

  /** The loop ends right after this call (`await use(x); return x;`), so it runs at most once. */
  private endsLoop(node: TSNode, ctx: Ctx): boolean {
    if (ctx.depth > 1) return false; // still once per item of the outer loop
    let leaves = false; // return / throw: out of every loop
    let breaks = false; // break: out of the nearest loop or switch only
    for (let n = node, i = 0; n.parent && i < 60; n = n.parent, i++) {
      const p = n.parent;
      if (/^(return_statement|throw_statement|raise_statement)$/.test(p.type)) leaves = true;
      // a callback (`ids.map((id) => { return load(id); })`) returns to the loop, not out of it
      if (this.spec.functions.includes(p.type) || this.spec.lambdas.includes(p.type)) return false;
      if (p.type === 'statement_block' || p.type === 'block') {
        const after = p.namedChildren.filter((c) => c.startIndex >= n.endIndex);
        const exit = after.find((c) => /^(return|break|throw|raise)_statement$/.test(c.type));
        // `if (!(await allowed(x))) continue;` on the way there goes on to the next item
        if (exit && !/\bcontinue\b/.test(this.src.slice(n.startIndex, exit.startIndex))) {
          if (exit.type === 'break_statement') breaks = true;
          else leaves = true;
        }
      }
      if (/switch|select_statement|expression_case|communication_case/.test(p.type)) breaks = false;
      if (this.spec.loops.includes(p.type) || /^(while|do|for)\w*_statement$/.test(p.type)) {
        if (leaves) return true;
        return breaks && !this.insideAnotherLoop(p);
      }
    }
    return false;
  }

  /** `if (page === 1) await save()`: one value of the loop variable, so it runs once. */
  private onlyOnce(node: TSNode, ctx: Ctx): boolean {
    if (ctx.depth > 1) return false;
    for (let n = node, i = 0; n.parent && i < 40; n = n.parent, i++) {
      const p = n.parent;
      if (this.spec.loops.includes(p.type) || this.spec.functions.includes(p.type)) return false;
      if (p.type !== 'if_statement' || !same(p.childForFieldName('consequence'), n)) continue;
      const m = /^\(?\s*(\w+)\s*={2,3}\s*\d+\s*\)?$/.exec(p.childForFieldName('condition')?.text ?? '');
      if (m && ctx.loopVars?.includes(m[1])) return true;
      if (m && new RegExp(`\\blet\\s+${m[1]}\\s*=\\s*\\d`).test(this.src) && new RegExp(`\\b${m[1]}(\\+\\+|\\s*\\+=\\s*1)`).test(this.src)) return true;
    }
    return false;
  }

  /** A Drizzle or Kysely query assigned in a function that can't await it: a subquery being put together. */
  private onlyBuilt(q: QueryCall): boolean {
    if (!this.isJs || (q.orm !== 'drizzle' && q.orm !== 'kysely') || this.chainHas(q, /^(all|get|run|values|execute\w*|then|findMany|findFirst)$/)) return false;
    let n: TSNode | null = q.top.parent;
    while (n && /^(parenthesized_expression|as_expression|ternary_expression|member_expression|call_expression)$/.test(n.type)) n = n.parent;
    if (n?.type !== 'variable_declarator' && n?.type !== 'assignment_expression') return false;
    for (let p = n.parent; p; p = p.parent) if (this.spec.functions.includes(p.type) || this.spec.lambdas.includes(p.type)) return !/^(export\s+)?async\b/.test(p.text.slice(0, 20));
    return false;
  }

  /** `i < 3`, `range(3)`: a few tries or steps, not one per row. */
  private isShortCount(node: TSNode, iterable: TSNode | null): boolean {
    if (iterable) return /^range\(\s*[1-5]\s*\)$/.test(iterable.text.slice(0, 20));
    if (node.type !== 'for_statement') return false;
    return /<=?\s*[1-5]\s*;?\s*$/.test(node.childForFieldName('condition')?.text ?? '') && /\+\+/.test(node.childForFieldName('increment')?.text ?? '');
  }

  /** Is this loop itself repeated, by an outer loop or as part of a callback? */
  private insideAnotherLoop(loop: TSNode): boolean {
    for (let p = loop.parent; p; p = p.parent) {
      if (this.spec.loops.includes(p.type) || /^(while|do|for)\w*_statement$/.test(p.type)) return true;
      if (this.spec.functions.includes(p.type) || this.spec.lambdas.includes(p.type)) return /^argument/.test(p.parent?.type ?? '');
    }
    return false;
  }

  /** Called with a list of ids: one batched call per group, not one per row. */
  private takesBatch(call: TSNode): boolean {
    return this.argNodes(call).some((a) => {
      const values = a.type === 'object' ? a.namedChildren.map((c) => (c.type === 'pair' ? c.childForFieldName('value') : c)) : [a.type === 'keyword_argument' ? a.childForFieldName('value') : a];
      return values.some((v) => !!v && /(^ids|Ids|_ids)$/.test(this.path(v)));
    });
  }

  /** `f`, `ns.f`, `Class.f`, `service(log).f`, `this.f` / `self.f` and `this.field.f`. */
  private calleeRef(callee: TSNode): { name: string; ns?: string; cls?: string; field?: string } | undefined {
    if (callee.type === 'identifier') return { name: callee.text };
    const mf = this.spec.member[callee.type];
    if (!mf) return undefined;
    let o = callee.childForFieldName(mf[0]);
    const name = callee.childForFieldName(mf[1])?.text ?? '';
    const g = this.calls!.graph;
    const isSelf = (n: TSNode | null) => n?.type === 'this' || (this.spec.id === 'python' && n?.type === 'identifier' && /^(self|cls)$/.test(n.text));
    const cls = this.calls!.owner?.name.split('.')[0];
    const inClass = this.calls!.owner?.name.includes('.');
    if (isSelf(o)) return inClass ? { name, cls } : undefined;
    const om = o ? this.spec.member[o.type] : undefined;
    if (o && om && isSelf(o.childForFieldName(om[0]))) return inClass ? { name, cls, field: o.childForFieldName(om[1])?.text } : undefined;
    // userService(log).list(), UserService().list()
    if (o && this.spec.call.includes(o.type)) o = o.childForFieldName('function');
    return o?.type === 'identifier' && (g.imports[o.text] || g.classes[o.text] || g.instances[o.text]) ? { name, ns: o.text } : undefined;
  }

  /** Loops over batches, retries and short literal lists run a bounded number of times. */
  private isItemLoop(node: TSNode, iterable: TSNode | null, vars?: TSNode | null): boolean {
    if (iterable) {
      let list = iterable;
      while (/^(as_expression|satisfies_expression|parenthesized_expression)$/.test(list.type) && list.namedChildren[0]) list = list.namedChildren[0];
      if (/^(array|list|tuple|set)$/.test(list.type)) return false;
      const own = this.path(iterable) || iterable.text.slice(0, 200);
      return !BATCH_RE.test(own) && !BATCH_RE.test(vars?.text.slice(0, 200) ?? '');
    }
    if (node.type !== 'for_statement') return true;
    const header = this.src.slice(node.startIndex, node.childForFieldName('body')?.startIndex ?? node.endIndex);
    const step = node.childForFieldName('increment')?.text ?? '';
    return !/attempt|retr(y|ies)|tries|backoff/i.test(header) && !BATCH_RE.test(header) && /\+\+|--|[+-]=\s*1$/.test(step);
  }

  /**
   * Loops that already hand out a batch per iteration (`for (const chunk of chunkArray(ids, 500))`,
   * `i += BATCH_SIZE`, `range(0, n, 500)`) or retry: one query per batch is the fix, not the problem.
   * Looping over the rows *of* a batch is still a per-item loop, and so is a loop over records that
   * happen to be called batches (`batch.id`).
   */
  private isBatchLoop(node: TSNode, iterable: TSNode | null, vars?: TSNode | null): boolean {
    if (iterable) {
      const text = iterable.text.slice(0, 300);
      const range = /^range\(([\s\S]*)\)$/.exec(text);
      if (range && iterable.type === 'call') {
        const step = this.argNodes(iterable)[2]?.text;
        return !!step && !/^-?1$/.test(step);
      }
      const names = this.identsOf(vars);
      const name = names.length === 1 ? names[0] : undefined;
      const callee = /^(?:await\s+)?([\w$.]+)\s*(?:<[^(]*>)?\(/.exec(text)?.[1]?.split('.').pop() ?? '';
      const plural = /(batches|chunks)$/i.test(this.path(iterable));
      if (!/^_?(chunk|batched)|(chunk|chunks|batches|batched)$|^(to|into|split|get|make|create)\w*(chunk|batch)|into(chunks|batches)/i.test(callee) && !plural) return false;
      if (!name) return names.length === 0 && !plural;
      const prop = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\??\\.(?!${LIST_MEMBERS}\\b)\\w`);
      return !prop.test(this.src.slice(iterable.endIndex, node.endIndex));
    }
    if (node.type !== 'for_statement') return false;
    const body = node.childForFieldName('body') ?? node.namedChildren.find((c) => c.type === 'block');
    const header = this.src.slice(node.startIndex, body?.startIndex ?? node.endIndex);
    if (/\+=\s*(?:[A-Za-z_$][\w$.]*|\d{2,})/.test(header)) return true;
    return /\b\w*(attempt|retry|retries|tries)\w*\s*(:?=|<)/i.test(header) || /\b(batch|chunk)\w*\s*(\+\+|<)/i.test(header);
  }

  identsOf(node: TSNode | null | undefined): string[] {
    if (!node) return [];
    const out: string[] = [];
    const stack = [node];
    while (stack.length) {
      const n = stack.pop()!;
      if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') out.push(n.text);
      else if (n.type !== 'type_annotation') stack.push(...n.namedChildren);
    }
    return out;
  }

  inner(ctx: Ctx, node: TSNode, iterable: TSNode | null, forceOver = false, vars?: TSNode | null): Ctx {
    const nextRecv = iterable ? /^([A-Za-z_]\w*)\.Next\(/.exec(iterable.text)?.[1] : undefined;
    const overVar = nextRecv ?? (iterable
      ? (this.spec.call.includes(iterable.type) || iterable.type === 'await_expression') && iterable.text.length <= 60
        ? iterable.text.replace(/\s+/g, ' ')
        : this.rootIdent(iterable)
      : undefined);
    const over = ctx.over || forceOver || (iterable ? this.isOverResults(iterable) : false);
    const item = !!this.calls && !this.isShortCount(node, iterable) && this.isItemLoop(node, iterable, vars);
    const batch = this.isBatchLoop(node, iterable, vars) || this.isShortCount(node, iterable);
    return {
      depth: ctx.depth + (batch ? 0 : 1), over, loopLine: batch ? ctx.loopLine : node.startPosition.row + 1, overVar: over ? (overVar ?? ctx.overVar) : ctx.overVar,
      loopVars: [...(ctx.loopVars ?? []), ...this.identsOf(vars)],
      iterName: iterable ? (this.path(iterable) || ctx.iterName) : ctx.iterName,
      itemLoops: (ctx.itemLoops ?? 0) + (item ? 1 : 0), itemLoopLine: item ? node.startPosition.row + 1 : ctx.itemLoopLine,
    };
  }

  /**
   * `while (parentId) { const p = await Doc.findByPk(parentId); parentId = p.parentId; }` walks up a tree
   * with one query per level. Paging with a cursor has the same shape, and is fine.
   */
  private parentWalk(node: TSNode): Ctx['walk'] {
    const cond = node.childForFieldName('condition');
    const body = node.childForFieldName('body');
    if (!cond || !body || cond.text.length > 120) return undefined;
    const vars = this.identsOf(cond).filter((v) => !/cursor|token|offset|page|after|next|last|batch|skip|retr|attempt|^(null|undefined|None)$/i.test(v)
      && new RegExp(`(^|[^\\w.$])${v.replace(/\$/g, '\\$')}\\s*=\\s*[^=]*[\\w$)\\]](\\?\\.|\\.|\\[)[\\w'"]*(parent|ancestor|superior|manager|root)`, 'i').test(body.text));
    return vars.length ? { vars, line: node.startPosition.row + 1 } : undefined;
  }

  visitLoop(node: TSNode, ctx: Ctx): void {
    const t = node.type;
    const id = this.spec.id;
    if (this.plugin?.visitLoop?.(node, ctx, this)) return;

    // while / do-while are usually polling or batching loops: don't count as N+1 loops
    if (DEFAULT_TEST_LOOP_BREAKERS.has(t)) {
      const walk = this.parentWalk(node);
      for (const c of node.namedChildren) this.visit(c, walk ? { ...ctx, walk } : ctx);
      return;
    }

    if (id === 'go') {
      const range = node.namedChildren.find((c) => c.type === 'range_clause');
      const clause = node.namedChildren.find((c) => c.type === 'for_clause');
      const body = node.childForFieldName('body') ?? node.namedChildren.find((c) => c.type === 'block');
      if (range) {
        const right = range.childForFieldName('right');
        if (right) this.visit(right, ctx);
        const inner = this.inner(ctx, node, right, false, range.childForFieldName('left'));
        if (body) this.visit(body, inner);
        return;
      }
      const cond = node.namedChildren.find((c) => c !== body && c.type !== 'block' && c.type !== 'for_clause');
      if (cond && /\.Next\(/.test(cond.text)) {
        const inner = this.inner(ctx, node, cond, true);
        this.visit(cond, ctx);
        if (body) this.visit(body, inner);
        return;
      }
      if (clause) {
        this.visit(clause, ctx);
        // `for i := 0; ; i += batch` has no condition: a batching loop, not a per-item loop
        if (body) this.visit(body, clause.childForFieldName('condition') ? this.inner(ctx, node, null) : ctx);
        return;
      }
      // `for {}` or `for cond {}`: polling loop
      for (const c of node.namedChildren) this.visit(c, ctx);
      return;
    }

    if (id === 'python') {
      if (t === 'for_statement') {
        const right = node.childForFieldName('right');
        if (right) this.visit(right, ctx);
        const inner = this.inner(ctx, node, right, false, node.childForFieldName('left'));
        for (const c of node.namedChildren) if (!same(c, right) && !same(c, node.childForFieldName('left'))) this.visit(c, inner);
        return;
      }
      // comprehensions
      const clauses = node.namedChildren.filter((c) => c.type === 'for_in_clause');
      const firstRight = clauses[0]?.childForFieldName('right') ?? null;
      if (firstRight) this.visit(firstRight, ctx);
      const inner = this.inner(ctx, node, firstRight, false, clauses[0]?.childForFieldName('left'));
      for (const c of node.namedChildren) {
        if (c.type === 'for_in_clause') {
          const r = c.childForFieldName('right');
          if (r && !same(r, firstRight)) this.visit(r, inner);
        } else this.visit(c, inner);
      }
      return;
    }

    // JS / TS
    if (t === 'for_in_statement') {
      const right = node.childForFieldName('right');
      if (right) this.visit(right, ctx);
      const inner = this.inner(ctx, node, right, false, node.childForFieldName('left'));
      const body = node.childForFieldName('body');
      if (body) this.visit(body, inner);
      return;
    }
    // C-style for: `for(;;)` without condition is a polling loop
    const cond = node.childForFieldName('condition');
    const isInfinite = !cond || cond.text.trim() === ';' || cond.text.trim() === 'true;' || cond.text.trim() === '';
    const inner = isInfinite ? ctx : this.inner(ctx, node, null);
    for (const c of node.namedChildren) this.visit(c, inner);
  }

  visitCall(node: TSNode, ctx: Ctx): void {
    this.rows = [...(ctx.loopVars ?? []), ...(ctx.perRow?.row ? [ctx.perRow.row] : [])];
    const q = this.classify(node);
    if (q) this.evaluate(q, ctx);
    if (this.plugin?.visitCall?.(node, ctx, this)) return;

    // iterating callbacks: users.map(async u => ...)
    const callee = node.childForFieldName('function');
    if (this.calls && callee && !q) this.recordCall(callee, node, ctx);
    const memberFields = callee ? this.spec.member[callee.type] : undefined;
    if (callee && memberFields && this.spec.iterMethods.length) {
      const prop = callee.childForFieldName(memberFields[1])?.text ?? '';
      const args = this.argNodes(node);
      // ids.map(getUser)
      if (this.calls && args[0]?.type === 'identifier' && this.spec.iterMethods.includes(prop)) {
        const recv = callee.childForFieldName(memberFields[0]);
        const inner = this.inner(ctx, node, recv);
        this.recordCall(args[0], node, inner);
      }
      if (this.spec.iterMethods.includes(prop) && args.some((a) => this.spec.lambdas.includes(a.type))) {
        const recv = callee.childForFieldName(memberFields[0]);
        if (recv) this.visit(recv, ctx);
        for (const a of args) {
          if (!this.spec.lambdas.includes(a.type)) {
            this.visit(a, ctx);
            continue;
          }
          const params = a.childForFieldName('parameters') ?? a.childForFieldName('parameter');
          this.visit(a, this.inner(ctx, node, recv, false, params));
        }
        return;
      }
    }
    for (const c of node.namedChildren) this.visit(c, ctx);
  }

  // ------------------------------------------------------------- helpers

  argNodes(call: TSNode): TSNode[] {
    const a = this.plugin?.callInfo ? this.callInfo(call)?.args ?? null : call.childForFieldName('arguments');
    if (!a) return [];
    if (a.type === 'template_string' || a.type === 'generator_expression') return [a];
    return a.namedChildren.filter((c) => c.type !== 'comment');
  }

  /** Dotted path of an expression without call arguments: `db.collection().find` */
  path(node: TSNode | null, depth = 0): string {
    if (!node || depth > 12) return '';
    const mf = this.spec.member[node.type];
    if (mf) return `${this.path(node.childForFieldName(mf[0]), depth + 1)}.${node.childForFieldName(mf[1])?.text ?? ''}`;
    if (this.spec.call.includes(node.type)) {
      if (!this.plugin?.callInfo) return `${this.path(node.childForFieldName('function'), depth + 1)}()`;
      const ci = this.callInfo(node);
      if (!ci) return node.type;
      return `${ci.receiver ? `${this.path(ci.receiver, depth + 1)}.` : ''}${ci.method}()`;
    }
    switch (node.type) {
      case 'identifier': case 'this': case 'self': case 'property_identifier': case 'field_identifier': case 'type_identifier':
      case 'constant': case 'name': case 'variable_name': case 'instance_variable': case 'scope_resolution':
        return node.text;
      case 'await_expression': case 'parenthesized_expression': case 'non_null_expression': case 'as_expression': case 'await':
        return this.path(node.namedChildren[0] ?? null, depth + 1);
      case 'subscript': case 'subscript_expression': case 'index_expression':
        return `${this.path(node.namedChildren[0] ?? null, depth + 1)}[]`;
      default:
        return node.text.length < 40 ? node.text : node.type;
    }
  }

  rootIdent(node: TSNode): string | undefined {
    const p = this.path(node);
    const m = /^[A-Za-z_$][\w$]*/.exec(p.replace(/^(this|self)\./, ''));
    return m?.[0];
  }

  containsQuery(node: TSNode, depth = 0): boolean {
    if (depth > 40) return false;
    if (this.spec.call.includes(node.type) && this.classify(node, true)) return true;
    return node.namedChildren.some((c) => this.containsQuery(c, depth + 1));
  }

  /** Calls that look like queries but go elsewhere: Kysely's SQL tree, the Stripe API, a tRPC client. */
  private isOtherClient(receiver: string): boolean {
    const parts = receiver.split('.');
    const last = parts[parts.length - 1];
    // `WhereNode.create()` builds a piece of SQL; only names imported from kysely count
    if (parts.length === 1 && /^[A-Z]\w*Node$/.test(last)) {
      return new RegExp(`import\\s*(type\\s*)?\\{[^}]*\\b${last}\\b[^}]*\\}\\s*from\\s*['"]kysely['"]`).test(this.src);
    }
    if (parts.length > 1 && /^(stripe|stripeClient)$/i.test(parts[0])) return true;
    if (parts.length === 2 && parts[0] === 'client' && STRIPE_RESOURCE_RE.test(last)) return /\bStripe(Client)?\b/.test(this.src);
    // `utils.client.posts.byId.query()`, `trpc.posts.byId.query()`
    return parts.length > 2 && (/^(utils|trpcUtils)\.client\./.test(receiver) || /^(trpc|trpcClient)\./.test(receiver));
  }

  isOverResults(iterable: TSNode): boolean {
    const id = this.rootIdent(iterable);
    if (id && this.queryVars.has(id)) return true;
    return this.containsQuery(iterable);
  }

  collectionName(receiver: TSNode | null): string | undefined {
    if (!receiver) return undefined;
    const txt = receiver.text;
    const m = /(?:collection|Collection|getCollection)\(\s*['"`]([\w.-]+)['"`]/.exec(txt) ?? /\[\s*['"]([\w.-]+)['"]\s*\]$/.exec(txt);
    if (m) return m[1];
    const p = this.path(receiver).split('.').filter(Boolean);
    const last = p[p.length - 1];
    if (!last || last.endsWith('()')) return undefined;
    if (/^(objects|db|this|self|prisma)$/i.test(last)) return p.length > 1 && last === 'objects' ? p[p.length - 2] : undefined;
    return last.replace(/(Model|Repository|Repo|Collection|Coll)$/i, '') || last;
  }

  // ------------------------------------------------------------- classification

  classify(node: TSNode, quick = false): QueryCall | null {
    const ci = this.callInfo(node);
    if (!ci) return null;
    const method = ci.method;
    const receiverNode = ci.receiver;
    if (!method || !receiverNode) return null;
    const receiver = this.path(receiverNode);
    if (BUILTIN_ROOTS.has(receiver.split(/[.([]/)[0])) return null;
    if (this.isJs && (NOT_A_DB_RE.test(receiver) || (/^\w*cache$/i.test(receiver) && /\bgetQueryCache\(/.test(this.src)))) return null;
    if (this.isJs && this.isOtherClient(receiver)) return null;
    const args = this.argNodes(node);
    const first = args[0];
    // `client.posts.byId.query({ id })`: a tRPC procedure, unlike `client.query({ text })`
    if (this.isJs && method === 'query' && first?.type === 'object' && /(^|\.)(client|trpc|api)\.(\w+\.)*\w+$/i.test(receiver) && !this.objectKeys(first).some((k) => /^(text|sql|query|queryString|statement|TableName)$/.test(k))) return null;
    if (this.isJs && /(^|\.)container$/.test(receiver) && /docker/i.test(this.src)) return null;
    // IndexedDB in the browser
    if (this.isJs && /(^|\.)(objectStore|idbStore)(\(\))?$/i.test(receiver)) return null;
    // `const rows = await Promise.all(...)`: an array, so `rows.find(isLeft)` is Array.find
    if (this.isJs && method === 'find' && /^\w+$/.test(receiver) && new RegExp(`\\b${receiver}\\s*=\\s*await\\s+Promise\\.all\\(`).test(this.src)) return null;

    let def: OpDef | undefined;
    const id = this.spec.id;
    if (this.plugin) {
      const d = this.plugin.opDef?.(method, receiver, args, this, node);
      if (d === null) return null;
      def = d ?? (this.plugin.ops && Object.prototype.hasOwnProperty.call(this.plugin.ops, method) ? this.plugin.ops[method] : undefined);
    } else if (id === 'python') {
      if (/(^|\.)objects(\.|\(|$)|_set$/.test(receiver) && DJANGO_OPS[method]) def = op(DJANGO_OPS[method], 'sql', 'none', 'django');
      else if (/session|\bdb\b/i.test(receiver) && SQLA_OPS[method] && !/\.objects/.test(receiver)) def = op(SQLA_OPS[method], 'sql', 'none', 'sqlalchemy');
      else def = this.djangoRelationOp(method, receiver, args) ?? this.querysetOp(method, receiver, args) ?? PY_OPS[method];
      if (def && method === 'find' && first && first.type === 'string') return null; // str.find / soup.find
    } else if (id === 'go') {
      if (method === 'Find') {
        def = this.hasMongo && first && /\b(ctx|context|Context\(\)|TODO\(\)|Background\(\))/.test(first.text)
          ? op('readMany', 'mongodb', 'none', 'mongo-go-driver')
          : op('readMany', 'sql', 'weak', 'gorm');
      } else def = GO_OPS[method];
    } else {
      def = this.builderOp(method, receiver, first)
        ?? (Object.prototype.hasOwnProperty.call(JS_OPS, method) ? JS_OPS[method] : undefined);
      if (def && first && this.spec.lambdas.includes(first.type)) return null; // arr.find(x => ...)
      if (def && (method === 'find' || method === 'findOne') && first && (first.type === 'string' || first.type === 'number')) return null;
    }
    // `toString`, `constructor`… would otherwise resolve to Object.prototype members in the op tables
    if (!def || typeof def.kind !== 'string' || Object.prototype.hasOwnProperty.call(Object.prototype, method)) return null;

    // raw query: require SQL-looking first argument or strong receiver hint
    const firstText = first ? stripQuotes(first.text) : '';
    const sqlArg = SQL_TEXT_RE.test(firstText);
    const hinted = HINT_RE.test(receiver);
    const capitalized = /^[A-Z]/.test(receiver.replace(/^(this|self)\./, ''));
    const isChainedFromCall = receiver.endsWith('()');
    if (def.kind === 'raw') {
      const plainString = !!first && this.spec.strings.includes(first.type) && !sqlArg;
      if (!sqlArg && !(hinted && args.length > 0 && !plainString)) return null;
    } else {
      if (def.hint === 'strong' && !hinted && !sqlArg) return null;
      const docSave = this.isJs && method === 'save' && args.length === 0 && (this.hasMongo || this.hasSql);
      if (def.hint === 'weak' && !hinted && !capitalized && !sqlArg && !docSave && !(id === 'go' && isChainedFromCall)) return null;
    }
    if (method === 'save' && this.isJs && args.length > 1) return null;

    // dedupe: if a call below us in the chain is itself a query, it owns the chain
    let down: TSNode | null = receiverNode;
    const downChain: ChainLink[] = [];
    while (down && this.spec.call.includes(down.type)) {
      const dci = this.callInfo(down);
      if (!dci || !dci.receiver) break;
      if (!quick && this.classify(down, true)) return null;
      downChain.push({ name: dci.method, args: dci.args?.text ?? '', node: down });
      down = dci.receiver;
    }
    if (quick) return { node, top: node, method, kind: def.kind, db: 'unknown', receiver, receiverText: '', args, argsText: '', chain: [], confidence: 'low' };

    // walk up the fluent chain: .select().lean().limit()
    const up: ChainLink[] = [];
    let top = node;
    for (;;) {
      const pp = this.parentCall(top);
      const pci = pp ? this.callInfo(pp) : null;
      if (!pp || !pci) break;
      up.push({ name: pci.method, args: pci.args?.text ?? '', node: pp });
      top = pp;
    }

    let db: Db = def.db === 'any' ? 'unknown' : def.db;
    if (def.db === 'any') {
      if (SQL_RECEIVER_RE.test(receiver) || sqlArg) db = 'sql';
      else if (/collection|mongo/i.test(receiver)) db = 'mongodb';
      else if (this.hasMongo && !this.hasSql) db = 'mongodb';
      else if (this.hasSql && !this.hasMongo) db = 'sql';
      else if (this.hasMongoose) db = 'mongodb';
    }
    if (def.kind === 'raw') db = 'sql';

    const confidence: Confidence = def.hint === 'none' || sqlArg ? 'high' : hinted ? 'medium' : 'low';
    const argsNode = ci.args;
    const q: QueryCall = {
      node, top, method, kind: def.kind, db, orm: def.orm ?? (this.hasMongoose && db === 'mongodb' && this.isJs ? 'mongoose' : undefined),
      receiver, receiverText: receiverNode.text, collection: this.collectionName(receiverNode), args, argsText: argsNode?.text ?? '',
      chain: [...downChain.reverse(), ...up], confidence,
    };
    if (this.isJs) this.refineBuilder(q);
    return q;
  }

  /**
   * `row.tags.count()`, `row.tags.filter(...)`: a query on a relation of the current row, which ignores
   * anything prefetched. `row.tags.all()` uses the prefetched rows, so it isn't one.
   */
  private djangoRelationOp(method: string, receiver: string, args: TSNode[]): OpDef | undefined {
    const m = /^(\w+)\.([a-z]\w*)$/.exec(receiver);
    if (!m || !this.rows.includes(m[1]) || !/\bdjango\b|rest_framework/.test(this.src)) return undefined;
    if (!args.length) return /^(count|exists|first|last)$/.test(method) ? op(method === 'count' ? 'count' : 'read', 'sql', 'none', 'django') : undefined;
    const keywords = args.every((a) => a.type === 'keyword_argument' || (a.type === 'call' && a.text.startsWith('Q(')) || a.type === 'binary_operator');
    if (/^(filter|exclude|get)$/.test(method) ? keywords : method === 'values_list' || method === 'order_by') return op(method === 'get' ? 'read' : 'readMany', 'sql', 'none', 'django');
    return undefined;
  }

  /** `matches.filter(event=e).exists()` where `matches = Event.objects.filter(...)`: runs a query each time. */
  private querysetOp(method: string, receiver: string, args: TSNode[]): OpDef | undefined {
    if (!/^(exists|count|first|last|get|aggregate|delete|update)$/.test(method)) return undefined;
    const m = /^([a-z_]\w*)((?:\.(?:filter|exclude|order_by|distinct|annotate|select_related)\(\))*)$/.exec(receiver);
    if (!m || !/\.objects\b/.test(this.src)) return undefined;
    if (/^(get|update)$/.test(method) ? !args.length || !args.every((a) => a.type === 'keyword_argument') : method !== 'aggregate' && args.length) return undefined;
    const made = [...this.src.matchAll(new RegExp(`(?:^|\\n)[ \\t]*${m[1]}\\s*=\\s*\\(?\\s*([^\\n]*)`, 'g'))].map((x) => x[1]);
    if (!made.length || !made.every((v) => /^[\w.]+\.objects\b/.test(v) && !/\.(get|first|last|count|exists|aggregate|values|values_list)\(/.test(v))) return undefined;
    return op(method === 'count' ? 'count' : method === 'delete' || method === 'update' ? 'write' : 'read', 'sql', 'none', 'django');
  }

  /** Query-builder entry points: Drizzle `db.select()`, Kysely `db.selectFrom('t')`, Supabase `supabase.from('t')`. */
  builderOp(method: string, receiver: string, first: TSNode | undefined): OpDef | undefined {
    const recv = receiver.replace(/^this\./, '');
    const stringArg = !!first && this.spec.strings.includes(first.type);
    if (this.hasDrizzle && /^(select|selectDistinct|selectDistinctOn)$/.test(method) && BUILDER_RECV_RE.test(recv)) {
      return op('readMany', 'sql', 'none', 'drizzle');
    }
    if ((this.hasKysely || BUILDER_RECV_RE.test(recv)) && /^(selectFrom|insertInto|replaceInto|updateTable|deleteFrom|mergeInto)$/.test(method) && (this.hasKysely || stringArg)) {
      return op(method === 'selectFrom' ? 'readMany' : 'write', 'sql', 'none', 'kysely');
    }
    if (this.hasSupabase && stringArg && !/storage|channel|realtime/i.test(recv)) {
      if (method === 'from') return op('readMany', 'sql', 'none', 'supabase');
      if (method === 'rpc') return op('read', 'sql', 'none', 'supabase');
    }
    return undefined;
  }

  /** Fill in table, ORM and the real operation for builder chains. */
  refineBuilder(q: QueryCall): void {
    const recv = q.receiver.replace(/^this\./, '');
    const firstName = (txt: string) => /^\(?\s*['"`]?([\w.]+)/.exec(txt)?.[1]?.split('.').pop();
    if (q.orm === 'supabase' && q.method === 'from') {
      q.collection = firstName(q.argsText);
      const op1 = q.chain.find((c) => c.node.endIndex > q.node.endIndex)?.name;
      if (op1 && /^(insert|upsert|update|delete)$/.test(op1)) q.kind = 'write';
      else if (this.chainHas(q, /^(single|maybeSingle)$/)) q.kind = 'read';
    } else if (q.orm === 'kysely') {
      q.collection = firstName(q.argsText);
      if (q.kind === 'readMany' && this.chainHas(q, /^(executeTakeFirst|executeTakeFirstOrThrow)$/)) q.kind = 'read';
    } else if (q.orm === 'drizzle') {
      const from = q.chain.find((c) => c.name === 'from');
      if (from) q.collection = firstName(from.args);
    } else if (this.hasDrizzle && BUILDER_RECV_RE.test(recv) && /^(insert|update|delete)$/.test(q.method)) {
      q.orm = 'drizzle';
      q.collection = firstName(q.argsText);
    } else if (this.hasDrizzle && /(^|\.)query\.\w+$/.test(recv) && q.orm === 'prisma') {
      q.orm = 'drizzle';
    }
  }

  // ------------------------------------------------------------- rules

  evaluate(q: QueryCall, ctx: Ctx): void {
    this.trackAssignment(q);
    this.recordShape(q, ctx);
    const target = q.collection ? `${q.collection}.${q.method}` : `${q.receiver}.${q.method}`;
    if (this.calls && !this.isSuppressed('QD006', q.node.startPosition.row + 1)) {
      this.calls.addQuery({
        target, line: q.node.startPosition.row + 1, db: q.db, batch: q.kind === 'batchWrite', confidence: q.confidence, shapeId: q.shapeId,
        write: q.kind === 'write' || q.kind === 'batchWrite' || (q.kind === 'raw' && /^\s*(insert|update|delete|replace)\b/i.test(q.args[0] ? stripQuotes(q.args[0].text) : '')),
      });
    }
    const loopInfo = ctx.loopLine ? ` (loop at line ${ctx.loopLine})` : '';

    // ---- loops ------------------------------------------------------
    const paginating = q.chain.some((c) => /^(skip|Skip|offset|Offset)$/.test(c.name) || (/^(Limit)$/.test(c.name) && c.args.includes(',')));
    if (ctx.depth > 0 && !paginating && !this.targetVariesPerIteration(q, ctx) && !this.endsLoop(q.node, ctx) && !this.onlyOnce(q.node, ctx) && !this.onlyBuilt(q)) {
      const rawWrite = q.kind === 'raw' && /^\s*(insert|update|delete|replace)\b/i.test(q.args[0] ? stripQuotes(q.args[0].text) : '');
      const nested = ctx.depth >= 2 ? ` It is nested ${ctx.depth} loops deep, so the number of queries grows multiplicatively.` : '';
      if (q.kind === 'write' || q.kind === 'batchWrite' || rawWrite) {
        this.add('QD003', q.node, q, {
          severity: q.kind === 'batchWrite' ? 'medium' : ctx.depth >= 2 ? 'critical' : 'high',
          message: `\`${target}()\` runs once per iteration${loopInfo}.${nested}`,
          fix: q.db === 'mongodb' ? 'Collect the operations in an array and send them with one bulkWrite()/insertMany() call.' : undefined,
        });
      } else if (ctx.over) {
        this.add('QD002', q.node, q, {
          severity: 'critical',
          message: `\`${target}()\` is executed for every row of \`${ctx.overVar ?? 'a previous query'}\`, which itself came from the database${loopInfo}.${nested}`,
          fix: this.batchFix(q),
        });
      } else {
        this.add('QD001', q.node, q, {
          severity: ctx.depth >= 2 ? 'critical' : 'high',
          message: `\`${target}()\` is called inside a loop${loopInfo} — one round-trip per item.${nested}`,
          fix: this.batchFix(q),
        });
      }
    }

    if (ctx.depth === 0 && ctx.walk && q.kind === 'read' && q.args.some((a) => this.identsOf(a).some((v) => ctx.walk!.vars.includes(v)))) {
      this.add('QD001', q.node, q, {
        severity: 'medium',
        message: `\`${target}()\` runs once per level while walking up the tree (loop at line ${ctx.walk.line}).`,
        fix: 'Load all the ancestors in one query with a recursive CTE ($graphLookup in MongoDB), or store the path on each row.',
      });
    }
    if (ctx.depth === 0 && ctx.perRow && q.confidence !== 'low' && q.db !== 'unknown') this.perRowFinding(q.node, q, target, ctx.perRow);

    if (q.db === 'mongodb') this.mongoRules(q);
    if (q.db === 'sql') this.sqlOrmRules(q);
    if (q.db === 'sql' && this.isJs) this.builderRules(q);
    if (q.db === 'sql' && q.kind !== 'write' && q.kind !== 'batchWrite') this.sqlExistenceRules(q);
    this.plugin?.extraRules?.(q, ctx, this);
  }

  /** QD007: a query in a method the framework calls for every row of a response. */
  private perRowFinding(node: TSNode, q: QueryCall, target: string, per: NonNullable<Ctx['perRow']>): void {
    this.add('QD007', node, q, {
      message: `\`${target}()\` is in \`${per.name}()\`, which ${per.kind === 'graphql' ? 'GraphQL calls for every parent object' : 'the serializer calls for every row'}: a list of N rows runs it N times.`,
      fix: PER_ROW_FIX[per.kind === 'graphql' ? 'js' : 'python'],
    });
    const f = this.findings[this.findings.length - 1];
    if (f?.ruleId === 'QD007') f.advisory = true;
  }

  recordShape(q: QueryCall, ctx: Ctx): void {
    const id = `${this.opts.relPath}:${q.node.startPosition.row + 1}:${q.node.startPosition.column + 1}`;
    q.shapeId = id;
    let filterKeys = this.shapeFilterKeys(q);
    let sortKeys = this.sortKeys(q);
    let collection = q.collection;
    let sql: string | undefined;
    if (q.kind === 'raw' && q.args[0] && this.spec.strings.includes(q.args[0].type)) {
      sql = stripQuotes(q.args[0].text.replace(/\$\{[^}]*\}/g, '?')).replace(/\s+/g, ' ').trim();
      const sh = sqlShape(sql);
      collection = sh.table;
      filterKeys = sh.filterKeys;
      sortKeys = sh.sortKeys;
    }
    const hasLimit = q.kind === 'read' || this.chainHas(q, /^(limit|Limit|take|first|First|one|get|Take|Last)$/)
      || /\b(limit|take|SetLimit|first)\b/.test(q.argsText) || (!!sql && /\blimit\b/i.test(sql));
    this.shapes.push({
      id, db: q.db, orm: q.orm, collection, method: q.method, kind: q.kind, filterKeys, sortKeys, hasLimit,
      inLoop: ctx.depth > 0, sql, file: this.opts.relPath, line: q.node.startPosition.row + 1,
    });
  }

  shapeFilterKeys(q: QueryCall): string[] {
    const pk = this.plugin?.filterKeys?.(q, this);
    if (pk) return pk;
    const clean = (k: string) => k.split('__')[0];
    // Prisma: { where: { ... } }
    if (q.orm === 'prisma' && q.args[0]?.type === 'object') {
      const where = q.args[0].namedChildren.find((c) => c.type === 'pair' && c.childForFieldName('key')?.text === 'where');
      const v = where?.childForFieldName('value');
      return v ? this.objectKeys(v) : [];
    }
    // Django / SQLAlchemy filter_by: keyword arguments, including chained filter() calls
    if (this.spec.id === 'python' && (q.orm === 'django' || q.orm === 'sqlalchemy')) {
      const txt = [q.argsText, ...q.chain.filter((c) => /^(filter|filter_by|get|exclude)$/.test(c.name)).map((c) => c.args)].join(' ');
      return [...new Set([...txt.matchAll(/(?:^|[(,\s])([a-z_][\w]*)\s*=(?!=)/gi)].map((m) => clean(m[1])))];
    }
    // GORM / xorm: Where("a = ? AND b > ?")
    if (q.orm === 'gorm' || this.spec.id === 'go') {
      const w = q.chain.filter((c) => /^(Where|And|Or)$/.test(c.name)).map((c) => c.args).join(' ');
      if (w) return sqlShape('select 1 from t where ' + stripQuotes(w.replace(/^\(|\)$/g, '').split(',')[0].trim())).filterKeys;
    }
    if (/^(findById|findByIdAndUpdate|findByIdAndDelete|findByIdAndRemove|findByPk|UpdateByID|findUnique)$/.test(q.method) && !this.filterKeys(q).length) return q.db === 'mongodb' ? ['_id'] : ['id'];
    return this.filterKeys(q);
  }

  /** Sort keys from .sort({ a: -1 }), .sort("a", -1), sort=[("a", -1)], SetSort(bson.D{{"a", -1}}), order_by("-a"). */
  sortKeys(q: QueryCall): SortKey[] {
    const out: SortKey[] = [];
    const dirOf = (v?: string): 1 | -1 => (v && /^(-1|['"]?desc(ending)?['"]?|pymongo\.DESCENDING|DESCENDING)$/i.test(v.trim()) ? -1 : 1);
    const links = q.chain.filter((c) => /^(sort|Sort|order_by|orderBy|Order)$/.test(c.name)).map((c) => c.args);
    const fromArgs = /\bSetSort\(([^)]*\))|\bsort\s*=\s*(\[[^\]]*\])/.exec(q.argsText);
    if (fromArgs) links.push(fromArgs[1] ?? fromArgs[2]);
    const prismaOrder = /orderBy\s*:\s*(\{[^}]*\}|\[[^\]]*\])/.exec(q.argsText);
    if (prismaOrder) links.push(prismaOrder[1]);
    for (const txt of links) {
      const obj = /\{([^{}]*)\}/.exec(txt);
      if (obj && /:/.test(obj[1])) {
        for (const part of obj[1].split(',')) {
          const [k, v] = part.split(':').map((x) => x.trim().replace(/['"]/g, ''));
          if (k && /^[\w.]+$/.test(k)) out.push({ key: k, dir: dirOf(v) });
        }
        continue;
      }
      for (const m of txt.matchAll(/["'](-?)([\w.]+)["']\s*(?:,\s*(-?1|pymongo\.\w+|[A-Z]+))?/g)) {
        out.push({ key: m[2], dir: m[1] === '-' ? -1 : dirOf(m[3]) });
      }
    }
    const seen = new Set<string>();
    return out.filter((k) => !seen.has(k.key) && seen.add(k.key));
  }

  /** `collections.map(c => c.deleteMany({}))` hits a different collection each time: not N+1. */
  targetVariesPerIteration(q: QueryCall, ctx: Ctx): boolean {
    const vars = ctx.loopVars ?? [];
    if (!vars.length) return false;
    const COLLECTIONISH = /(collection|coll\b|model|table|schema|repo|index|db\b|database|tenant|shard)/i;
    for (const v of vars) {
      const re = new RegExp(`(^|[^\\w$.])${v.replace(/\$/g, '\\$')}\\b`);
      if (!re.test(q.receiverText)) continue;
      // db.query[type].findMany(): another table each time
      if (new RegExp(`\\.query\\[\\s*${v.replace(/\$/g, '\\$')}\\s*\\]`).test(q.receiverText)) return true;
      if (COLLECTIONISH.test(v) || COLLECTIONISH.test(ctx.iterName ?? '') || /subclasses|models/i.test(ctx.iterName ?? '')) return true;
      if (/^[A-Z]/.test(v) && q.receiver.split('.')[0] === v) return true;
      if (new RegExp(`(collection|Collection|model|Model|table|Table)\\([^)]*\\b${v.replace(/\$/g, '\\$')}\\b`).test(q.receiverText)) return true;
    }
    return false;
  }

  batchFix(q: QueryCall): string | undefined {
    const pf = this.plugin?.batchFix?.(q);
    if (pf) return pf;
    if (q.db === 'mongodb') {
      const keys = this.filterKeys(q);
      const k = keys[0] ?? '_id';
      return `Collect the ${k} values first and run a single \`${q.collection ?? 'Model'}.find({ ${k}: { $in: values } })\`, then match results in memory with a Map. Or use $lookup in one aggregation.`;
    }
    if (q.orm === 'django') return 'Use select_related() / prefetch_related() on the outer queryset, or filter(id__in=ids) once.';
    if (q.orm === 'gorm') return 'Use Preload()/Joins() on the outer query or a single Where("id IN ?", ids).Find().';
    if (q.orm === 'prisma') return 'Use include/select relations on the outer query, or findMany({ where: { id: { in: ids } } }).';
    if (q.orm === 'drizzle') return 'Load the relation with `with: { … }` on the outer db.query call, or run one `db.select().from(t).where(inArray(t.id, ids))` and group the rows in memory.';
    if (q.orm === 'kysely') return "Run one query with `.where('id', 'in', ids)` (or a join) and group the rows in memory with a Map.";
    if (q.orm === 'supabase') return "Run one query with `.in('id', ids)`, or embed the relation in the outer select: `.select('*, author:profiles(*)')`.";
    if (q.db === 'sql') return 'Use a JOIN or a single `WHERE id IN (...)`/`= ANY($1)` query and group the rows in memory.';
    return undefined;
  }

  trackAssignment(q: QueryCall): void {
    let n: TSNode | null = q.top.parent;
    for (let i = 0; n && i < 4; i++) {
      if (['await_expression', 'parenthesized_expression', 'as_expression', 'non_null_expression', 'expression_list', 'await'].includes(n.type)) {
        n = n.parent;
        continue;
      }
      break;
    }
    if (!n) return;
    let target: TSNode | null = this.plugin?.assignTarget?.(q.top) ?? null;
    if (target) { /* plugin decided */ } else if (n.type === 'variable_declarator') target = n.childForFieldName('name');
    else if (n.type === 'assignment_expression' || n.type === 'assignment' || n.type === 'augmented_assignment') target = n.childForFieldName('left');
    else if (n.type === 'short_var_declaration' || n.type === 'assignment_statement') target = n.childForFieldName('left');
    if (!target) return;
    if (this.isJs && (target.type === 'object_pattern' || target.type === 'array_pattern')) {
      // const { data: rows } = await supabase.from('t').select()  /  const [rows] = await pool.query(...)
      for (const id of this.identsOf(target)) this.queryVars.add(id);
      return;
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(target.text.replace(/^[\s[{(]+/, '').replace(/^(this|self)\./, ''));
    if (name) this.queryVars.add(name[0]);
  }

  filterNode(q: QueryCall): TSNode | undefined {
    if (this.spec.id === 'go') return q.args[1];
    return q.args[0];
  }

  filterKeys(q: QueryCall): string[] {
    const f = this.filterNode(q);
    return f ? this.objectKeys(f) : [];
  }

  objectKeys(node: TSNode): string[] {
    const keys: string[] = [];
    const push = (k?: string | null) => {
      if (!k) return;
      const s = stripQuotes(k.trim());
      if (s && !s.startsWith('$') && /^[\w.]+$/.test(s)) keys.push(s);
    };
    if (node.type === 'object' || node.type === 'dictionary') {
      for (const c of node.namedChildren) if (c.type === 'pair') push(c.childForFieldName('key')?.text);
        else if (c.type === 'shorthand_property_identifier') push(c.text);
    } else if (node.type === 'composite_literal') {
      const body = node.childForFieldName('body');
      for (const c of body?.namedChildren ?? []) {
        if (c.type === 'keyed_element') push(c.namedChildren[0]?.text);
        else if (c.type === 'literal_value') push(c.namedChildren[0]?.text);
      }
    }
    return keys;
  }

  isEmptyFilter(node: TSNode | undefined): boolean {
    if (!node) return true;
    const t = node.text.replace(/\s+/g, '');
    return /^(\{\}|bson\.(M|D)\{\}|primitive\.(M|D)\{\}|dict\(\)|map\[string\](interface\{\}|any)\{\})$/.test(t);
  }

  chainHas(q: QueryCall, re: RegExp): boolean {
    return q.chain.some((c) => re.test(c.name));
  }

  mongoRules(q: QueryCall): void {
    const filter = this.filterNode(q);
    const allText = q.argsText + ' ' + q.chain.map((c) => `${c.name}${c.args}`).join(' ');
    const hasLimit = this.chainHas(q, /^(limit|Limit|first|next|batch_size)$/) || /\b(limit|SetLimit|\$limit)\b/.test(q.argsText);
    const isFind = q.method === 'find' || q.method === 'Find';

    if (isFind) {
      const streaming = this.chainHas(q, /^(cursor|stream|eachAsync|batchSize|batch_size)$/);
      const unknownOpts = this.spec.id === 'go' && q.args.slice(2).some((a) => a.type === 'identifier');
      if (this.isEmptyFilter(filter) && !hasLimit && !unknownOpts) {
        this.add('MQ001', q.node, q, {
          severity: streaming ? 'medium' : 'high',
          message: `\`${q.collection ?? q.receiver}.${q.method}()\` has an empty filter and no limit: it reads the whole collection${streaming ? ' (streamed via cursor, but still a full COLLSCAN)' : ''}.`,
        });
      }
      const hasProjection = this.chainHas(q, /^(select|project|projection|only)$/)
        || /projection|SetProjection/.test(allText)
        || (this.isJs && q.orm === 'mongoose' && q.args.length >= 2)
        || (this.spec.id === 'python' && q.args.length >= 2)
        || unknownOpts;
      if (!hasProjection && !this.isEmptyFilter(filter)) {
        this.add('MQ010', q.node, q, { message: `\`${q.collection ?? q.receiver}.${q.method}()\` returns full documents.` });
      }
    }

    const modelLike = /^[A-Z]/.test(q.receiver.replace(/^this\./, '')) || /model$/i.test(q.receiver);
    if (this.isJs && q.orm === 'mongoose' && modelLike && ['find', 'findOne', 'findById'].includes(q.method) && !this.chainHas(q, /^lean$/)) {
      const usesSave = this.chainHas(q, /^(save|populate)$/);
      if (!usesSave && q.method === 'find') {
        this.add('MQ011', q.node, q, { message: `\`${q.collection ?? q.receiver}.find()\` hydrates full Mongoose documents.`, confidence: 'low', autofix: this.leanFix(q) });
      }
    }

    // sort without limit
    const hasSort = this.chainHas(q, /^(sort|Sort)$/) || /\bSetSort\(|\bsort\s*=/.test(q.argsText);
    if ((isFind || q.kind === 'readMany') && hasSort && !hasLimit) {
      const keys = this.filterKeys(q);
      const sortLink = q.chain.find((c) => /^sort$/i.test(c.name));
      const sortKeys = sortLink
        ? (/\{([^}]*)\}/.exec(sortLink.args)?.[1] ?? '').split(',').map((s) => {
            const [k, v] = s.split(':').map((x) => x.trim().replace(/['"]/g, ''));
            return k ? `${k}: ${v === '-1' || v === 'desc' || v === 'descending' ? -1 : 1}` : '';
          }).filter(Boolean)
        : [];
      const idx = [...keys.map((k) => `${k}: 1`), ...sortKeys.filter((k) => !keys.includes(k.split(':')[0]))];
      this.add('MQ005', q.node, q, {
        message: `\`${q.collection ?? q.receiver}.${q.method}()\` sorts without a limit.`,
        fix: idx.length ? `Add .limit(n) and an index matching filter + sort (ESR order), e.g. createIndex({ ${idx.join(', ')} }).` : undefined,
      });
    }

    // skip pagination
    const skipLink = q.chain.find((c) => /^(skip|Skip)$/.test(c.name));
    const skipInArgs = /\bSetSkip\(|\bskip\s*=|["']?\$skip["']?\s*:/.test(q.argsText);
    if (skipLink || skipInArgs) {
      const lit = skipLink ? /^\(\s*(\d+)\s*\)$/.exec(skipLink.args) : null;
      if (!lit || Number(lit[1]) >= 1000) {
        this.add('MQ004', skipLink?.node ?? q.node, q, { message: 'Offset pagination with skip() gets slower for every page.' });
      }
    }

    // regex
    const regexIssue = this.regexIssue(q);
    if (regexIssue) this.add('MQ002', q.node, q, { message: regexIssue, severity: regexIssue.startsWith('Case-insensitive') ? 'medium' : undefined });

    // server-side JS
    if (/\$where|\$function|\$accumulator/.test(q.argsText) || /^(mapReduce|map_reduce|MapReduce)$/.test(q.method)) {
      this.add('MQ003', q.node, q, { message: 'Executes JavaScript on the server for each document; indexes cannot be used.' });
    }

    // negation as filter
    if (q.kind !== 'aggregate' && filter && /["']?\$(nin|ne|not)["']?\s*[:,]/.test(filter.text)) {
      this.add('MQ009', q.node, q, { message: 'Filter relies on $ne/$nin/$not, which are not selective.' });
    }

    // count for existence
    // count for existence (a count already limited to 1 is a cheap existence check)
    const goZero = this.spec.id === 'go' && q.kind === 'count' && this.countVarZeroOnly(q);
    if (q.kind === 'count' && q.method !== 'exists' && !hasLimit && (this.usedAsBoolean(q.top) || goZero)) {
      this.add('MQ008', q.node, q, { message: `\`${q.method}()\` result is only compared against 0.`, autofix: this.mongoCountFix(q, goZero) });
    }

    // aggregation pipeline order
    if (q.kind === 'aggregate' && filter) {
      const stages = this.pipelineStages(filter);
      if (stages) {
        const firstMatch = stages.findIndex((s) => s === 'match' || s === 'search' || s === 'geoNear');
        const heavy = stages.findIndex((s) => ['lookup', 'unwind', 'group', 'graphLookup', 'facet'].includes(s));
        if (heavy >= 0 && (firstMatch < 0 || firstMatch > heavy)) {
          this.add('MQ006', q.node, q, { message: `Pipeline runs $${stages[heavy]} before ${firstMatch < 0 ? 'any $match' : '$match'} (stages: ${stages.map((s) => '$' + s).join(' → ')}).` });
        }
        const sortIdx = stages.indexOf('sort');
        if (sortIdx >= 0 && !stages.slice(sortIdx).includes('limit') && !stages.slice(0, sortIdx).includes('group')) {
          this.add('MQ005', q.node, q, { message: 'Pipeline $sort without a following $limit.' });
        }
      }
    }

    // populate
    const pops = q.chain.filter((c) => c.name === 'populate');
    if (pops.length >= 3 || pops.some((p) => /populate\s*:/.test(p.args))) {
      this.add('MQ007', pops[0].node, q, { message: `${pops.length} populate() call(s)${pops.some((p) => /populate\s*:/.test(p.args)) ? ' with nested populate' : ''}: each path is an extra query.` });
    }
  }

  /**
   * Where to insert `.lean()`: after the last query-builder call, before exec()/then()/cursor().
   * Returns undefined when the file mutates documents (save, toObject, markModified...), because
   * lean() returns plain objects and those calls would break.
   */
  leanFix(q: QueryCall): Finding['autofix'] {
    if (/\.(save|toObject|toJSON|markModified|isModified|depopulate|validate|increment|\$set|\$inc|ownerDocument|\$isDeleted)\s*\(/.test(this.src)) return undefined;
    const TERMINAL = /^(exec|then|catch|finally|cursor|stream|eachAsync|countDocuments|count|explain|toArray|session|orFail)$/;
    let at = q.node;
    for (;;) {
      const p = at.parent;
      const pm = p ? this.spec.member[p.type] : undefined;
      if (!p || !pm || !same(p.childForFieldName(pm[0]), at)) break;
      const pp = p.parent;
      if (!pp || !this.spec.call.includes(pp.type) || !same(pp.childForFieldName('function'), p)) break;
      if (TERMINAL.test(p.childForFieldName(pm[1])?.text ?? '')) break;
      at = pp;
    }
    return { offset: at.endIndex, insert: '.lean()', description: 'append .lean()' };
  }

  /**
   * MQ008 autofix: cap the count at 1 so the server stops at the first match. Only when the result is
   * used purely as a 0 / non-0 test, so the outcome cannot change. Plugins supply theirs via add().
   */
  mongoCountFix(q: QueryCall, goZero: boolean): Autofix | undefined {
    if (this.plugin) return undefined;
    const last = q.args[q.args.length - 1];
    const description = 'limit the count to 1 (it is only compared with 0)';
    if (this.spec.id === 'go') {
      // only when the options package is already imported unaliased, and no options are passed yet
      if (!goZero || q.method !== 'CountDocuments' || q.args.length !== 2 || q.argsText.includes('...')) return undefined;
      if (!/^\s*(import\s+)?"go\.mongodb\.org\/mongo-driver(\/v2)?\/mongo\/options"/m.test(this.src)) return undefined;
      return { offset: last.endIndex, insert: ', options.Count().SetLimit(1)', description };
    }
    if (!this.existenceUse(q.top)) return undefined;
    if (this.spec.id === 'python') {
      if (q.method !== 'count_documents' || !last || q.args.some((a) => /splat/.test(a.type))) return undefined;
      return { offset: last.endIndex, insert: ', limit=1', description };
    }
    if (!this.isJs || q.method !== 'countDocuments' || q.args.length > 1 || q.args.some((a) => a.type === 'spread_element')) return undefined;
    const native = /collection/i.test(q.receiverText);
    const modelLike = /^[A-Z]/.test(q.receiver.replace(/^this\./, '')) || /model$/i.test(q.receiver);
    // Mongoose: Query#limit is passed through to countDocuments; older Model.countDocuments(filter, cb) has no options arg
    if (!native && modelLike) return q.orm === 'mongoose' ? { offset: q.node.endIndex, insert: '.limit(1)', description } : undefined;
    if (!native && this.hasMongoose) return undefined;
    // Node driver: countDocuments(filter, { limit })
    if (last) return { offset: last.endIndex, insert: ', { limit: 1 }', description };
    const args = this.callInfo(q.node)?.args;
    return args ? { offset: args.endIndex - 1, insert: '{}, { limit: 1 }', description } : undefined;
  }

  /**
   * How `expr` is used when it is only a "does at least one exist" test: as a condition, negated, or
   * compared with 0 / 1 (`> 0`, `!= 0`, `>= 1`, `== 0`, `< 1`, ...). `node` is what to rewrite (the
   * comparison when `cmp`, else `expr`); `none` is true when the test is for "no rows".
   */
  existenceUse(expr: TSNode): { node: TSNode; cmp: boolean; none: boolean } | null {
    let w = expr;
    while (w.parent && ['await_expression', 'parenthesized_expression', 'await'].includes(w.parent.type)) w = w.parent;
    const p = w.parent;
    if (!p) return null;
    if (p.type === 'binary_expression' || p.type === 'comparison_operator') {
      const ops = p.namedChildren.filter((c) => c.type !== 'comment');
      if (ops.length !== 2) return null;
      const mine = same(ops[0], w) ? 0 : same(ops[1], w) ? 1 : -1;
      if (mine < 0) return null;
      const o = this.src.slice(ops[0].endIndex, ops[1].startIndex).trim();
      const other = ops[1 - mine].text.trim();
      const key = mine === 0 ? `x${o}${other}` : `${other}${o}x`;
      if (['x>0', 'x!=0', 'x!==0', 'x>=1', '0<x', '0!=x', '0!==x', '1<=x'].includes(key)) return { node: p, cmp: true, none: false };
      if (['x==0', 'x===0', 'x<1', 'x<=0', '0==x', '0===x', '1>x', '0>=x'].includes(key)) return { node: p, cmp: true, none: true };
      return null;
    }
    const cond = p.type === 'conditional_expression' ? p.namedChildren[1] : p.childForFieldName('condition');
    if (['if_statement', 'elif_clause', 'while_statement', 'ternary_expression', 'conditional_expression'].includes(p.type) && same(cond, w)) return { node: expr, cmp: false, none: false };
    if (p.type === 'not_operator' || (p.type === 'unary_expression' && p.text.trim().startsWith('!'))) return { node: expr, cmp: false, none: true };
    return null;
  }

  /** Go: `n, err := c.CountDocuments(...)` or `.Count(&n)`, where every later use of `n` in the function is a 0 / non-0 test. */
  countVarZeroOnly(q: QueryCall): boolean {
    let name: string | undefined;
    if (q.method === 'Count') name = q.args.length === 1 ? /^&([A-Za-z_]\w*)$/.exec(q.args[0].text)?.[1] : undefined;
    else {
      const decl = q.top.parent?.type === 'expression_list' ? q.top.parent.parent : null;
      if (decl && /^(short_var_declaration|assignment_statement)$/.test(decl.type)) name = decl.childForFieldName('left')?.namedChildren[0]?.text;
    }
    if (!name || name === '_') return false;
    let fn = q.top.parent;
    while (fn && !this.spec.functions.includes(fn.type)) fn = fn.parent;
    const rest = this.src.slice(q.top.endIndex, fn ? fn.endIndex : this.src.length);
    const uses = rest.match(new RegExp(`(?<![\\w.])${name}\\b`, 'g'))?.length ?? 0;
    const zero = rest.match(new RegExp(`(?<![\\w.])${name}\\s*(?:(?:>|!=|==)\\s*0|>=\\s*1|<\\s*1)(?![\\w.])|\\b(?:0\\s*(?:<|!=|==)|1\\s*<=)\\s*${name}\\b`, 'g'))?.length ?? 0;
    return uses > 0 && uses === zero;
  }

  /** SQ009: an ORM count() whose result is only tested against 0 (JS/TS, Python, Go; plugins have their own). */
  sqlExistenceRules(q: QueryCall): void {
    if (this.plugin) return;
    if (this.spec.id === 'go') {
      if (q.method === 'Count' && this.countVarZeroOnly(q)) {
        this.add('SQ009', q.node, q, { message: '`Count(&n)` is only compared against 0.', fix: 'Use `.Select("1").Limit(1).Find(&rows)` and check RowsAffected, or SELECT EXISTS(...).' });
      }
      return;
    }
    if (this.isJs) {
      if (!/^(count|countBy)$/.test(q.method) || !this.existenceUse(q.top)) return;
      const fix = /prisma/i.test(q.receiver) ? 'Use `findFirst({ where, select: { id: true } })` and check for null.'
        : /repo|repository|manager|\bem\b/i.test(q.receiver) || q.orm === 'typeorm' ? 'Use `exists({ where })` / `existsBy(where)` (TypeORM 0.3) or `findOne({ where, select: { id: true } })`.'
        : 'Use `findOne({ where, attributes: ["id"] })` and check for null.';
      this.add('SQ009', q.node, q, { message: `\`${q.receiver}.${q.method}()\` result is only compared against 0.`, fix });
      return;
    }
    // Python: qs.count() / len(qs) on a Django queryset, query.count() in SQLAlchemy
    const top = this.callInfo(q.top);
    let expr: TSNode | null = null;
    let qs: TSNode | null = null;
    if (top?.method === 'count' && top.receiver && !this.argNodes(q.top).length) [expr, qs] = [q.top, top.receiver];
    else if (q.orm === 'django' && q.kind === 'readMany' && q.top.parent?.type === 'argument_list' && q.top.parent.namedChildren.length === 1
      && q.top.parent.parent?.childForFieldName('function')?.text === 'len') [expr, qs] = [q.top.parent.parent, q.top];
    const use = expr ? this.existenceUse(expr) : null;
    if (!expr || !qs || !use) return;
    const fixable = q.orm === 'django' && !this.chainHas(q, /^(annotate|union|intersection|difference|raw|extra)$/);
    this.add('SQ009', q.node, q, {
      message: `\`${expr.text.replace(/\s+/g, ' ').slice(0, 60)}\` is only compared against 0.`,
      fix: q.orm === 'sqlalchemy' ? 'Use `session.query(query.exists()).scalar()` or `query.first() is not None`.' : undefined,
      autofix: fixable ? this.djangoExistsFix(expr, qs, use) : undefined,
    });
  }

  /** `qs.count() > 0` / `len(qs) > 0` -> `qs.exists()`, `qs.count() == 0` -> `not qs.exists()`, `if qs.count():` -> `if qs.exists():`. */
  djangoExistsFix(expr: TSNode, qs: TSNode, use: { node: TSNode; cmp: boolean; none: boolean }): Autofix {
    const recv = this.src.slice(qs.startIndex, qs.endIndex);
    let insert = use.cmp && use.none ? `not ${recv}.exists()` : `${recv}.exists()`;
    const SAFE = /^(if_statement|elif_clause|while_statement|parenthesized_expression|expression_statement|return_statement|assignment|boolean_operator|assert_statement|argument_list|keyword_argument)$/;
    if (use.cmp && use.none && !SAFE.test(use.node.parent?.type ?? '')) insert = `(${insert})`;
    const n = use.cmp ? use.node : expr;
    return { offset: n.startIndex, deleteLength: n.endIndex - n.startIndex, insert, description: 'use .exists() instead of counting rows' };
  }

  regexIssue(q: QueryCall): string | null {
    const text = q.argsText;
    // JS regex literals
    for (const a of q.args) {
      const stack = [a];
      while (stack.length) {
        const n = stack.pop()!;
        if (n.type === 'regex') {
          const pat = n.childForFieldName('pattern')?.text ?? '';
          const flags = n.childForFieldName('flags')?.text ?? '';
          if (!pat.startsWith('^')) return `Regex /${pat}/${flags} is not anchored with ^ — it scans every key.`;
          if (flags.includes('i')) return `Case-insensitive regex /${pat}/i cannot use the index efficiently (anchored but case-insensitive).`;
        }
        stack.push(...n.namedChildren);
      }
    }
    const caseI = /\$options["']?\s*[:,]\s*["'`][^"'`]*i/.test(text) || /re\.(I|IGNORECASE)\b/.test(text) || /Options:\s*"[^"]*i/.test(text);
    const m = /["']?\$regex["']?\s*[:,]\s*([^,}\]\n]+)/.exec(text);
    if (m) {
      const v = m[1].trim();
      if (/^["'`]/.test(v)) {
        if (!/^["'`]\^/.test(v)) return `$regex ${v} is not anchored with ^ — it scans every key.`;
        if (caseI) return 'Case-insensitive $regex cannot use the index efficiently (anchored but case-insensitive).';
      } else return `$regex built from a variable (\`${v.slice(0, 40)}\`) — usually unanchored${caseI ? ' and case-insensitive' : ''}; this scans every key.`;
    }
    const ctor = /(new RegExp|re\.compile|primitive\.Regex\{\s*Pattern:)\s*\(?\s*([^,)}\n]+)/.exec(text);
    if (ctor) {
      const v = ctor[2].trim();
      if (!/^["'`]\^/.test(v)) return `Regex built with ${ctor[1]}(${v.slice(0, 40)}) is not anchored with ^ — it scans every key.`;
      if (caseI || /,\s*["'`][^"'`]*i/.test(text)) return 'Case-insensitive regex cannot use the index efficiently (anchored but case-insensitive).';
    }
    return null;
  }

  pipelineStages(node: TSNode): string[] | null {
    let elems: TSNode[] = [];
    if (node.type === 'array' || node.type === 'list') elems = node.namedChildren;
    else if (node.type === 'composite_literal') elems = node.childForFieldName('body')?.namedChildren ?? [];
    else return null;
    elems = elems.filter((e) => e.type !== 'comment');
    const stages: string[] = [];
    for (const e of elems) {
      const m = /["']?\$(\w+)["']?\s*[:,]/.exec(e.text);
      if (!m) return null; // spread / variable stage — unknown
      stages.push(m[1]);
    }
    return stages.length ? stages : null;
  }

  usedAsBoolean(top: TSNode): boolean {
    let n: TSNode | null = top.parent;
    while (n && ['await_expression', 'parenthesized_expression', 'await'].includes(n.type)) n = n.parent;
    if (!n) return false;
    if (n.type === 'unary_expression' && n.text.trim().startsWith('!')) return true;
    if (n.type === 'not_operator') return true;
    if (n.type === 'binary_expression' || n.type === 'comparison_operator') {
      return /(>|>=|===?|!==?|==|!=)\s*[01]\b|\b0\s*(<|===?|!==?)/.test(n.text);
    }
    if (n.type === 'if_statement' || n.type === 'ternary_expression' || n.type === 'conditional_expression') return true;
    return false;
  }

  sqlOrmRules(q: QueryCall): void {
    if (q.kind !== 'readMany') return;
    if (q.orm && BUILDER_ORMS.has(q.orm) && !(q.orm === 'drizzle' && q.method === 'findMany')) return;
    const hasWhere = this.chainHas(q, /^(where|Where|filter|filter_by|exclude|get|Joins)$/)
      || q.args.some((a) => /\b(where|take|limit|first|cursor)\b/.test(a.text));
    const hasLimit = this.chainHas(q, /^(limit|Limit|take|first|one|one_or_none|scalar|paginate|get)$/)
      || q.top.parent?.type === 'subscript' || q.top.parent?.type === 'slice';
    let unbounded = false;
    const pu = this.plugin?.unbounded?.(q, this);
    if (pu !== undefined) unbounded = pu;
    else if (q.orm === 'django') unbounded = q.method === 'all' && !hasLimit;
    else if (q.orm === 'sqlalchemy') unbounded = q.method === 'query' && !hasWhere && !hasLimit && this.chainHas(q, /^all$/);
    else if (q.orm === 'gorm') unbounded = q.chain.length === 0 && /^[a-z]\w*$/.test(q.receiver) && q.args.length <= 1;
    else if (this.isJs && ['findMany', 'findAll', 'find', 'findBy', 'findAndCount', 'getMany'].includes(q.method)) {
      const arg = q.args[0];
      // `find(tenantId, …)`, `find(options)` and `{ ...query }` may well filter: only report what is certain
      const unknown = arg && !this.isEmptyFilter(arg) && (arg.type !== 'object' || arg.namedChildren.some((c) => c.type === 'spread_element' || (c.type === 'shorthand_property_identifier' && !/^(select|include|omit|order|orderBy|relations|attributes|with|columns|distinct|transaction|withDeleted|lock|cache)$/.test(c.text)) || c.text.startsWith('$')));
      const argHasFilter = unknown || arg && !this.isEmptyFilter(arg) && /\b(where|take|limit|skip|first|last|cursor|id)\b|^\{\s*\w+\s*:/.test(arg.text);
      unbounded = !argHasFilter && !hasWhere && !hasLimit && (q.method !== 'getMany');
    }
    if (!unbounded) return;
    const assignedTo = q.top.parent?.type === 'assignment' ? q.top.parent.childForFieldName('left')?.text : undefined;
    if (q.orm === 'django' && assignedTo && /^(queryset|self\.queryset|model)$/.test(assignedTo)) return; // lazily paginated by DRF / CBVs
    this.add('SQ001', q.node, q, {
      message: `\`${q.receiver}.${q.method}()\` has no filter and no limit — loads the whole table.`,
      severity: q.orm === 'django' ? 'medium' : undefined,
    });
  }

  /** Drizzle / Kysely / Supabase chains and Prisma / Drizzle relation loading. */
  builderRules(q: QueryCall): void {
    const orm = q.orm ?? '';
    const chainText = q.chain.map((c) => `${c.name}${c.args}`).join(' ');

    // deeply nested include / with on list queries (to-one chains on a single row don't fan out)
    if ((orm === 'prisma' || orm === 'drizzle') && q.kind === 'readMany' && q.args[0]?.type === 'object') {
      const depth = this.relationDepth(q.args[0]);
      if (depth >= 3) {
        const key = orm === 'prisma' ? 'include' : 'with';
        this.add('SQ011', q.node, q, { message: `\`${q.receiver}.${q.method}()\` nests \`${key}\` ${depth} levels deep: every level is another query or join, and the result fans out multiplicatively.` });
      }
    }
    if (!BUILDER_ORMS.has(orm)) return;

    // leading-wildcard LIKE: ilike(col, `%${q}`), .where('name', 'like', '%x'), .ilike('name', '%x%')
    const wild = /\b(i?like)\(\s*[^,]+,\s*[`'"]%/.test(chainText + q.argsText)
      || /['"](i?like)['"]\s*,\s*[`'"]%/.test(chainText)
      || q.chain.some((c) => /^i?like$/.test(c.name) && /^\(\s*['"`][^'"`]+['"`]\s*,\s*[`'"]%/.test(c.args));
    if (wild) this.add('SQ003', q.node, q, { message: 'LIKE pattern starts with % — no index can be used.' });

    // offset pagination
    const off = q.chain.find((c) => c.name === 'offset') ?? (q.orm === 'drizzle' && /\boffset\s*:/.test(q.argsText) ? { name: 'offset', args: '', node: q.node } : undefined);
    if (off) {
      const lit = /^\(\s*(\d+)\s*\)$/.exec(off.args);
      if (!lit || Number(lit[1]) >= 1000) this.add('SQ005', off.node, q, { message: 'OFFSET-based pagination reads and discards all skipped rows.' });
    }

    // unbounded read
    if (q.kind !== 'readMany' || q.method === 'findMany') return;
    const allowed = NON_BOUNDING[orm];
    const after = q.chain.filter((c) => c.node.endIndex > q.node.endIndex);
    if (after.some((c) => !allowed.test(c.name))) return;
    if (orm === 'kysely' && !after.some((c) => c.name === 'execute')) return; // never executed here
    if (orm !== 'kysely') {
      let p = q.top.parent;
      while (p && p.type === 'parenthesized_expression') p = p.parent;
      if (!p || !['await_expression', 'return_statement'].includes(p.type)) return; // built conditionally / composed later
    }
    // .innerJoin(member, and(eq(member.userId, user.id), eq(member.orgId, orgId))): the join filters
    if (after.some((c) => c.name === 'innerJoin' && /\band\s*\(|\b(eq|inArray|gte?|lte?)\(\s*[\w.]+\s*,\s*([A-Za-z_]\w*\s*\)|['"`\d])/.test(c.args))) return;
    const selectArgs = orm === 'supabase' ? q.chain.find((c) => c.name === 'select')?.args ?? '' : orm === 'drizzle' ? q.argsText : chainText;
    if (/\b(count|countDistinct|sum|avg|min|max)\s*\(|fn\.|head\s*:\s*true|groupBy/.test(selectArgs + chainText)) return;
    this.add('SQ001', q.node, q, {
      message: `Query on \`${q.collection ?? q.receiver}\` has no filter and no limit — loads the whole table.`,
      fix: orm === 'supabase' ? 'Add a filter (.eq/.in/…) or bound it with .limit(n) / .range(from, to), using keyset pagination for large tables.'
        : 'Add a where clause, or bound it with .limit(n) and keyset pagination.',
    });
  }

  /** How many `include` / `with` levels an object literal nests (Prisma, Drizzle relational queries). */
  relationDepth(node: TSNode, guard = 0): number {
    if (node.type !== 'object' || guard > 10) return 0;
    let max = 0;
    for (const p of node.namedChildren) {
      if (p.type !== 'pair') continue;
      const v = p.childForFieldName('value');
      if (!v) continue;
      const isRel = /^['"]?(include|with)['"]?$/.test(p.childForFieldName('key')?.text ?? '');
      max = Math.max(max, (isRel ? 1 : 0) + this.relationDepth(v, guard + 1));
    }
    return max;
  }

  // ------------------------------------------------------------- raw SQL strings

  checkSqlString(node: TSNode): void {
    let txt = node.text;
    const dynamic = node.type === 'template_string' && /\$\{/.test(txt) || node.namedChildren.some((c) => c.type === 'interpolation');
    if (node.type === 'template_string') txt = txt.replace(/\$\{[^}]*\}/g, '?');
    txt = stripQuotes(txt).replace(/\s+/g, ' ').trim();
    if (!SQL_TEXT_RE.test(txt)) return;
    // a page or component that never runs SQL is showing it as an example
    if (this.spec.id === 'tsx' && !/\b(query|execute|sql|raw|prepare|\w*(query|execute)raw\w*)\s*(<[^>]*>\s*)?[(`]/i.test(this.src)) return;
    // prose like "Select a user from the list" is not SQL: need uppercase keywords or SQL syntax
    if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/.test(txt) && !/(\bwhere\b|\bjoin\b|\blimit\b|order by|group by|\bvalues\b|\$\d|\?|=|\*|`|"\w+"\.)/i.test(txt)) return;
    // text shown to people: JSX attributes, and sentences such as "Delete {contact} from this space's contacts?"
    if (node.parent?.type === 'jsx_attribute' || /^delete\s+(?!from\b)[^(]*?\{/i.test(txt) || /^[A-Z][a-z]+\b.*[a-z]\?(\s|$)/.test(txt)) return;
    if (/^select\b/i.test(txt) && !/\bfrom\b/i.test(txt)) return;
    if (/^(update)\b/i.test(txt) && !/\bset\b/i.test(txt)) return;
    if (/^(delete)\b/i.test(txt) && !/\bfrom\b/i.test(txt)) return;
    if (/^insert\b/i.test(txt) && !/\binto\b/i.test(txt)) return;
    const pseudo: QueryCall = { node, top: node, method: 'sql', kind: 'raw', db: 'sql', receiver: 'sql', receiverText: '', args: [], argsText: txt, chain: [], confidence: 'high' };
    if (!dynamic) {
      const sh = sqlShape(txt);
      const id = `${this.opts.relPath}:${node.startPosition.row + 1}:${node.startPosition.column + 1}:sql`;
      pseudo.shapeId = id;
      this.shapes.push({ id, db: 'sql', collection: sh.table, method: 'sql', kind: /^select|^with/i.test(txt) ? 'readMany' : 'write', filterKeys: sh.filterKeys, sortKeys: sh.sortKeys, hasLimit: sh.hasLimit, inLoop: false, sql: txt, file: this.opts.relPath, line: node.startPosition.row + 1 });
    }
    const concatenated = !!node.parent && ['binary_expression', 'concatenated_string', 'binary_operator'].includes(node.parent.type);

    if (/^select\s+(\w+\.)?\*\s+from\s+(?!\(|[\w".]+\s*\()/i.test(txt)) this.add('SQ002', node, pseudo, { message: `\`${txt.slice(0, 60)}\` selects every column.` });
    if (/\b(i?like)\s+['"]%/i.test(txt) || /\b(i?like)\s+(concat\(\s*)?['"]%['"]\s*(\|\||,|\+)/i.test(txt)) {
      this.add('SQ003', node, pseudo, { message: 'LIKE pattern starts with % — no index can be used.' });
    }
    // `SELECT ... FROM pg_control_system()` reads a function, and a base query gets its WHERE later
    const source = txt.replace(/\bextract\s*\([^)]*\)/gi, '').match(/\bfrom\s+([\w".]+)\s*(\()?/i);
    const key = node.parent?.childForFieldName('key')?.text ?? node.parent?.childForFieldName('name')?.text ?? '';
    const partial = !source || !!source[2] || /base|prefix|fragment|partial/i.test(key);
    if (!concatenated && !dynamic && !partial) {
      if (/^(update|delete)\b/i.test(txt) && !/\bwhere\b/i.test(txt)) {
        this.add('SQ004', node, pseudo, { message: `\`${txt.slice(0, 50)}\` has no WHERE clause — touches every row.`, severity: 'high' });
      } else if (/^select\b/i.test(txt) && !/\b(where|limit|top|fetch\s+first|group\s+by|join)\b/i.test(txt) && !/^select\s+(count|sum|avg|min|max|exists)\s*\(/i.test(txt) && !/^select\s+\?/.test(txt)) {
        this.add('SQ004', node, pseudo, { message: `\`${txt.slice(0, 50)}\` has no WHERE and no LIMIT — full table scan.`, severity: 'medium' });
      }
    }
    if (/\boffset\s+(\$\d+|\?|:\w+|@\w+|%s|\d{4,})/i.test(txt) || /\blimit\s+\S+\s*,\s*\S+/i.test(txt)) {
      this.add('SQ005', node, pseudo, { message: 'OFFSET-based pagination reads and discards all skipped rows.' });
    }
    if (/\b(where|and|or)\s+(lower|upper|date|year|month|day|coalesce|cast|substring|substr|trim|to_char|date_trunc|ifnull|isnull)\s*\(/i.test(txt)) {
      this.add('SQ006', node, pseudo, { message: 'Function wrapped around a column in WHERE makes it non-sargable.' });
    }
    if (/order\s+by\s+(rand|random|newid)\s*\(\s*\)/i.test(txt)) this.add('SQ007', node, pseudo, { message: 'ORDER BY random sorts the entire table.' });
    if (/\bnot\s+in\s*\(\s*select\b/i.test(txt)) this.add('SQ008', node, pseudo, { message: 'NOT IN (SELECT ...) — prefer NOT EXISTS.' });
  }

  // ------------------------------------------------------------- output

  add(ruleId: string, node: TSNode, q: QueryCall, o: { severity?: Severity; message: string; fix?: string; confidence?: Confidence; autofix?: Autofix }): void {
    const rule = RULE_MAP.get(ruleId)!;
    const line = node.startPosition.row + 1;
    const endRow = Math.min(node.endPosition.row, node.startPosition.row + 2);
    const snippet = this.lines.slice(node.startPosition.row, endRow + 1).map((l) => l.replace(/\s+$/, '')).join('\n').trim();
    const norm = snippet.replace(/\s+/g, ' ');
    const fingerprint = digest(`${ruleId}|${this.opts.relPath}|${norm}`).slice(0, 16);
    if (this.findings.some((f) => f.ruleId === ruleId && f.line === line && f.column === node.startPosition.column + 1)) return;
    // language plugins (Java, Ruby, PHP) can supply the autofix for the shared existence / iteration rules
    const autofix = o.autofix ?? (/^(MQ008|SQ009|SQ010)$/.test(ruleId) ? this.plugin?.autofix?.(ruleId, q, this) : undefined);
    this.findings.push({
      ruleId,
      title: rule.title,
      severity: o.severity ?? rule.severity,
      db: q.db,
      lang: this.opts.lang,
      file: this.opts.relPath,
      line,
      column: node.startPosition.column + 1,
      snippet,
      message: o.message,
      fix: o.fix ?? rule.fix,
      confidence: o.confidence ?? q.confidence,
      fingerprint,
      ...(q.shapeId ? { shapeId: q.shapeId } : {}),
      ...(autofix ? { autofix } : {}),
    });
  }

  applySuppressions(): Finding[] {
    return this.findings.filter((f) => !this.isSuppressed(f.ruleId, f.line));
  }

  /** A `querydig-ignore` comment on the line or the line above. */
  isSuppressed(ruleId: string, line: number): boolean {
    for (const ln of [line, line - 1]) {
      const m = IGNORE_RE.exec(this.lines[ln - 1] ?? '');
      if (m && (!m[1] || m[1].split(/[\s,]+/).includes(ruleId))) return true;
    }
    return false;
  }
}
