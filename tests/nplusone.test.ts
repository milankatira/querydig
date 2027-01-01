import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scan } from '../src/scan.js';

async function run(files: Record<string, string>, rules = ['QD001', 'QD002', 'QD006', 'QD007']) {
  const root = mkdtempSync(join(tmpdir(), 'querydig-np-'));
  for (const [f, src] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), src);
  }
  return (await scan({ root, threads: 1 })).findings.filter((f) => rules.includes(f.ruleId));
}
const ids = async (files: Record<string, string>) => (await run(files)).map((f) => f.ruleId);

const PY = 'from app.models import User\n\ndef get_user(pk):\n    return User.objects.get(pk=pk)\n';
const TS_SERVICE = 'export class UserService {\n  async load(id: string) { return prisma.user.findUnique({ where: { id } }); }\n}\n';

describe('QD006 in Python', () => {
  it.each<[string, Record<string, string>]>([
    ['same file', { 'a.py': `${PY}\ndef run(ids):\n    for i in ids:\n        get_user(i)\n` }],
    ['from import', { 'app/users.py': PY, 'app/a.py': 'from app.users import get_user\n\ndef run(ids):\n    return [get_user(i) for i in ids]\n' }],
    ['relative import', { 'app/users.py': PY, 'app/a.py': 'from .users import get_user as load\n\ndef run(ids):\n    return {i: load(i) for i in ids}\n' }],
    ['imported module', { 'app/users.py': PY, 'app/a.py': 'from app import users\n\ndef run(ids):\n    for i in ids:\n        users.get_user(i)\n' }],
    ['import as', { 'app/users.py': PY, 'app/a.py': 'import app.users as u\n\ndef run(ids):\n    for i in ids:\n        u.get_user(i)\n' }],
    ['re-export from __init__', { 'app/users/core.py': PY, 'app/users/__init__.py': 'from .core import get_user\n', 'app/a.py': 'from app.users import get_user\n\ndef run(ids):\n    for i in ids:\n        get_user(i)\n' }],
    ['import inside the function', { 'app/users.py': PY, 'app/a.py': 'def run(ids):\n    from app.users import get_user\n    for i in ids:\n        get_user(i)\n' }],
    ['source root', { 'src/app/__init__.py': '', 'src/app/users.py': PY, 'tools/a.py': 'from app.users import get_user\n\ndef run(ids):\n    for i in ids:\n        get_user(i)\n' }],
    ['self method', { 'a.py': 'class S:\n    def load(self, pk):\n        return User.objects.get(pk=pk)\n\n    def run(self, ids):\n        for i in ids:\n            self.load(i)\n' }],
    ['inherited method', { 'base.py': 'class Base:\n    def load(self, pk):\n        return User.objects.get(pk=pk)\n', 'a.py': 'from base import Base\n\nclass S(Base):\n    def run(self, ids):\n        for i in ids:\n            self.load(i)\n' }],
    ['class method', { 'm.py': 'class Dag:\n    @classmethod\n    def team(cls, pk):\n        return User.objects.get(pk=pk)\n', 'a.py': 'from m import Dag\n\ndef run(ids):\n    return {i: Dag.team(i) for i in ids}\n' }],
    ['shared object', { 'm.py': 'class UsersTable:\n    def load(self, pk):\n        return User.objects.get(pk=pk)\n\nUsers = UsersTable()\n', 'a.py': 'from m import Users\n\ndef run(ids):\n    for i in ids:\n        Users.load(i)\n' }],
    ['member set in __init__', { 'm.py': 'class Users:\n    def load(self, pk):\n        return User.objects.get(pk=pk)\n', 'a.py': 'from m import Users\n\nclass S:\n    def __init__(self):\n        self.users = Users()\n\n    def run(self, ids):\n        for i in ids:\n            self.users.load(i)\n' }],
  ])('follows: %s', async (_, files) => {
    expect(await ids(files)).toEqual(['QD006']);
  });

  it.each<[string, string]>([
    ['a cached function', `from functools import lru_cache\n\n@lru_cache\n${PY.split('\n\n')[1]}\ndef run(ids):\n    for i in ids:\n        get_user(i)\n`],
    ['a loop over batches', `${PY}\ndef run(ids):\n    for batch in chunked(ids, 500):\n        get_user(batch)\n`],
    ['a short literal list', `${PY}\ndef run():\n    for i in ["a", "b"]:\n        get_user(i)\n`],
    ['a call outside the loop', `${PY}\ndef run(ids):\n    u = get_user(1)\n    for i in ids:\n        print(u, i)\n`],
    ['a name declared twice', `${PY}\ndef get_user(pk):\n    return None\n\ndef run(ids):\n    for i in ids:\n        get_user(i)\n`],
    ['a method of an unknown object', `${PY}\ndef run(items):\n    for i in items:\n        i.get_user(1)\n`],
    ['the loop variable shadowing a function', `${PY}\ndef run(fns):\n    for get_user in fns:\n        get_user(1)\n`],
  ])('does not report %s', async (_, src) => {
    expect(await ids({ 'a.py': src })).toEqual([]);
  });
});

describe('QD006 through classes and services (JS/TS)', () => {
  const loop = (call: string) => `async run(ids: string[]) { for (const id of ids) { await ${call}; } }`;
  it.each<[string, Record<string, string>]>([
    ['this.method()', { 'a.ts': `export class S {\n  async load(id: string) { return prisma.user.findUnique({ where: { id } }); }\n  ${loop('this.load(id)')}\n}` }],
    ['injected service', { 'u.ts': TS_SERVICE, 'a.ts': `import { UserService } from './u';\nexport class S {\n  constructor(private readonly users: UserService) {}\n  ${loop('this.users.load(id)')}\n}` }],
    ['typed field', { 'u.ts': TS_SERVICE, 'a.ts': `import { UserService } from './u';\nexport class S {\n  private users = new UserService();\n  ${loop('this.users.load(id)')}\n}` }],
    ['inherited method', { 'u.ts': TS_SERVICE, 'a.ts': `import { UserService } from './u';\nexport class S extends UserService {\n  ${loop('this.load(id)')}\n}` }],
    ['static method', { 'u.ts': TS_SERVICE.replace('async load', 'static async load'), 'a.ts': "import { UserService } from './u';\nexport const run = (ids) => Promise.all(ids.map((id) => UserService.load(id)));" }],
    ['shared instance', { 'u.ts': `${TS_SERVICE}export const users = new UserService();`, 'a.ts': "import { users } from './u';\nexport const run = (ids) => Promise.all(ids.map(async (id) => users.load(id)));" }],
    ['service object', { 'u.ts': 'export const users = {\n  async load(id) { return prisma.user.findUnique({ where: { id } }); },\n};', 'a.ts': "import { users } from './u';\nexport const run = (ids) => Promise.all(ids.map(async (id) => users.load(id)));" }],
    ['service factory', { 'u.ts': 'export const users = (log) => ({\n  load: async (id) => prisma.user.findUnique({ where: { id } }),\n});', 'a.ts': "import { users } from './u';\nexport const run = (ids, log) => Promise.all(ids.map(async (id) => users(log).load(id)));" }],
  ])('follows: %s', async (_, files) => {
    expect(await ids(files)).toEqual(['QD006']);
  });

  it('does not mix up methods with the same name', async () => {
    expect(await ids({
      'u.ts': TS_SERVICE,
      'a.ts': `import { UserService } from './u';\nexport class Cache { async load(id: string) { return this.map.get(id); } }\nexport class S {\n  constructor(private readonly users: Cache) {}\n  ${loop('this.users.load(id)')}\n}`,
    })).toEqual([]);
  });
});

describe('QD007: queries in methods that run once per row', () => {
  const cls = (body: string, name = 'RoleSerializer(serializers.ModelSerializer)') => ({ 'a.py': `from django.db import models\n\nclass ${name}:\n${body}` });
  it.each<[string, Record<string, string>]>([
    ['get_* field', cls('    def get_members(self, role):\n        return list(Membership.objects.filter(role=role))\n')],
    ['a filtered relation', cls('    def get_projects(self, obj):\n        return list(obj.projects.values_list("id", flat=True))\n')],
    ['to_representation', cls('    def to_representation(self, instance):\n        n = Membership.objects.filter(role=instance).count()\n        return n\n')],
    ['decorated method', cls('    @extend_schema_field(str)\n    def get_level(self, org) -> str:\n        return Membership.objects.filter(org=org).first()\n')],
    ['GraphQL field', { 'a.ts': "@Resolver(() => View)\nexport class R {\n  @ResolveField(() => String)\n  async name(@Parent() view: View) { return prisma.obj.findUnique({ where: { id: view.id } }); }\n}" }],
  ])('reports: %s', async (_, files) => {
    const found = await run(files);
    expect(found.map((f) => f.ruleId)).toEqual(['QD007']);
    expect(found[0]).toMatchObject({ severity: 'medium', advisory: true });
  });

  it('follows a call from a field resolver', async () => {
    const [f, ...rest] = await run({ 'u.ts': TS_SERVICE, 'a.ts': "import { UserService } from './u';\nexport class R {\n  constructor(private readonly users: UserService) {}\n  @ResolveField(() => User)\n  async owner(@Parent() p: Post) { return this.users.load(p.ownerId); }\n}" });
    expect(rest).toHaveLength(0);
    expect(f.ruleId).toBe('QD006');
    expect(f.message).toContain('once per row');
  });

  it.each<[string, Record<string, string>]>([
    ['a prefetched relation', cls('    def get_members(self, role):\n        return list(role.members.all())\n')],
    ['the queryset of a serializer', cls('    def get_queryset(self, request):\n        return Membership.objects.filter(a=1)\n')],
    ['a bulk get_attrs', cls('    def get_attrs(self, item_list, user):\n        return Membership.objects.filter(role__in=item_list)\n')],
    ['create()', cls('    def create(self, validated):\n        return Membership.objects.filter(a=1).first()\n')],
    ['a view', cls('    def get_members(self, role):\n        return list(Membership.objects.filter(role=role))\n', 'RoleView(APIView)')],
    ['a GraphQL query', { 'a.ts': "export class R {\n  @Query(() => String)\n  async view(id: string) { return prisma.obj.findUnique({ where: { id } }); }\n}" }],
  ])('does not report %s', async (_, files) => {
    expect(await ids(files)).toEqual([]);
  });
});

describe('walking up a tree with one query per level', () => {
  it.each<[string, Record<string, string>]>([
    ['JS', { 'a.ts': 'export async function run(doc) {\n  let parentId = doc.parentId;\n  while (parentId) {\n    const parent = await Document.findByPk(parentId);\n    if (!parent) break;\n    parentId = parent.parentId;\n  }\n}' }],
    ['Python', { 'a.py': 'def run(doc):\n    parent_id = doc.parent_id\n    while parent_id:\n        p = Doc.objects.get(pk=parent_id)\n        parent_id = p.parent_id\n' }],
  ])('%s', async (_, files) => {
    const found = await run(files);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ ruleId: 'QD001', severity: 'medium' });
  });

  it.each<[string, string]>([
    ['cursor paging', 'export async function run() {\n  let cursor = first;\n  while (cursor) {\n    const page = await prisma.user.findFirst({ where: { id: cursor } });\n    cursor = page.parentCursor;\n  }\n}'],
    ['polling', 'export async function run(id) {\n  while (!done) {\n    const job = await prisma.job.findUnique({ where: { id } });\n    done = job.done;\n  }\n}'],
  ])('does not report %s', async (_, src) => {
    expect(await ids({ 'a.ts': src })).toEqual([]);
  });
});

describe('queries on a relation of the current row (Django)', () => {
  const run1 = (body: string) => ids({ 'a.py': `from django.db import models\n\ndef run(items):\n    for item in items:\n        ${body}\n` });
  it.each(['n = item.tiles.count()', 'x = item.tiles.filter(deleted=False)', 'x = item.tiles.exists()'])('reports %s', async (body) => {
    expect(await run1(body)).toEqual(['QD001']);
  });
  it.each(['n = item.name.count("a")', 'x = item.meta.get("key")', 'x = item.meta.values()', 'n = names.count()'])('does not report %s', async (body) => {
    expect(await run1(body)).toEqual([]);
  });
});

describe('false alarms', () => {
  // writes (QD003) count here too
  const all = async (files: Record<string, string>) => (await run(files, ['QD001', 'QD002', 'QD003', 'QD006', 'QD007'])).map((f) => f.ruleId);
  const ts = (body: string, head = '') => all({ 'a.ts': `${head}\nexport async function run(items) {\n  for (const item of items) {\n    ${body}\n  }\n}` });
  it.each<[string, string]>([
    ['a query right before return', 'if (item.ok) { await prisma.user.findUnique({ where: { id: item.id } }); return item; }'],
    ['a returned query', 'if (item.ok) return prisma.user.findUnique({ where: { id: item.id } });'],
    ['a query right before break', 'if (item.ok) { found = await prisma.user.findUnique({ where: { id: item.id } }); break; }'],
    ['the React Query cache', 'queryClient.getQueryCache().findAll([item.id]);'],
    ['Prisma SQL fragments', 'parts.push(Prisma.raw(item.column));'],
  ])('does not report %s', async (_, body) => {
    expect(await ts(body)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['Kysely SQL tree nodes', 'where = WhereNode.create(item);', "import { type SelectQueryNode, WhereNode } from 'kysely';"],
    ['Stripe API calls', 'await stripe.subscriptions.update(item.id, { metadata: {} });', "import Stripe from 'stripe';"],
    ['Stripe API calls through a wrapper', 'await request((client) => client.subscriptions.update(item.id, { metadata: {} }));', "import { StripeClient } from './stripe';"],
    ['tRPC client calls', 'await utils.client.skills.byName.query({ name: item.name });', ''],
  ])('does not report %s', async (_, body, head) => {
    expect(await ts(body, head)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a model named like a node', 'await WorkflowNode.create({ name: item.name });', "import { WorkflowNode } from './models';"],
    ['a subscriptions table in a file that uses Stripe', 'await prisma.subscription.update({ where: { id: item.id }, data: { a: 1 } });', "import Stripe from 'stripe';"],
    ['a database client', "await client.query('SELECT id FROM users WHERE id = $1', [item.id]);", "import Stripe from 'stripe';"],
  ])('still reports %s', async (_, body, head) => {
    expect(await ts(body, head)).toHaveLength(1);
  });

  it('still reports a query when only another branch leaves the loop', async () => {
    expect(await ts('if (!item.ok) return null;\n    await prisma.user.findUnique({ where: { id: item.id } });')).toEqual(['QD001']);
  });

  it('still reports a query returned from a map callback', async () => {
    expect(await ids({ 'a.ts': 'export const run = (xs) => Promise.all(xs.map(async (x) => { return prisma.user.findUnique({ where: { id: x } }); }));' })).toEqual(['QD001']);
  });

  it('still reports a query whose result can skip to the next item', async () => {
    expect(await ts('if (!(await prisma.user.findUnique({ where: { id: item.id } }))) continue;\n    return item;')).toEqual(['QD001']);
  });

  it('still reports a query before a break that only leaves the inner loop', async () => {
    expect(await ts('for (const t of item.tags) { await prisma.tag.findUnique({ where: { id: t } }); break; }')).toEqual(['QD001']);
  });

  it('still reports a query before a break that only leaves a while (true) inside the loop', async () => {
    expect(await ts('while (true) { await prisma.tag.findUnique({ where: { id: item.id } }); break; }')).toEqual(['QD001']);
  });

  it.each([
    ['with braces', "case 'a': { await prisma.tag.findUnique({ where: { id: item.id } }); break; }"],
    ['without braces', "case 'a': await prisma.tag.findUnique({ where: { id: item.id } }); break;"],
    ['inside an if', "case 'a': if (item.ok) { await prisma.tag.findUnique({ where: { id: item.id } }); break; }"],
  ])('still reports a query before a break that only leaves a switch, %s', async (_, body) => {
    expect(await ts(`switch (item.type) { ${body} }`)).toEqual(['QD001']);
  });

  it('does not report a query returned from a switch', async () => {
    expect(await ts("switch (item.type) { case 'a': { return prisma.tag.findUnique({ where: { id: item.id } }); } }")).toEqual([]);
  });

  it('lowers the severity of a call that takes a list of ids', async () => {
    const [f] = await run({ 'a.ts': 'const load = (ids) => prisma.user.findMany({ where: { id: { in: ids } } });\nexport async function run(teams) {\n  for (const t of teams) { const userIds = t.members; await load(userIds); }\n}' });
    expect(f).toMatchObject({ ruleId: 'QD006', severity: 'low' });
  });

  it('does not read interface text as SQL', async () => {
    expect(await run({ 'a.tsx': 'export const A = () => <Trans defaults="Delete {contact} from this space\'s contacts? Polls are not affected." />;' }, ['SQ004'])).toEqual([]);
    expect(await run({ 'a.ts': "db.query('DELETE FROM users');" }, ['SQ004'])).toHaveLength(1);
  });
});
