import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeSource } from '../src/analyzer.js';
import { renderTerminal } from '../src/report/terminal.js';
import { scan } from '../src/scan.js';
import type { LangId } from '../src/types.js';

const ids = async (src: string, lang: LangId = 'typescript') => (await analyzeSource(src, { relPath: `x.${lang}`, lang })).map((f) => f.ruleId);
const js = (body: string) => `import { PrismaClient } from '@prisma/client';\nconst prisma = new PrismaClient();\nexport async function run(ids, rows, batch, batches) { ${body} }`;
const LOOP = ['QD001', 'QD002', 'QD003'];
const loops = async (src: string, lang?: LangId) => (await ids(src, lang)).filter((r) => LOOP.includes(r));
const Q = 'await prisma.user.findMany({ where: { id: { in: part } } });';

describe('batch loops are the fix, not the problem', () => {
  it.each([
    ['chunk helper', `for (const part of chunkArray(ids, 500)) { ${Q} }`],
    ['lodash chunk', `for (const part of _.chunk(ids, 500)) { ${Q} }`],
    ['getBatches', `for (const part of getBatches([...new Set(ids)], SIZE)) { ${Q} }`],
    ['batches list', `await Promise.all(batches.map((part) => prisma.user.findMany({ where: { id: { in: part } } })));`],
    ['step by size', `for (let i = 0; i < ids.length; i += BATCH_SIZE) { const part = ids.slice(i, i + BATCH_SIZE); ${Q} }`],
    ['write per chunk', 'for (const part of chunk(ids, 500)) { await prisma.user.updateMany({ where: { id: { in: part } }, data: { a: 1 } }); }'],
    ['retry', `for (let attempt = 0; attempt < 3; attempt++) { const part = ids; ${Q} }`],
  ])('%s', async (_n, body) => expect(await loops(js(body))).toEqual([]));

  it('python range with a step', async () => {
    const py = (r: string) => `from pymongo import MongoClient\ndb = MongoClient().app\ndef run(ids):\n    for i in ${r}:\n        db.users.insert_one({"i": ids[i]})\n`;
    expect(await loops(py('range(0, len(ids), 500)'), 'python')).toEqual([]);
    expect(await loops(py('range(len(ids))'), 'python')).toEqual(['QD003']);
  });
});

describe('per-item loops are still reported', () => {
  const one = (v: string) => `await prisma.user.findUnique({ where: { id: ${v} } });`;
  it.each([
    ['plain loop', `for (const id of ids) { ${one('id')} }`],
    ['rows of a batch', `for (const row of batch) { ${one('row.id')} }`],
    ['rows of a batch, callback', 'await Promise.all(batch.map((row) => prisma.user.findUnique({ where: { id: row.id } })));'],
    ['indexed rows of a batch', `for (let i = 0; i < batch.length; i++) { ${one('batch[i]')} }`],
    ['item loop inside a chunk loop', `for (const part of chunk(ids, 100)) { for (const id of part) { ${one('id')} } }`],
    ['records called batches', `for (const b of batches) { ${one('b.ownerId')} }`],
  ])('%s', async (_n, body) => expect(await loops(js(body))).toEqual(['QD001']));
});

describe('SQ001 only reports reads that are certainly unbounded', () => {
  const repo = (call: string) => `import { Repository } from 'typeorm';\nexport class S { constructor(private userRepository: Repository<User>) {}\n async run(tenantId, options, query) { return this.userRepository.${call}; } }`;
  it.each(['find(tenantId)', "find(tenantId, { order: { id: 'ASC' } })", 'find(options)', 'find({ ...query })', 'find({ tenantId })'])('skips %s', async (c) => {
    expect(await ids(repo(c))).not.toContain('SQ001');
  });
  it.each(['find()', 'find({})', 'find({ order, relations })'])('reports %s', async (c) => expect(await ids(repo(c))).toContain('SQ001'));
});

describe('scan scope', () => {
  const project = (files: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'querydig-trust-'));
    for (const f of files) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), js('for (const id of ids) { await prisma.user.findUnique({ where: { id } }); }'));
    }
    return root;
  };
  const oneOff = ['prisma/seed.ts', 'scripts/fix.ts', 'src/__fixtures__/a.ts', 'src/backfill-users.ts'];
  it('skips one-off code unless asked', async () => {
    const root = project(['src/app.ts', ...oneOff]);
    expect((await scan({ root })).findings.map((f) => f.file)).toEqual(['src/app.ts']);
    expect((await scan({ root, includeTests: true })).filesScanned).toBe(5);
  });
  it('does not call an empty folder clean', async () => {
    const s = await scan({ root: project([]) });
    const text = renderTerminal(s);
    expect(text).toContain('nothing was checked');
    expect(text).not.toContain('No query performance issues found');
    expect(text).not.toContain('Show off');
    expect(renderTerminal(s, { partial: true })).toContain('No changed or selected files');
  });
});
