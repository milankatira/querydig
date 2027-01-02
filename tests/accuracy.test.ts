import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scan } from '../src/scan.js';

async function run(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'querydig-acc-'));
  for (const [f, src] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), src);
  }
  return (await scan({ root, threads: 1 })).findings;
}
const ids = async (files: Record<string, string>) => (await run(files)).map((f) => f.ruleId);

describe('QD008: a list serialized without loading its relations', () => {
  const SERIALIZERS = `from rest_framework import serializers

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User

class TagSerializer(serializers.ModelSerializer):
    owner = UserSerializer(read_only=True)

class MemberSerializer(serializers.ModelSerializer):
    user = UserSerializer(read_only=True)
    tags = TagSerializer(many=True, read_only=True)
    plan_name = serializers.CharField(source="plan.name")
`;
  const view = (body: string, base = 'viewsets.ModelViewSet') => ({
    'app/serializers.py': SERIALIZERS,
    'app/views.py': `from rest_framework import viewsets\nfrom app.serializers import MemberSerializer\nfrom app.models import Member\n\nclass MemberViewSet(${base}):\n    serializer_class = MemberSerializer\n${body}`,
  });
  const qd8 = async (files: Record<string, string>) => (await run(files)).filter((f) => f.ruleId === 'QD008');

  it('names every relation that is missing, across files', async () => {
    const [f, ...rest] = await qd8(view('    queryset = Member.objects.all()\n'));
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ file: 'app/views.py', line: 7, advisory: true });
    expect(f.fix).toContain('.select_related("user", "plan").prefetch_related("tags")');
  });

  it('finds the relations of a nested serializer', async () => {
    const [f] = await qd8(view('    queryset = Member.objects.select_related("user", "plan").prefetch_related("tags")\n'));
    expect(f.message).toContain('`tags__owner`');
  });

  it('reads get_queryset and serializers called with many=True', async () => {
    expect(await qd8(view('    def get_queryset(self):\n        return Member.objects.filter(team=self.team)\n'))).toHaveLength(1);
    const call = { ...view(''), 'app/views.py': 'from app.serializers import MemberSerializer\nfrom app.models import Member\n\ndef members(request):\n    rows = Member.objects.filter(active=True)\n    rows = rows.order_by("id")\n    return Response(MemberSerializer(rows, many=True).data)\n' };
    expect(await qd8(call)).toHaveLength(1);
  });

  const BASE = (load = '') => `from rest_framework.viewsets import ModelViewSet\n\nclass BaseViewSet(ModelViewSet):\n    def get_queryset(self):\n        return self.model.objects.all()${load}\n`;
  const shared = (load = '') => ({
    ...view('', 'BaseViewSet'), 'app/base.py': BASE(load),
    'app/views.py': 'from app.base import BaseViewSet\nfrom app.serializers import MemberSerializer\nfrom app.models import Member\n\nclass MemberViewSet(BaseViewSet):\n    serializer_class = MemberSerializer\n    model = Member\n\n    def get_queryset(self):\n        return self.filter_queryset(super().get_queryset().filter(team=1).select_related("user"))\n',
  });
  it('follows a shared base view and related managers', async () => {
    const [f] = await qd8(shared());
    expect(f.message).toContain('reads `tags`, `plan` for every row, but the `Member` queryset');
    expect(await qd8(shared('.select_related("plan").prefetch_related("tags")'))).toEqual([]);
    expect(await qd8(view('    def get_queryset(self):\n        return self.request.event.members.all()\n'))).toHaveLength(1);
    expect(await qd8(view(`    def get_queryset(self):\n        return self.request.event.members.select_related(${'"user", "plan").prefetch_related("tags__owner"'})\n`))).toEqual([]);
  });

  const ALL = '"user", "plan").prefetch_related("tags__owner"';
  it.each<[string, string, string?]>([
    ['everything loaded', `    queryset = Member.objects.select_related(${ALL})\n`],
    ['loaded in get_queryset', `    queryset = Member.objects.all()\n    def get_queryset(self):\n        return super().get_queryset().select_related(${ALL})\n`],
    ['loaded in a hook of the base class', `    queryset = Member.objects.all()\n    def safely_get_queryset(self, queryset):\n        return queryset.select_related(${ALL})\n`],
    ['a Prefetch with its own queryset', '    queryset = Member.objects.select_related("user", "plan").prefetch_related(Prefetch("tags", queryset=Tag.objects.select_related("owner")))\n'],
    ['relations chosen elsewhere', '    queryset = Member.objects.prefetch_related(*member_prefetches())\n'],
    ['a helper that may load them', '    def get_queryset(self):\n        qs = Member.objects.all()\n        return with_relations(qs)\n'],
    ['select_related() without names', '    queryset = Member.objects.select_related()\n'],
    ['rows that were just created', '    queryset = Member.objects.bulk_create(rows)\n'],
    ['a detail view', '    queryset = Member.objects.all()\n', 'generics.RetrieveAPIView'],
    ['its own list()', '    queryset = Member.objects.all()\n    def list(self, request):\n        return Response([])\n'],
  ])('does not report %s', async (_, body, base) => {
    expect(await qd8(view(body, base))).toEqual([]);
  });

  it('does not report nested plain data, write-only fields or an ignored line', async () => {
    const plain = 'from rest_framework import serializers, viewsets\n\nclass PointSerializer(serializers.Serializer):\n    x = serializers.IntegerField()\n\nclass UserSerializer(serializers.ModelSerializer):\n    pass\n\nclass PlaceSerializer(serializers.ModelSerializer):\n    point = PointSerializer()\n    owner = UserSerializer(write_only=True)\n\nclass PlaceViewSet(viewsets.ModelViewSet):\n    serializer_class = PlaceSerializer\n    queryset = Place.objects.all()\n';
    expect(await qd8({ 'a.py': plain })).toEqual([]);
    expect(await qd8(view('    queryset = Member.objects.all()  # querydig-ignore QD008\n'))).toEqual([]);
  });
});

describe('queryset kept in a variable (Django)', () => {
  const loop = (made: string, body: string) => ids({ 'a.py': `from app.models import Event\n\ndef run(names):\n    rows = ${made}\n    for name in names:\n        ${body}\n` });
  it('reports a query on it in a loop', async () => {
    expect(await loop('Event.objects.filter(team=1)', 'x = rows.filter(event=name).exists()')).toContain('QD001');
  });
  it.each([
    ['list(Event.objects.filter(team=1))', 'x = rows.count(name)'],
    ['{}', 'x = rows.get(name)'],
    ['Event.objects.values_list("id", flat=True)', 'x = rows.get(name)'],
    ['Event.objects.filter(team=1)', 'rows = rows.filter(event=name)'],
  ])('does not report %s with %s', async (made, body) => {
    expect(await loop(made, body)).not.toContain('QD001');
  });
});

describe('false alarms found in real projects', () => {
  const Q = 'await prisma.user.findUnique({ where: { id: item.id } });';
  it.each<[string, string]>([
    ['a few tries', `export async function f(item) { for (let i = 0; i < 3; i++) { ${Q} } }`],
    ['one page of a loop', `export async function f(item, n) { for (let page = 1; page <= n; page++) { if (page === 1) { ${Q} } } }`],
    ['a tRPC procedure', 'export async function f(client, ids) { for (const id of ids) await client.posts.byId.query({ id }); }'],
    ['a Docker container', "import Docker from 'dockerode';\nexport async function f(ids) { for (const id of ids) { const container = docker.getContainer(id); await container.update({ Memory: 1 }); } }"],
    ['another table each time', "import { drizzle } from 'drizzle-orm';\nexport const f = (types) => Promise.all(types.map((type) => db.query[type].findMany({ limit: 1 })));"],
    ['a subquery that is only built', "import { eq } from 'drizzle-orm';\nexport function f(fields) { for (const x of fields) { const sub = db.select({ id: t.id }).from(t).where(eq(t.id, x)); x.sub = sub.as('s'); } }"],
  ])('does not report %s', async (_, src) => {
    expect((await ids({ 'a.ts': src })).filter((r) => r.startsWith('QD'))).toEqual([]);
  });

  it.each<[string, string]>([
    ['a loop over n rows', `export async function f(item, n) { for (let i = 0; i < n; i++) { ${Q} } }`],
    ['a database client', "export async function f(client, ids) { for (const id of ids) await client.query({ text: 'SELECT a FROM t WHERE id = $1', values: [id] }); }"],
    ['a Drizzle query that is awaited', "import { eq } from 'drizzle-orm';\nexport async function f(ids) { for (const id of ids) { const rows = await db.select({ id: t.id }).from(t).where(eq(t.id, id)); use(rows); } }"],
    ['Drizzle queries collected for Promise.all', "import { eq } from 'drizzle-orm';\nexport function f(ids) { const all = []; for (const id of ids) all.push(db.select({ id: t.id }).from(t).where(eq(t.id, id))); return Promise.all(all); }"],
  ])('still reports %s', async (_, src) => {
    expect((await ids({ 'a.ts': src })).filter((r) => r.startsWith('QD'))).toEqual(['QD001']);
  });

  it('only reports GraphQL fields that depend on their parent', async () => {
    const field = (params: string, arg: string) => ids({ 'a.ts': `class TeamResolver {\n  @ResolveField(() => Number)\n  async total(${params}) { return prisma.user.count({ where: { team: ${arg} } }); }\n}` });
    expect(await field('@Parent() team: Team', 'team.id')).toEqual(['QD007']);
    expect(await field('', '1')).toEqual([]);
  });

  it('does not treat example SQL or a base query as a full scan', async () => {
    const sql = async (f: string, src: string) => (await ids({ [f]: src })).filter((r) => r.startsWith('SQ'));
    expect(await sql('a.tsx', 'export const Guide = () => <Code text={`SELECT * FROM runs WHERE a = 1`} />;')).toEqual([]);
    expect(await sql('a.ts', "export const q = { baseQuery: 'SELECT id FROM runs' };")).toEqual([]);
    expect(await sql('a.ts', "db.query('SELECT system_identifier FROM pg_control_system()');")).toEqual([]);
    expect(await sql('a.ts', "db.query('SELECT id FROM runs');")).toEqual(['SQ004']);
    expect(await sql('a.tsx', "export const Page = async () => { const rows = await db.query('SELECT id FROM runs'); return rows; };")).toEqual(['SQ004']);
  });
});
