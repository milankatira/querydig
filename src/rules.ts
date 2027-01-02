import type { Db, Severity } from './types.js';

export interface RuleMeta {
  id: string;
  name: string;
  title: string;
  severity: Severity;
  db: Db | 'any';
  why: string;
  fix: string;
  example?: { bad: string; good: string };
}

const r = (m: RuleMeta) => m;

export const RULES: RuleMeta[] = [
  // ---------- generic (any database) ----------
  r({
    id: 'QD001', name: 'n-plus-one', title: 'Query inside a loop (N+1)', severity: 'high', db: 'any',
    why: 'Each iteration sends a separate round-trip to the database. With N items you run N+1 queries; latency grows linearly with data size and connection pools get exhausted.',
    fix: 'Fetch everything in one query ($in / WHERE id IN (...) / include / populate / select_related / Preload) and join in memory with a Map keyed by id.',
    example: {
      bad: 'for (const o of orders) {\n  o.user = await User.findById(o.userId);\n}',
      good: 'const users = await User.find({ _id: { $in: orders.map(o => o.userId) } }).lean();\nconst byId = new Map(users.map(u => [String(u._id), u]));\nfor (const o of orders) o.user = byId.get(String(o.userId));',
    },
  }),
  r({
    id: 'QD002', name: 'nested-query-over-results', title: 'Nested query over another query\'s results (N² risk)', severity: 'critical', db: 'any',
    why: 'The loop iterates the rows returned by an earlier query and issues another query per row. Cost multiplies with every level of nesting and is usually the #1 cause of slow endpoints.',
    fix: 'Replace with a single aggregation ($lookup) / JOIN, or batch the inner query with $in / IN (...) using the ids collected from the outer result.',
    example: {
      bad: 'const users = await User.find({ active: true });\nfor (const u of users) {\n  u.orders = await Order.find({ userId: u._id });\n}',
      good: 'const users = await User.find({ active: true }).lean();\nconst orders = await Order.find({ userId: { $in: users.map(u => u._id) } }).lean();\n// group orders by userId in memory',
    },
  }),
  r({
    id: 'QD003', name: 'write-in-loop', title: 'Write operation inside a loop', severity: 'high', db: 'any',
    why: 'One insert/update/delete per iteration means N round-trips and N separate index updates/journal flushes.',
    fix: 'Use bulk APIs: bulkWrite / insertMany / updateMany (MongoDB), createMany / bulkCreate / multi-row INSERT / executemany / CreateInBatches (SQL).',
    example: {
      bad: 'for (const item of items) {\n  await Item.updateOne({ _id: item.id }, { $set: { price: item.price } });\n}',
      good: 'await Item.bulkWrite(items.map(i => ({\n  updateOne: { filter: { _id: i.id }, update: { $set: { price: i.price } } },\n})));',
    },
  }),

  r({
    id: 'QD004', name: 'lazy-load-in-loop', title: 'Lazy-loaded relation inside a loop (N+1)', severity: 'high', db: 'sql',
    why: 'Reading a relation of each row (book.author.name) makes the ORM run one hidden query per row unless the original query eager-loads it. It is the most common ORM performance problem in Django, Rails, Laravel and Hibernate, and it never shows up as a query call in the code.',
    fix: 'Eager-load the relation in the original query: select_related / prefetch_related (Django), selectinload / joinedload (SQLAlchemy), includes / preload (Rails), with() (Laravel), JOIN FETCH / @EntityGraph (JPA).',
    example: {
      bad: 'books = Book.objects.filter(published=True)\nfor b in books:\n    print(b.author.name)   # 1 query per book',
      good: "books = Book.objects.filter(published=True).select_related('author')\nfor b in books:\n    print(b.author.name)   # 1 query in total",
    },
  }),

  r({
    id: 'QD005', name: 'client-per-call', title: 'Database client created per call', severity: 'high', db: 'any',
    why: 'Every PrismaClient / MongoClient / Pool / Sequelize / DataSource opens its own connection pool. Creating one inside a request handler or function multiplies connections until the database refuses new ones (P1001 / "too many connections"), and on serverless every instance does it again.',
    fix: 'Create the client once at module level (a singleton) and import it wherever you need it.',
    example: {
      bad: "export async function GET(req) {\n  const prisma = new PrismaClient();\n  return Response.json(await prisma.user.findMany({ take: 20 }));\n}",
      good: "// lib/prisma.ts\nexport const prisma = globalThis.prisma ?? new PrismaClient();\nif (process.env.NODE_ENV !== 'production') globalThis.prisma = prisma;\n\n// route.ts\nimport { prisma } from '@/lib/prisma';\nexport async function GET() {\n  return Response.json(await prisma.user.findMany({ take: 20 }));\n}",
    },
  }),

  r({
    id: 'QD006', name: 'n-plus-one-through-call', title: 'Query in a loop, through a function call', severity: 'medium', db: 'any',
    why: 'The loop looks harmless because the query is in another function, often in another file. Every iteration still sends its own round-trip, so N items cost N queries (more if the function runs several).',
    fix: 'Load the data once before the loop and pass it in, or add a version of the function that takes all the ids and runs one IN (...) / $in query. For writes, collect the rows and use one bulk operation.',
    example: {
      bad: "// users.ts\nexport const getUser = (id) => prisma.user.findUnique({ where: { id } });\n\n// orders.ts\nfor (const o of orders) {\n  o.user = await getUser(o.userId);   // 1 query per order\n}",
      good: "// users.ts\nexport const getUsers = (ids) => prisma.user.findMany({ where: { id: { in: ids } } });\n\n// orders.ts\nconst users = await getUsers(orders.map((o) => o.userId));\nconst byId = new Map(users.map((u) => [u.id, u]));\nfor (const o of orders) o.user = byId.get(o.userId);",
    },
  }),

  r({
    id: 'QD007', name: 'query-per-row', title: 'Query in a method that runs once per row', severity: 'medium', db: 'any',
    why: 'Serializer methods (get_* and to_representation in Django REST Framework) and GraphQL field resolvers run once for every object in the response. There is no loop to see, but a page of 50 rows runs the query 50 times.',
    fix: 'Load the data for the whole page first: prefetch_related / select_related / annotate on the view\'s queryset in Django, or a DataLoader in GraphQL.',
    example: {
      bad: "class RoleSerializer(serializers.ModelSerializer):\n    def get_members(self, role):\n        return list(RoleMembership.objects.filter(role=role))   # 1 query per role",
      good: "# view: Role.objects.prefetch_related('memberships')\nclass RoleSerializer(serializers.ModelSerializer):\n    def get_members(self, role):\n        return list(role.memberships.all())   # already loaded",
    },
  }),

  r({
    id: 'QD008', name: 'serializer-without-prefetch', title: 'List serialized without loading its relations', severity: 'medium', db: 'sql',
    why: 'A nested serializer, or a field with source="owner.name", reads a related object. If the queryset doesn\'t load it, Django runs one more query for every row. Nothing looks wrong in the view or in the serializer alone.',
    fix: 'Add select_related() for foreign keys and prefetch_related() for many-to-many and reverse relations to the queryset.',
    example: {
      bad: "class MemberSerializer(serializers.ModelSerializer):\n    user = UserSerializer(read_only=True)\n\nclass MemberViewSet(viewsets.ModelViewSet):\n    serializer_class = MemberSerializer\n    queryset = Member.objects.all()   # 1 query per member for user",
      good: "class MemberSerializer(serializers.ModelSerializer):\n    user = UserSerializer(read_only=True)\n\nclass MemberViewSet(viewsets.ModelViewSet):\n    serializer_class = MemberSerializer\n    queryset = Member.objects.select_related('user')",
    },
  }),

  // ---------- MongoDB ----------
  r({
    id: 'MQ001', name: 'unbounded-find', title: 'Unbounded find with empty filter', severity: 'high', db: 'mongodb',
    why: 'find({}) without limit reads the entire collection (COLLSCAN) and transfers every document to the app. It gets slower every day the collection grows.',
    fix: 'Add a selective filter backed by an index, a .limit(), and paginate with a range query on an indexed field (e.g. _id > lastId).',
    example: { bad: 'const all = await Product.find({});', good: 'const page = await Product.find({ _id: { $gt: lastId } }).sort({ _id: 1 }).limit(50).lean();' },
  }),
  r({
    id: 'MQ002', name: 'unanchored-regex', title: 'Unanchored or case-insensitive $regex', severity: 'high', db: 'mongodb',
    why: 'Only prefix-anchored, case-sensitive regexes (/^abc/) can use an index efficiently. /abc/ or /abc/i scans every index key or document.',
    fix: 'Anchor the pattern with ^, store a lower-cased copy of the field for case-insensitive matching, or use a text / Atlas Search index.',
    example: { bad: "User.find({ name: { $regex: search, $options: 'i' } })", good: "User.find({ nameLower: { $regex: '^' + escape(search.toLowerCase()) } })" },
  }),
  r({
    id: 'MQ003', name: 'server-side-js', title: '$where / $function / mapReduce (JavaScript execution)', severity: 'high', db: 'mongodb',
    why: 'Server-side JavaScript cannot use indexes, runs per document and is deprecated in recent MongoDB versions.',
    fix: 'Rewrite with standard query operators ($expr) or the aggregation pipeline.',
  }),
  r({
    id: 'MQ004', name: 'skip-pagination', title: 'Pagination with skip()', severity: 'medium', db: 'mongodb',
    why: 'skip(n) still walks n documents/index keys before returning results; deep pages get linearly slower.',
    fix: 'Use range (keyset) pagination: filter on an indexed field greater than the last seen value and .limit(pageSize).',
  }),
  r({
    id: 'MQ005', name: 'sort-without-limit', title: 'sort() without limit()', severity: 'medium', db: 'mongodb',
    why: 'Sorting a large result without a limit (and without a matching index) triggers a blocking in-memory SORT that can hit the 100MB limit.',
    fix: 'Add .limit() and create an index whose key order matches the sort (ESR rule: Equality, Sort, Range).',
  }),
  r({
    id: 'MQ006', name: 'lookup-before-match', title: 'Aggregation: $lookup/$unwind/$group before $match', severity: 'medium', db: 'mongodb',
    why: 'Stages before the first $match process every document in the collection. $match placed first can use an index and shrinks the working set.',
    fix: 'Move $match (and $limit when possible) to the start of the pipeline; filter before $lookup and $unwind.',
  }),
  r({
    id: 'MQ007', name: 'deep-populate', title: 'Deep or chained populate()', severity: 'medium', db: 'mongodb',
    why: 'Every populate path is an extra query; nested populate multiplies them and loads full referenced documents.',
    fix: 'Populate only needed paths with select, or replace with a single $lookup aggregation.',
  }),
  r({
    id: 'MQ008', name: 'count-for-existence', title: 'countDocuments() used as existence check', severity: 'low', db: 'mongodb',
    why: 'countDocuments counts all matches; you only need to know whether one exists.',
    fix: 'Use findOne(filter, { _id: 1 }) / exists() / find(filter).limit(1).',
  }),
  r({
    id: 'MQ009', name: 'negation-operators', title: 'Negation operators ($ne / $nin / $not)', severity: 'low', db: 'mongodb',
    why: 'Negations are not selective; the planner usually has to scan most of the index or collection.',
    fix: 'Rewrite as a positive match ($in of allowed values) or combine with a selective equality filter.',
  }),
  r({
    id: 'MQ010', name: 'no-projection', title: 'find() without projection', severity: 'low', db: 'mongodb',
    why: 'Fetching whole documents increases network transfer, memory and deserialization cost, and prevents covered queries.',
    fix: 'Select only the fields you need: .select("a b") / { projection: { a: 1, b: 1 } } / SetProjection().',
  }),
  r({
    id: 'MQ011', name: 'missing-lean', title: 'Mongoose read without .lean()', severity: 'low', db: 'mongodb',
    why: 'Hydrating full Mongoose documents is 3-5x slower and uses more memory than plain objects for read-only paths.',
    fix: 'Append .lean() to read-only queries.',
  }),

  // ---------- SQL ----------
  r({
    id: 'SQ001', name: 'unbounded-orm-read', title: 'Unbounded ORM read (no where / limit)', severity: 'high', db: 'sql',
    why: 'findMany()/findAll()/objects.all() without a filter or limit loads the whole table into memory.',
    fix: 'Add a where clause and take/limit with cursor-based pagination.',
  }),
  r({
    id: 'SQ002', name: 'select-star', title: 'SELECT *', severity: 'low', db: 'sql',
    why: 'Reads every column (including large TEXT/JSON), prevents index-only scans and breaks when columns change.',
    fix: 'List only the columns you need.',
  }),
  r({
    id: 'SQ003', name: 'leading-wildcard-like', title: "LIKE with leading wildcard ('%...')", severity: 'high', db: 'sql',
    why: "A B-tree index cannot be used for LIKE '%term'; the database scans the whole table.",
    fix: 'Use prefix match (LIKE \'term%\'), a trigram (pg_trgm) / FULLTEXT index, or a search engine.',
  }),
  r({
    id: 'SQ004', name: 'missing-where', title: 'UPDATE/DELETE without WHERE or unbounded SELECT', severity: 'high', db: 'sql',
    why: 'Touches every row in the table: full scan, heavy locking and replication lag.',
    fix: 'Add a WHERE clause on an indexed column, a LIMIT, or batch the operation.',
  }),
  r({
    id: 'SQ005', name: 'offset-pagination', title: 'OFFSET pagination', severity: 'medium', db: 'sql',
    why: 'OFFSET n reads and discards n rows; deep pages get linearly slower.',
    fix: 'Use keyset pagination: WHERE id > :lastId ORDER BY id LIMIT :n.',
  }),
  r({
    id: 'SQ006', name: 'function-on-column', title: 'Function applied to column in WHERE', severity: 'medium', db: 'sql',
    why: 'WHERE LOWER(col) = ... or DATE(col) = ... makes the condition non-sargable; a normal index on col cannot be used.',
    fix: 'Compare the raw column against a transformed value/range, or create an expression index.',
  }),
  r({
    id: 'SQ007', name: 'order-by-random', title: 'ORDER BY RAND()/RANDOM()', severity: 'high', db: 'sql',
    why: 'Generates a random value for every row and sorts the whole table.',
    fix: 'Pick random ids in the app, use TABLESAMPLE, or a precomputed random column with an index.',
  }),
  r({
    id: 'SQ008', name: 'not-in-subquery', title: 'NOT IN (subquery)', severity: 'medium', db: 'sql',
    why: 'NOT IN with a subquery is often executed as a nested loop and has surprising NULL semantics.',
    fix: 'Rewrite as NOT EXISTS or a LEFT JOIN ... WHERE x IS NULL.',
  }),

  r({
    id: 'SQ009', name: 'count-for-existence-sql', title: 'COUNT used as an existence check', severity: 'low', db: 'sql',
    why: 'count() makes the database count every matching row, even though the code only checks whether there is at least one. EXISTS / LIMIT 1 can stop at the first match.',
    fix: 'Use an existence check: .exists() (Django), .exists? (Rails), ->exists() (Laravel), existsBy...() (Spring Data), or SELECT 1 ... LIMIT 1.',
    example: {
      bad: 'if Order.objects.filter(user=u).count() > 0:\n    ...',
      good: 'if Order.objects.filter(user=u).exists():\n    ...',
    },
  }),
  r({
    id: 'SQ010', name: 'load-all-then-iterate', title: 'Whole table loaded into memory to iterate', severity: 'medium', db: 'sql',
    why: 'Loading every row of a table and then iterating it holds the entire result set in memory and gets slower and riskier as the table grows.',
    fix: 'Iterate in batches: find_each / in_batches (Rails), chunk() / lazy() / cursor() (Laravel), iterator(chunk_size=...) (Django), Stream/Slice with paging (Spring Data).',
    example: {
      bad: 'User.all.each do |u|\n  notify(u)\nend',
      good: 'User.find_each do |u|\n  notify(u)\nend',
    },
  }),
  r({
    id: 'SQ011', name: 'deep-include', title: 'Deeply nested relation loading (include / with)', severity: 'medium', db: 'sql',
    why: 'Each nested include (Prisma) or with (Drizzle) level loads another relation for every parent row. Three or more levels fan out multiplicatively, pull far more rows and columns than the page needs, and are a common source of slow server actions and API routes.',
    fix: 'Load only the levels you render, use select to pick columns, and fetch deep or rarely-shown relations in a separate batched query (where: { id: { in: ids } } / inArray).',
    example: {
      bad: 'prisma.user.findMany({\n  include: { posts: { include: { comments: { include: { author: true } } } } },\n});',
      good: 'const users = await prisma.user.findMany({\n  take: 20,\n  select: { id: true, name: true, posts: { select: { id: true, title: true } } },\n});\n// load comments for the visible posts separately, in one query',
    },
  }),
  // ---------- live database (--uri) ----------
  r({
    id: 'LV001', name: 'full-scan', title: 'Query does a full collection / table scan', severity: 'high', db: 'any',
    why: 'The live query plan shows COLLSCAN / Seq Scan: every document or row is read to answer this query. Cost grows linearly with the table and competes with every other query for I/O and cache.',
    fix: 'Create an index that matches the filter (equality fields first), then the sort fields, then range fields.',
  }),
  r({
    id: 'LV002', name: 'in-memory-sort', title: 'Query sorts in memory', severity: 'medium', db: 'any',
    why: 'The plan contains a blocking SORT stage: all matching rows are buffered and sorted before the first one is returned.',
    fix: 'Add the sort fields to an index after the equality fields, in the same order and direction as the sort.',
  }),
  r({
    id: 'LV003', name: 'slow-query', title: 'Slow query recorded by the database', severity: 'high', db: 'any',
    why: 'The database profiler / pg_stat_statements recorded this query shape above the slow threshold in real traffic.',
    fix: 'Check its plan with explain(), add a matching index, or reduce the documents/rows it has to read.',
  }),
  r({
    id: 'LV004', name: 'unused-index', title: 'Index is never used', severity: 'low', db: 'any',
    why: 'The index has zero recorded uses since statistics were last reset, but every write still has to update it and it takes RAM.',
    fix: 'Confirm across all replicas and a full business cycle, then drop it.',
  }),
  r({
    id: 'LV005', name: 'missing-fk-index', title: 'Foreign key column has no index', severity: 'medium', db: 'sql',
    why: 'Queries that filter or join on this foreign key, and deletes on the parent table, have to scan the whole child table.',
    fix: 'CREATE INDEX CONCURRENTLY on the foreign key column.',
  }),
];

export const RULE_MAP = new Map(RULES.map((x) => [x.id, x]));

export function findRule(idOrName: string): RuleMeta | undefined {
  const q = idOrName.toUpperCase();
  return RULE_MAP.get(q) ?? RULES.find((x) => x.name === idOrName.toLowerCase());
}
