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
    ['IndexedDB', "export const f = (tx, ids) => { const objectStore = tx.objectStore('docs'); for (const id of ids) { objectStore.delete(id); tx.objectStore('logs').delete(id); } };"],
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

describe('QD004: relations confirmed by the model in another file', () => {
  const MODELS = `from django.db import models

class Base(models.Model):
    owner = models.ForeignKey("auth.User", on_delete=models.CASCADE)

class Project(Base):
    team = models.ForeignKey(Team, on_delete=models.CASCADE)
    note = models.TextField()
`;
  const qd4 = async (body: string, models = MODELS, head = '') =>
    (await run({ 'app/models.py': models, 'app/tasks.py': `from app.models import Project\n${head}\ndef job(ids):\n${body}` })).filter((f) => f.ruleId === 'QD004');

  it.each<[string, string]>([
    ['a loop', '    for p in Project.objects.filter(id__in=ids):\n        send(p.team)\n'],
    ['a comprehension over a variable', '    rows = Project.objects.filter(id__in=ids)\n    return [p.team for p in rows]\n'],
    ['list() and an inherited key', '    rows = list(Project.objects.filter(id__in=ids).select_related("team"))\n    for p in rows:\n        send(p.owner)\n'],
  ])('reports %s', async (_, body) => {
    expect(await qd4(body)).toHaveLength(1);
  });

  it.each<[string, string]>([
    ['a plain column', '    for p in Project.objects.filter(id__in=ids):\n        send(p.note)\n'],
    ['the id of the relation', '    for p in Project.objects.filter(id__in=ids):\n        send(p.team_id)\n'],
    ['a loaded relation', '    for p in Project.objects.filter(id__in=ids).select_related("team"):\n        send(p.team)\n'],
    ['a relation loaded in a later step', '    rows = Project.objects.all()\n    rows = rows.select_related("team")\n    for p in rows:\n        send(p.team)\n'],
    ['a relation that is set first', '    for p in Project.objects.filter(id__in=ids):\n        p.team = None\n        send(p.team)\n'],
    ['a custom queryset method', '    for p in Project.objects.with_team():\n        send(p.team)\n'],
    ['rows passed in by the caller', '    for p in ids:\n        send(p.team)\n'],
  ])('does not report %s', async (_, body) => {
    expect(await qd4(body)).toEqual([]);
  });

  it('knows a default manager that loads relations', async () => {
    const models = MODELS.replace('class Project(Base):', 'class ProjectManager(models.Manager):\n    def get_queryset(self):\n        return super().get_queryset().select_related("team")\n\nclass Project(Base):\n    objects = ProjectManager()');
    expect(await qd4('    for p in Project.objects.filter(id__in=ids):\n        send(p.team)\n', models)).toEqual([]);
  });

  it('follows a property, a method and a function that always read the relation', async () => {
    const models = MODELS + `
    @property
    def label(self):
        return f"{self.team.name}: {self.note}"

    @property
    def maybe(self):
        if self.note:
            return self.team.name
        return ""
`;
    const loop = (body: string) => `    for p in Project.objects.filter(id__in=ids):\n        ${body}\n`;
    const helper = 'def notify(project, kind):\n    send(project.team, kind)\n\ndef maybe(project):\n    if project.note:\n        send(project.team)\n';
    const [f] = await qd4(loop('send(p.label)'), models);
    expect(f.message).toContain('`p.team` is lazy-loaded');
    expect(f.message).toContain('`p.label` reads it');
    expect(await qd4(loop('send(p.maybe)'), models)).toEqual([]);
    expect(await qd4(loop('notify(p, 1)'), MODELS, helper)).toHaveLength(1);
    expect(await qd4(loop('notify(project=p, kind=1)'), MODELS, helper)).toHaveLength(1);
    expect(await qd4(loop('maybe(p)'), MODELS, helper)).toEqual([]);
  });

  it('drops a guess that no model supports, and keeps one that a model does', async () => {
    const two = (rel: string) => `    rows = Project.objects.filter(id__in=ids)\n    for p in rows:\n        send(p.${rel}.name)\n`;
    expect(await qd4(two('lhs'))).toEqual([]);
    expect(await qd4(two('team'))).toHaveLength(1);
    expect(await qd4(two('region_id'), MODELS + '    region_id = HybridCloudForeignKey("x.Region")\n')).toEqual([]);
  });

  it('reads SQLAlchemy relationships', async () => {
    const models = 'class Run(Base):\n    dag = relationship("Dag")\n    asset = relationship("Asset")\n    tags = relationship("Tag", lazy="selectin")\n';
    const job = (query: string) => run({ 'app/models.py': models, 'app/jobs.py': `from app.models import Run\n\ndef job(session):\n    for r in session.scalars(${query}):\n        send(r.dag, r.asset, r.tags)\n` });
    const found = (await job('select(Run).options(joinedload(Run.dag))')).filter((f) => f.ruleId === 'QD004');
    expect(found.map((f) => f.message.split('`')[1])).toEqual(['r.asset']);
    expect((await job('select(Run).options(joinedload(Run.dag), joinedload(Run.asset))')).filter((f) => f.ruleId === 'QD004')).toEqual([]);
  });
});

describe('QD008 with the model', () => {
  const files = (fields: string, qs: string, extra = '') => ({
    'app/models.py': `class TaskQuerySet(QuerySet):\n    def prefetch(self):\n        return self.prefetch_related("labels")\n\nclass Task(models.Model):\n    title = models.TextField()\n    project = models.ForeignKey(Project, on_delete=models.CASCADE)\n    labels = models.ManyToManyField(Label)\n`,
    'app/serializers.py': `from rest_framework import serializers\nfrom app.models import Task\n\nclass TaskSerializer(serializers.ModelSerializer):\n${extra}    class Meta:\n        model = Task\n        fields = ${fields}\n`,
    'app/views.py': `from rest_framework import viewsets\nfrom app.models import Task\nfrom app.serializers import TaskSerializer\n\nclass TaskViewSet(viewsets.ModelViewSet):\n    serializer_class = TaskSerializer\n    queryset = Task.objects.${qs}\n`,
  });
  const missing = async (...a: [string, string, string?]) => (await run(files(...a))).filter((f) => f.ruleId === 'QD008').map((f) => f.message.split('`')[3]);
  it('reports many-to-many fields of the response', async () => {
    expect(await missing('["id", "labels"]', 'all()')).toEqual(['labels']);
    expect(await missing('"__all__"', 'all()')).toEqual(['labels']);
    expect(await missing('["id", "title", "project"]', 'all()')).toEqual([]);
    expect(await missing('["id", "labels"]', 'prefetch_related("labels")')).toEqual([]);
    expect(await missing('["id", "labels"]', 'prefetch()')).toEqual([]);
  });
  it('does not ask to prefetch a model property', async () => {
    const all = files('["latest"]', 'all()', '    latest = RunSerializer(many=True, read_only=True)\n\n');
    all['app/serializers.py'] = all['app/serializers.py'].replace('class TaskSerializer', 'class RunSerializer(serializers.ModelSerializer):\n    pass\n\nclass TaskSerializer');
    const count = async () => (await run(all)).filter((f) => f.ruleId === 'QD008').length;
    expect(await count()).toBe(1);
    all['app/models.py'] += '\n    @property\n    def latest(self):\n        return self.run_set.all()[:5]\n';
    expect(await count()).toBe(0);
  });
  it('reports relations read in a serializer method, but not columns', async () => {
    const getter = (read: string) => `    label = serializers.SerializerMethodField()\n\n    def get_label(self, obj):\n        return obj.${read}\n\n`;
    expect(await missing('["label"]', 'all()', getter('project.name'))).toEqual(['project']);
    expect(await missing('["label"]', 'all()', getter('title.upper()'))).toEqual([]);
    expect(await missing('["label"]', 'select_related("project")', getter('project.name'))).toEqual([]);
  });
});

describe('false alarms: retries and filtered joins', () => {
  it('does not report a function that tries again', async () => {
    const save = (again: string) => ids({ 'a.ts': `export async function save(docs, attempt = 0) {\n  await prisma.doc.createMany({ data: docs });\n  for (const d of docs) { if (d.failed) await save(${again}); }\n}` });
    expect(await save('docs, attempt + 1')).not.toContain('QD006');
    expect(await save('d.children')).toContain('QD006');
  });
  it('sees the filter of an inner join', async () => {
    const q = (on: string) => ids({ 'a.ts': `import { and, eq } from 'drizzle-orm';\nexport async function f(orgId) { return await db.select({ id: key.id }).from(key).innerJoin(member, ${on}); }` });
    expect(await q('and(eq(member.userId, key.userId), eq(member.orgId, orgId))')).not.toContain('SQ001');
    expect(await q('eq(member.userId, key.userId)')).toContain('SQ001');
  });
});

describe('QD004: following rows between functions and models', () => {
  const MODELS = `from django.db import models

class Org(models.Model):
    name = models.TextField()

class Project(models.Model):
    org = models.ForeignKey(Org, on_delete=models.CASCADE)

class IssueManager(models.Manager):
    def labels(self, ids):
        return {i.id: i.project for i in self.filter(id__in=ids)}

class Issue(models.Model):
    project = models.ForeignKey(Project, related_name="issues", on_delete=models.CASCADE)
    author = models.ForeignKey(User, on_delete=models.CASCADE)
    issue_objects = IssueManager()
`;
  const rels = async (tasks: string, models = MODELS) =>
    (await run({ 'app/models.py': models, 'app/tasks.py': `from app.models import Issue, Project\n\n${tasks}` }))
      .filter((f) => f.ruleId === 'QD004' && f.file === 'app/tasks.py').map((f) => f.message.split('`')[1]);

  it('reads the second step of a relation', async () => {
    const loop = (qs: string) => `def job():\n    for i in Issue.issue_objects.${qs}:\n        send(i.project.org)\n`;
    expect(await rels(loop('filter(a=1)'))).toEqual(['i.project']);
    expect(await rels(loop('select_related("project")'))).toEqual(['i.project.org']);
    expect(await rels(loop('select_related("project__org")'))).toEqual([]);
    expect(await rels(loop('prefetch_related(Prefetch("project", queryset=Project.objects.select_related("org")))'))).toEqual([]);
    expect(await rels(loop('prefetch_related(Prefetch("project", queryset=projects()))'))).toEqual([]);
  });

  it('knows the model of related rows, and that they know their parent', async () => {
    const loop = (qs: string, attr: string) => `def job(project):\n    for i in project.issues.${qs}:\n        send(i.${attr})\n`;
    expect(await rels(loop('all()', 'author'))).toEqual(['i.author']);
    expect(await rels(loop('all()', 'project'))).toEqual([]);
    expect(await rels(loop('select_related("author")', 'author'))).toEqual([]);
    // another queryset prefetches them
    const other = '\ndef projects():\n    return Project.objects.prefetch_related("issues__author")\n';
    expect(await rels(loop('all()', 'author') + other)).toEqual([]);
    expect(await rels(loop('filter(a=1)', 'author') + other)).toEqual(['i.author']);
    expect(await rels(loop('all()', 'author') + '\ndef issues():\n    return Prefetch("issues", queryset=Issue.objects.select_related("author"))\n')).toEqual([]);
  });

  it('follows rows returned by a function and passed to one', async () => {
    const open = (qs: string) => `def open_issues():\n    return Issue.objects.filter(open=True)${qs}\n\ndef job():\n    for i in open_issues():\n        send(i.author)\n`;
    expect(await rels(open(''))).toEqual(['i.author']);
    expect(await rels(open('.select_related("author")'))).toEqual([]);
    const pass = (qs: string) => `def mail(issues, kind):\n    for i in issues:\n        send(i.author, kind)\n\ndef job():\n    mail(Issue.objects.filter(open=True)${qs}, 1)\n`;
    expect(await rels(pass(''))).toEqual(['row.author']);
    expect(await rels(pass('.select_related("author")'))).toEqual([]);
  });

  it('reads self.filter() in a manager', async () => {
    const found = (await run({ 'app/models.py': MODELS })).filter((f) => f.ruleId === 'QD004');
    expect(found.map((f) => f.message.split('`')[1])).toEqual(['i.project']);
  });
});

describe('QD008: list() and helper functions', () => {
  const view = (body: string, helper = 'def authorized(kind):\n    return Task.objects.filter(kind=kind)\n') => ({
    'app/models.py': 'from django.db import models\n\nclass Task(models.Model):\n    labels = models.ManyToManyField(Label)\n',
    'app/queries.py': `from app.models import Task\n\n${helper}`,
    'app/views.py': `from rest_framework import serializers, viewsets\nfrom app.models import Task\nfrom app.queries import authorized\n\nclass TaskSerializer(serializers.ModelSerializer):\n    class Meta:\n        model = Task\n        fields = ["labels"]\n\nclass TaskViewSet(viewsets.ModelViewSet):\n    serializer_class = TaskSerializer\n${body}`,
  });
  const count = async (...a: [string, string?]) => (await run(view(...a))).filter((f) => f.ruleId === 'QD008').length;
  it('reports a view whose list() still uses the queryset', async () => {
    const list = (qs: string) => `    queryset = Task.objects.all()\n\n    def list(self, request):\n        rows = ${qs}\n        return Response(self.get_serializer(rows, many=True).data)\n`;
    expect(await count(list('self.filter_queryset(self.get_queryset())'))).toBe(1);
    expect(await count(list('self.get_queryset().prefetch_related("labels")'))).toBe(0);
    expect(await count(list('other_rows()'))).toBe(0);
  });
  it('reports a queryset from a helper, unless the helper may load relations', async () => {
    const get = (tail: string) => `    def get_queryset(self):\n        return authorized("view")${tail}\n`;
    expect(await count(get('.distinct()'))).toBe(1);
    expect(await count(get('.prefetch_related("labels")'))).toBe(0);
    expect(await count(get(''), 'def authorized(kind):\n    return base(kind)\n\ndef base(kind):\n    return Task.objects.prefetch_related("labels")\n')).toBe(0);
  });
});
