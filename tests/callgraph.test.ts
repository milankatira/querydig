import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderMarkdown, renderSarif } from '../src/report/formats.js';
import { parseJsonc } from '../src/resolve.js';
import { scan, type ScanOptions } from '../src/scan.js';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'querydig-cg-'));
  write(root, files);
  return root;
}
function write(root: string, files: Record<string, string>) {
  for (const [f, src] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), src);
  }
}
const paths = async (files: Record<string, string>, opts: Partial<ScanOptions> = {}) =>
  (await scan({ root: project(files), threads: 1, ...opts })).findings.filter((f) => f.ruleId === 'QD006');

const GET_USER = 'export async function getUser(id) { return prisma.user.findUnique({ where: { id } }); }\n';
const loop = (body: string, head = '') => `${head}\nexport async function run(orders) {\n  for (const o of orders) {\n    ${body}\n  }\n}\n`;

describe('QD006: finds queries behind function calls', () => {
  it('follows a call in the same file, and reports the path', async () => {
    const [f, ...rest] = await paths({ 'a.ts': loop('await getUser(o.id);', GET_USER) });
    expect(rest).toHaveLength(0);
    expect(f).toMatchObject({ file: 'a.ts', line: 5, severity: 'medium', advisory: true, db: 'sql' });
    expect(f.trace!.map((t) => `${t.file}:${t.line}`)).toEqual(['a.ts:5', 'a.ts:1']);
    expect(f.message).toContain('user.findUnique()');
  });

  it.each<[string, Record<string, string>]>([
    ['named import', { 'b.ts': GET_USER, 'a.ts': loop('await getUser(o.id);', "import { getUser } from './b';") }],
    ['aliased import with .js extension', { 'b.ts': GET_USER, 'a.ts': loop('await load(o.id);', "import { getUser as load } from './b.js';") }],
    ['default export', { 'b.ts': 'export default async (id) => prisma.user.findUnique({ where: { id } });', 'a.ts': loop('await load(o.id);', "import load from './b';") }],
    ['namespace import', { 'b.ts': GET_USER, 'a.ts': loop('await users.getUser(o.id);', "import * as users from './b';") }],
    ['index re-export', { 'lib/b.ts': GET_USER, 'lib/index.ts': "export * from './b';", 'a.ts': loop('await getUser(o.id);', "import { getUser } from './lib';") }],
    ['renamed re-export', { 'lib/b.ts': GET_USER, 'lib/index.ts': "export { getUser as find } from './b';", 'a.ts': loop('await find(o.id);', "import { find } from './lib';") }],
    ['tsconfig paths', { 'tsconfig.json': '{ // aliases\n "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }', 'src/b.ts': GET_USER, 'app/a.ts': loop('await getUser(o.id);', "import { getUser } from '@/b';") }],
    ['workspace package', { 'packages/db/package.json': '{"name":"@acme/db"}', 'packages/db/src/users.ts': GET_USER, 'apps/web/a.ts': loop('await getUser(o.id);', "import { getUser } from '@acme/db/users';") }],
    ['CommonJS exports', { 'b.js': 'const getUser = async (id) => prisma.user.findUnique({ where: { id } });\nmodule.exports = { getUser };', 'a.js': loop('await getUser(o.id);', "const { getUser } = require('./b');") }],
    ['CommonJS module object', { 'b.js': 'exports.getUser = async (id) => prisma.user.findUnique({ where: { id } });', 'a.js': loop('await b.getUser(o.id);', "const b = require('./b');") }],
    ['map callback', { 'b.ts': GET_USER, 'a.ts': "import { getUser } from './b';\nexport const run = (ids) => Promise.all(ids.map((id) => getUser(id)));" }],
    ['function passed to map', { 'b.ts': GET_USER, 'a.ts': "import { getUser } from './b';\nexport const run = (ids) => Promise.all(ids.map(getUser));" }],
    ['class method caller', { 'b.ts': GET_USER, 'a.ts': "import { getUser } from './b';\nexport class S { async run(ids) { for (const id of ids) { await getUser(id); } } }" }],
  ])('%s', async (_, files) => {
    expect(await paths(files)).toHaveLength(1);
  });

  it('follows several functions, with a lower severity for deep or conditional paths', async () => {
    const mid = "import { getUser } from './b';\nexport async function mid(id) { return await getUser(id); }";
    const top = "import { mid } from './mid';\nexport async function top(id) { return await mid(id); }";
    const [two] = await paths({ 'b.ts': GET_USER, 'mid.ts': mid, 'a.ts': loop('await mid(o.id);', "import { mid } from './mid';") });
    expect(two.severity).toBe('medium');
    const [three] = await paths({ 'b.ts': GET_USER, 'mid.ts': mid, 'top.ts': top, 'a.ts': loop('await top(o.id);', "import { top } from './top';") });
    expect(three.severity).toBe('low');
    expect(three.trace).toHaveLength(4);
    const [cond] = await paths({ 'a.ts': loop('await f(o);', 'async function f(o) { if (o.x) { await prisma.user.findUnique({ where: { id: o.id } }); } }') });
    expect(cond.severity).toBe('low');
    expect(cond.message).toContain('can run');
  });

  it('handles functions that call each other', async () => {
    const src = 'async function a(x) { await b(x); }\nasync function b(x) { await a(x); await prisma.user.findUnique({ where: { id: x } }); }\n';
    expect(await paths({ 'a.ts': loop('await a(o.id);', src) })).toHaveLength(1);
  });

  it('suggests loading a tree in one query for recursive functions', async () => {
    const [f] = await paths({ 'a.ts': 'async function walk(id) {\n  const kids = await prisma.folder.findMany({ where: { parentId: id } });\n  for (const k of kids) { await walk(k.id); }\n}\n' });
    expect(f.fix).toContain('whole tree');
  });

  it('suggests a bulk operation for writes', async () => {
    const [f] = await paths({ 'a.ts': loop('await add(o);', 'async function add(o) { await prisma.log.create({ data: o }); }') });
    expect(f.fix).toContain('bulk');
  });

  it('reports a wrapper defined in the loop once', async () => {
    const got = await paths({ 'a.ts': loop('const w = async () => getUser(o.id);\n    await w();', GET_USER) });
    expect(got.map((f) => f.line)).toEqual([5]);
  });
});

describe('QD006: stays quiet', () => {
  it.each<[string, string]>([
    ['batches', `${GET_USER}export async function run(ids) { for (const batch of chunk(ids, 100)) { await getUser(batch); } }`],
    ['stepped for loops', `${GET_USER}export async function run(ids) { for (let i = 0; i < ids.length; i += 100) { await getUser(ids.slice(i, i + 100)); } }`],
    ['retries', `${GET_USER}export async function run(id) { for (let attempt = 0; attempt < 3; attempt++) { await getUser(id); } }`],
    ['literal lists', `${GET_USER}export async function run() { for (const id of [1, 2]) { await getUser(id); } }`],
    ['cached functions', "const getUser = cache(async (id) => prisma.user.findUnique({ where: { id } }));\nexport async function run(ids) { for (const id of ids) { await getUser(id); } }"],
    ['"use cache" functions', "async function getUser(id) {\n  'use cache';\n  return prisma.user.findUnique({ where: { id } });\n}\nexport async function run(ids) { for (const id of ids) { await getUser(id); } }"],
    ['calls outside the loop', `${GET_USER}export async function run(ids) { const u = await getUser(1); for (const id of ids) { console.log(u, id); } }`],
    ['names declared twice', 'function a() { const f = async () => prisma.user.findMany({ take: 1 }); }\nfunction b() { const f = () => 1; }\nexport function run(xs) { for (const x of xs) { f(x); } }'],
    ['loop variables that shadow a function', `${GET_USER}export async function run(fns) { for (const getUser of fns) { await getUser(); } }`],
    ['functions without a query', 'const f = (x) => x + 1;\nexport const run = async (xs) => { await prisma.user.findFirst({ where: { id: 1 } }); return xs.map((x) => f(x)); };'],
    ['ignored calls', `${GET_USER}export async function run(ids) {\n  for (const id of ids) {\n    // querydig-ignore QD006\n    await getUser(id);\n  }\n}`],
    ['ignored queries', 'async function getUser(id) {\n  // querydig-ignore QD006 -- primary key, always cached\n  return prisma.user.findUnique({ where: { id } });\n}\nexport async function run(ids) { for (const id of ids) { await getUser(id); } }'],
  ])('%s', async (_, src) => {
    expect(await paths({ 'a.ts': src })).toEqual([]);
  });

  it('does not guess when an import is an external package', async () => {
    expect(await paths({ 'b.ts': GET_USER, 'a.ts': loop('await getUser(o.id);', "import { getUser } from 'some-sdk';") })).toEqual([]);
  });
});

describe('QD006: reporting', () => {
  const files = { 'b.ts': GET_USER, 'a.ts': loop('await getUser(o.id);', "import { getUser } from './b';") };

  it('is advisory until a severity is configured', async () => {
    const root = project(files);
    const s = await scan({ root, threads: 1 });
    expect(s.score).toBe(100);
    const on = await scan({ root, threads: 1, rules: { QD006: 'high' } });
    expect(on.findings[0]).toMatchObject({ ruleId: 'QD006', severity: 'high' });
    expect(on.findings[0].advisory).toBeUndefined();
    expect(on.score).toBeLessThan(100);
    expect((await scan({ root, threads: 1, rules: { QD006: 'off' } })).findings).toEqual([]);
  });

  it('puts the path in SARIF and Markdown', async () => {
    const s = await scan({ root: project(files), threads: 1 });
    const flow = JSON.parse(renderSarif(s)).runs[0].results[0].codeFlows[0].threadFlows[0].locations;
    expect(flow.map((l: any) => l.location.physicalLocation.artifactLocation.uri)).toEqual(['a.ts', 'b.ts']);
    expect(renderMarkdown(s)).toContain('`a.ts:4` → `b.ts:1`');
  });

  it('--files looks up helpers in other files but reports only the given ones', async () => {
    const root = project(files);
    const a = await scan({ root, threads: 1, files: [join(root, 'a.ts')] });
    expect(a.findings.map((f) => f.ruleId)).toEqual(['QD006']);
    expect(a.filesScanned).toBe(1);
    expect((await scan({ root, threads: 1, files: [join(root, 'b.ts')] })).findings).toEqual([]);
  });

  it('--diff reports an unchanged loop when the change adds a query to its helper', async () => {
    const root = project({ ...files, 'b.ts': 'export async function getUser(id) {\n  return { id };\n}\n' });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'pr');
    write(root, { 'b.ts': '// unrelated\nexport async function getUser(id) {\n  return { id };\n}\n' });
    git('commit', '-qam', 'comment');
    expect((await scan({ root, threads: 1, diff: 'main' })).findings).toEqual([]);

    write(root, { 'b.ts': 'export async function getUser(id) {\n  return prisma.user.findUnique({ where: { id } });\n}\n' });
    git('commit', '-qam', 'query');
    expect((await scan({ root, threads: 1, diff: 'main' })).findings.map((f) => `${f.ruleId} ${f.file}`)).toEqual(['QD006 a.ts']);

    // scanning a subfolder: untracked files are found too
    write(root, { 'app/new.ts': loop('await getUser(o.id);', GET_USER) });
    expect((await scan({ root: join(root, 'app'), threads: 1, diff: 'pr' })).findings.map((f) => f.file)).toEqual(['new.ts']);

    // the query was there before: an unrelated edit to the helper's file stays quiet
    git('checkout', '-qb', 'pr2');
    write(root, { 'b.ts': 'export async function getUser(id) {\n  return prisma.user.findUnique({ where: { id } });\n}\nexport const x = 1;\n' });
    expect((await scan({ root, threads: 1, diff: 'pr', ignore: ['app/**'] })).findings).toEqual([]);
  });
});

it('parseJsonc keeps comment markers inside strings', () => {
  expect(parseJsonc('{ /* c */ "a": ["@/*", "b//c"], // d\n }')).toEqual({ a: ['@/*', 'b//c'] });
});
