// Content of the "How to find N+1 queries in <ORM>" pages (scripts/build-pages.mjs).
// build-pages runs querydig on every example: `bad` must be flagged with `rule`, `good` must be clean.
export const ORMS = [
  {
    slug: 'prisma', name: 'Prisma', lang: 'TypeScript', langId: 'typescript', file: 'src/posts.ts', rule: 'QD002', fixWord: 'include',
    intro: 'Prisma makes it easy to write one findUnique per row without noticing: the code reads naturally, tests pass, and the page gets slower with every row you add.',
    badLabel: 'One query per post', bad: `const posts = await prisma.post.findMany({ where: { published: true } });
for (const post of posts) {
  post.author = await prisma.user.findUnique({ where: { id: post.authorId } });
}`,
    why: '100 published posts means 101 queries: one for the list and one findUnique per post. Each is fast alone, but together they multiply round-trips and connection-pool use.',
    goodLabel: 'One query with include', good: `const posts = await prisma.post.findMany({
  where: { published: true },
  include: { author: true },
});`,
    fixNote: 'Load the relation with the list: `include` (or `select` with the relation). Prisma batches it into one extra query, however many posts there are. Without a relation, collect the ids and use `findMany({ where: { id: { in: ids } } })`.',
  },
  {
    slug: 'drizzle', name: 'Drizzle ORM', lang: 'TypeScript', langId: 'typescript', file: 'src/posts.ts', rule: 'QD002', fixWord: 'with',
    intro: 'Drizzle stays close to SQL, which makes it just as easy to run a query per row inside a loop. The relational query API has a built-in way out.',
    badLabel: 'One query per post', bad: `const allPosts = await db.query.posts.findMany({ where: eq(posts.published, true) });
for (const post of allPosts) {
  post.author = await db.query.users.findFirst({ where: eq(users.id, post.authorId) });
}`,
    why: 'Every post triggers its own findFirst, so the number of queries grows with the number of posts.',
    goodLabel: 'One query with with', good: `const allPosts = await db.query.posts.findMany({
  where: eq(posts.published, true),
  with: { author: true },
});`,
    fixNote: 'Use `with` in the relational query API, or a single `select` with a `leftJoin`. Without a relation defined, collect ids and query once with `inArray(users.id, ids)`.',
  },
  {
    slug: 'typeorm', name: 'TypeORM', lang: 'TypeScript', langId: 'typescript', file: 'src/orders.service.ts', rule: 'QD002', fixWord: 'relations',
    intro: 'In TypeORM services, an await inside a for loop over repository results is the classic N+1. It hides well in code review.',
    badLabel: 'One query per order', bad: `const orders = await orderRepository.find({ where: { status: 'paid' } });
for (const order of orders) {
  order.customer = await customerRepository.findOneBy({ id: order.customerId });
}`,
    why: 'Each order costs another round-trip to load its customer: 1,000 orders, 1,001 queries.',
    goodLabel: 'One query with relations', good: `const orders = await orderRepository.find({
  where: { status: 'paid' },
  relations: { customer: true },
});`,
    fixNote: 'Load the relation in the same call with `relations`, or use a QueryBuilder with `leftJoinAndSelect`. For unrelated tables, fetch with `In(ids)` once and match in memory.',
  },
  {
    slug: 'sequelize', name: 'Sequelize', lang: 'JavaScript', langId: 'javascript', file: 'src/orders.js', rule: 'QD002', fixWord: 'include',
    intro: 'Sequelize code often loads a list, then calls findByPk for each item. It works, and it gets slower with every row.',
    badLabel: 'One query per order', bad: `const orders = await Order.findAll({ where: { status: 'paid' } });
for (const order of orders) {
  order.customer = await Customer.findByPk(order.customerId);
}`,
    why: 'findByPk runs once per order, so the request makes as many queries as there are orders.',
    goodLabel: 'One query with include', good: `const orders = await Order.findAll({
  where: { status: 'paid' },
  include: Customer,
});`,
    fixNote: 'Use `include` to eager-load the association with a JOIN. Without an association, query `Customer.findAll({ where: { id: ids } })` once and build a Map.',
  },
  {
    slug: 'mongoose', name: 'Mongoose', lang: 'JavaScript', langId: 'javascript', file: 'src/orders.js', rule: 'QD002', fixWord: '$in',
    intro: 'With Mongoose and MongoDB, a findById inside a loop is the most common performance bug. It is a round-trip per document.',
    badLabel: 'One query per order', bad: `const orders = await Order.find({ status: 'paid' });
for (const order of orders) {
  order.user = await User.findById(order.userId);
}`,
    why: 'Every order sends another findById to MongoDB. With thousands of orders this dominates the response time.',
    goodLabel: 'Two queries in total', good: `const orders = await Order.find({ status: 'paid' }).lean();
const users = await User.find({ _id: { $in: orders.map((o) => o.userId) } }).lean();
const byId = new Map(users.map((u) => [String(u._id), u]));
for (const order of orders) order.user = byId.get(String(order.userId));`,
    fixNote: 'Fetch all the referenced documents at once with `$in`, then match them in memory with a Map. `populate()` does the same batching when the schema has a `ref`. `.lean()` also skips building full Mongoose documents.',
  },
  {
    slug: 'django', name: 'Django ORM', lang: 'Python', langId: 'python', file: 'books/views.py', rule: 'QD004', fixWord: 'select_related',
    intro: 'In Django, touching a foreign key inside a loop (book.author.name) quietly runs a query for every row. It is the N+1 behind most slow Django list views.',
    badLabel: 'One query per book', bad: `def book_list(request):
    books = Book.objects.filter(published=True)
    for book in books:
        print(book.author.name)`,
    why: 'book.author is lazy-loaded: Django runs one query for the books, then one more for each author.',
    goodLabel: 'One query with select_related', good: `def book_list(request):
    books = Book.objects.filter(published=True).select_related("author")
    for book in books:
        print(book.author.name)`,
    fixNote: 'Use `select_related()` for ForeignKey and OneToOne (a JOIN), and `prefetch_related()` for many-to-many and reverse relations (one extra query in total).',
  },
  {
    slug: 'sqlalchemy', name: 'SQLAlchemy', lang: 'Python', langId: 'python', file: 'app/reports.py', rule: 'QD002', fixWord: 'joinedload',
    intro: 'SQLAlchemy code that queries inside a loop over another query\'s results makes a round-trip per row. Eager loading options fix it in one line.',
    badLabel: 'One query per order', bad: `def order_report(session):
    orders = session.query(Order).filter(Order.status == "paid").all()
    for order in orders:
        customer = session.query(Customer).filter(Customer.id == order.customer_id).first()`,
    why: 'Each order issues its own query for the customer, so the report gets slower as the table grows.',
    goodLabel: 'One query with joinedload', good: `def order_report(session):
    orders = (
        session.query(Order)
        .options(joinedload(Order.customer))
        .filter(Order.status == "paid")
        .all()
    )
    for order in orders:
        print(order.customer.name)`,
    fixNote: 'Use `joinedload()` (one JOIN) or `selectinload()` (one extra `IN` query) on the relationship. Without one, collect ids and query once with `Customer.id.in_(ids)`.',
  },
  {
    slug: 'rails', name: 'Rails ActiveRecord', lang: 'Ruby', langId: 'ruby', file: 'app/controllers/posts_controller.rb', rule: 'QD004', fixWord: 'includes',
    intro: 'In Rails, post.author inside an each loop lazy-loads the association once per record. Bullet catches it at runtime; querydig catches it before the code runs.',
    badLabel: 'One query per post', bad: `class PostsController < ApplicationController
  def index
    @posts = Post.where(published: true)
    @posts.each do |post|
      puts post.author.name
    end
  end
end`,
    why: 'post.author is loaded separately for every post, so one page view runs a query per row.',
    goodLabel: 'Eager-loaded with includes', good: `class PostsController < ApplicationController
  def index
    @posts = Post.where(published: true).includes(:author)
    @posts.each do |post|
      puts post.author.name
    end
  end
end`,
    fixNote: 'Add `includes(:author)` (or `preload` / `eager_load`). Turn on `strict_loading` in development to make any remaining lazy load raise.',
  },
  {
    slug: 'laravel', name: 'Laravel Eloquent', lang: 'PHP', langId: 'php', file: 'app/Http/Controllers/PostController.php', rule: 'QD004', fixWord: 'with',
    intro: 'Eloquent lazy-loads relationships, so $post->author inside a foreach runs a query for every post. It is the most common Laravel performance issue.',
    badLabel: 'One query per post', bad: `<?php
class PostController extends Controller {
    public function index() {
        $posts = Post::where('published', true)->get();
        foreach ($posts as $post) {
            echo $post->author->name;
        }
    }
}`,
    why: 'Each $post->author access runs another query, so 50 posts mean 51 queries.',
    goodLabel: 'Eager-loaded with with()', good: `<?php
class PostController extends Controller {
    public function index() {
        $posts = Post::with('author')->where('published', true)->get();
        foreach ($posts as $post) {
            echo $post->author->name;
        }
    }
}`,
    fixNote: 'Eager-load with `with()` (or `load()` on an existing collection). Call `Model::preventLazyLoading()` in development so any lazy load throws.',
  },
  {
    slug: 'gorm', name: 'GORM', lang: 'Go', langId: 'go', file: 'repo/orders.go', rule: 'QD001', fixWord: 'Preload',
    intro: 'In Go services using GORM, calling db.First inside a range loop is an N+1: one round-trip per element.',
    badLabel: 'One query per order', bad: `func ListOrders(db *gorm.DB) []Order {
	var orders []Order
	db.Where("status = ?", "paid").Find(&orders)
	for i := range orders {
		db.First(&orders[i].Customer, orders[i].CustomerID)
	}
	return orders
}`,
    why: 'db.First runs once per order, so the handler makes as many queries as there are orders.',
    goodLabel: 'One extra query with Preload', good: `func ListOrders(db *gorm.DB) []Order {
	var orders []Order
	db.Preload("Customer").Where("status = ?", "paid").Find(&orders)
	return orders
}`,
    fixNote: 'Use `Preload` (one extra `IN` query) or `Joins` (one JOIN). With plain `database/sql`, collect the ids and run one `WHERE id = ANY($1)` / `IN (...)` query.',
  },
  {
    slug: 'spring-data-jpa', name: 'Spring Data JPA', lang: 'Java', langId: 'java', file: 'src/main/java/OrderService.java', rule: 'QD002', fixWord: 'JOIN FETCH',
    intro: 'In Spring Boot apps, calling a repository inside a for loop over another repository\'s results is an N+1, and so are lazy @ManyToOne relations touched in a loop.',
    badLabel: 'One query per order', bad: `public class OrderService {
    public void report() {
        List<Order> orders = orderRepository.findByStatus("PAID");
        for (Order order : orders) {
            Customer c = customerRepository.findById(order.getCustomerId()).orElseThrow();
        }
    }
}`,
    why: 'customerRepository.findById runs once per order, so the method makes a query per row.',
    goodLabel: 'One query with JOIN FETCH', good: `public interface OrderRepository extends JpaRepository<Order, Long> {
    @Query("SELECT o FROM Order o JOIN FETCH o.customer WHERE o.status = :status")
    List<Order> findByStatusWithCustomer(@Param("status") String status);
}`,
    fixNote: 'Fetch the relation with the list: `JOIN FETCH` in JPQL or `@EntityGraph(attributePaths = "customer")`. For unrelated tables, use `findAllById(ids)` once and build a Map.',
  },
];
