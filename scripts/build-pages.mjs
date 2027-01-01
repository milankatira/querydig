// Generates the search-friendly pages of the site from the analyzer's own data:
//   site/rules/                 index of every rule
//   site/rules/<id>/            one page per rule (why, fix, before/after)
//   site/n-plus-one/            index of ORM guides
//   site/n-plus-one/<orm>/      "How to find N+1 queries in <ORM>"
//   site/404.html
//   site/sitemap.xml
// Run with: npm run build:pages (builds dist/ first). Every "bad" ORM example below is flagged by
// querydig and every "good" one is not; the build fails otherwise. tests/pages.test.ts checks the output.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ORMS } from './orm-guides.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const site = join(root, 'site');
const BASE = 'https://milankatira.github.io/querydig/';
const VSCODE = 'https://marketplace.visualstudio.com/items?itemName=milanKatira.querydig';
const GH = 'https://github.com/milankatira/querydig';
const { RULES, analyzeSource } = await import(pathToFileURL(join(root, 'dist/index.js')).href);

/**
 * The day any of these files last changed. Search engines stop trusting a sitemap whose dates all
 * move on every deploy. Undefined without git history, and the date is then left out.
 */
function lastChanged(...files) {
  try {
    return execFileSync('git', ['log', '-1', '--format=%cs', '--', ...files], { cwd: root, encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}
const RULES_CHANGED = lastChanged('src/rules.ts', 'scripts/build-pages.mjs');
const GUIDES_CHANGED = lastChanged('scripts/orm-guides.mjs', 'scripts/build-pages.mjs');

/** Shortens text for a meta description, at a sentence or word end instead of mid-word. */
function clip(text, max = 158) {
  const s = text.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sentence = cut.match(/^.*[^.][.!?](?=\s)/)?.[0] ?? '';
  return sentence.length >= 90 ? sentence : `${s.slice(0, max - 1).replace(/\s+\S*$/, '').replace(/[,;:(]$/, '')}…`;
}

/** Tells search engines where a page sits: querydig > Rules > QD001. */
const breadcrumbs = (...trail) => ({
  '@type': 'BreadcrumbList',
  itemListElement: [['querydig', ''], ...trail].map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: BASE + path })),
});
const graph = (...items) => ({ '@context': 'https://schema.org', '@graph': items });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Inline `code` in rule text → <code>. */
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
// Check every guide against the real analyzer and keep its output for the page.
const SEV = { critical: 'c', high: 'h' };
for (const o of ORMS) {
  const bad = await analyzeSource(o.bad, { relPath: o.file, lang: o.langId });
  const hit = bad.find((f) => f.ruleId === o.rule);
  if (!hit) throw new Error(`${o.slug}: the bad example is not flagged as ${o.rule} (got ${bad.map((f) => f.ruleId).join(', ') || 'nothing'})`);
  const good = await analyzeSource(o.good, { relPath: o.file, lang: o.langId });
  const n1 = good.filter((f) => ['QD001', 'QD002', 'QD003', 'QD004'].includes(f.ruleId));
  if (n1.length) throw new Error(`${o.slug}: the fixed example is still flagged (${n1.map((f) => f.ruleId).join(', ')})`);
  const line = o.bad.split('\n')[hit.line - 1].trim();
  o.output = `<span class="${SEV[hit.severity] ?? 'h'}"> ${hit.severity.toUpperCase()} </span> ${esc(hit.ruleId)} ${esc(hit.title)}\n  <span class="u">${esc(o.file)}:${hit.line}:${hit.column}</span>\n  │ ${esc(line)}\n  ${esc(hit.message)}${hit.fix ? `\n  <span class="f">fix:</span> ${esc(hit.fix)}` : ''}`;
}
const AUTHOR = { '@type': 'Person', name: 'Milan Katira', url: 'https://milankatira.com' };
const DB_LABEL = { any: 'Any database', mongodb: 'MongoDB', sql: 'SQL' };

const CSS = `
:root{--bg:#000319;--fg:#fff;--m:rgb(255 255 255/.62);--d:rgb(255 255 255/.4);--line:rgb(255 255 255/.09);--card:rgb(255 255 255/.03);--code:#02051a;--crit:#fb7185;--high:#fb923c;--med:#fbbf24;--low:#7dd3fc;--pos:#34d399;
--sans:"Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--disp:"Space Grotesk","Inter",sans-serif;--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;--serif:"Instrument Serif",Georgia,serif;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 var(--sans);-webkit-font-smoothing:antialiased}
a{color:inherit}main a,footer a{text-decoration:underline;text-decoration-color:rgb(255 255 255/.25);text-underline-offset:3px}main a:hover{text-decoration-color:rgb(255 255 255/.7)}
.wrap{max-width:820px;margin:0 auto;padding:0 20px}
header{border-bottom:1px solid var(--line)}header .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;height:64px;max-width:1040px}
.logo{display:inline-flex;align-items:center;gap:10px;font:700 18px/1 var(--disp);text-decoration:none}.logo span{display:grid;place-items:center;width:30px;height:30px;border-radius:9px;background:#fff;color:#000319}.logo svg{width:17px;height:17px}
nav{display:flex;gap:4px;flex-wrap:wrap}nav a{padding:6px 10px;border-radius:999px;font-size:14px;color:var(--m);text-decoration:none;white-space:nowrap}nav a:hover{color:#fff}
@media(max-width:600px){nav a.opt{display:none}}
.crumbs{margin:40px 0 0;font:500 12px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--d)}.crumbs a{text-decoration:none}
h1{font:600 clamp(2rem,5vw,3rem)/1.08 var(--disp);letter-spacing:-.025em;margin:16px 0 0;text-wrap:balance}h1 em{font:italic 400 1.08em var(--serif);letter-spacing:0}
h2{font:600 1.5rem/1.2 var(--disp);letter-spacing:-.015em;margin:48px 0 12px}
.lede{font-size:18px;color:var(--m);margin:18px 0 0}
.tags{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px}.tag{font:500 11px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:7px 10px;border-radius:999px;border:1px solid var(--line);color:var(--m)}
.sev-critical{color:var(--crit);border-color:color-mix(in oklab,var(--crit) 40%,transparent)}.sev-high{color:var(--high);border-color:color-mix(in oklab,var(--high) 40%,transparent)}.sev-medium{color:var(--med);border-color:color-mix(in oklab,var(--med) 40%,transparent)}.sev-low{color:var(--low);border-color:color-mix(in oklab,var(--low) 40%,transparent)}
p code,li code,td code{font:13.5px var(--mono);background:var(--card);border:1px solid var(--line);padding:1px 6px;border-radius:6px}
.ex{margin:16px 0;border-radius:14px;overflow:hidden;border:1px solid var(--line);background:var(--code)}.ex b{display:flex;align-items:center;gap:8px;padding:10px 16px;font:500 12px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;border-bottom:1px solid var(--line)}
.ex.bad b{color:var(--crit)}.ex.good b{color:var(--pos)}.ex pre{margin:0;padding:16px;overflow-x:auto;font:13px/1.65 var(--mono);color:#e8eaf6}
.out{margin:16px 0;padding:14px 16px;border-radius:14px;border:1px solid var(--line);background:var(--code);font:12.5px/1.7 var(--mono);color:#e8eaf6;overflow-x:auto;white-space:pre}.out .c{color:var(--crit);font-weight:700}.out .h{color:var(--high);font-weight:700}.out .u{text-decoration:underline;color:var(--m)}.out .f{color:var(--pos)}
.cta{margin:48px 0;padding:28px;border-radius:20px;border:1px solid var(--line);background:var(--card)}.cta h2{margin-top:0}.cta ul{margin:12px 0 0;padding-left:20px}.cta li{margin:6px 0;color:var(--m)}.cta li strong{color:#fff}
.btns{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}.btn{display:inline-flex;align-items:center;height:42px;padding:0 18px;border-radius:999px;font:600 14px/1 var(--sans);text-decoration:none!important;border:1px solid var(--line)}.btn.p{background:#fff;color:#000319;border-color:#fff}
.grid{display:grid;gap:10px;margin-top:20px}@media(min-width:640px){.grid{grid-template-columns:1fr 1fr}}
.card{display:block;padding:16px 18px;border-radius:14px;border:1px solid var(--line);background:var(--card);text-decoration:none!important}.card:hover{border-color:rgb(255 255 255/.25)}.card small{display:block;font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--d);margin-bottom:6px}.card span{font-weight:500}
.rel{margin:40px 0 0;color:var(--m)}
footer{margin-top:72px;border-top:1px solid var(--line);padding:28px 0 48px;color:var(--d);font-size:14px}footer .wrap{display:flex;flex-wrap:wrap;gap:8px 20px;justify-content:space-between}
`;

const LOGO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><ellipse cx="10" cy="6" rx="6" ry="2.5"/><path d="M4 6v8c0 1.4 2.7 2.5 6 2.5"/><path d="M16 6v3.5"/><circle cx="17" cy="16" r="3.2"/><path d="m19.4 18.4 2.1 2.1"/></svg>';

function page({ path, title, description, crumbs, body, jsonld, notFound = false }) {
  const url = BASE + path;
  const depth = path.split('/').filter(Boolean).length;
  const up = notFound ? BASE : '../'.repeat(depth) || './';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${notFound ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${url}">`}
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${url}">
<meta property="og:site_name" content="querydig">
<meta property="og:image" content="${BASE}assets/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="querydig: find N+1 and slow database queries before production">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#000319">
<link rel="icon" type="image/png" href="${up}assets/icon-180.png">
<link rel="apple-touch-icon" href="${up}assets/icon-180.png">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Instrument+Serif:ital@0;1&family=JetBrains+Mono:wght@400;500&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">
<style>${CSS.trim()}</style>
${jsonld ? `<script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, '\\u003c')}</script>` : ''}
</head>
<body>
<header><div class="wrap">
  <a class="logo" href="${up}"><span>${LOGO}</span>querydig</a>
  <nav aria-label="Primary"><a href="${up}n-plus-one/">N+1 by ORM</a><a href="${up}rules/">Rules</a><a class="opt" href="${up}playground/">Playground</a><a class="opt" href="${VSCODE}">VS Code</a><a class="opt" href="${GH}">GitHub</a></nav>
</div></header>
<main class="wrap">
<p class="crumbs">${crumbs}</p>
${body}
</main>
<footer><div class="wrap"><span>querydig · free and open source (MIT) · <a href="${GH}">GitHub</a> · <a href="https://www.npmjs.com/package/querydig">npm</a></span><span><a href="${up}">Home</a> · <a href="${up}playground/">Playground</a> · <a href="${up}n-plus-one/">N+1 guides</a> · <a href="${up}rules/">All rules</a></span></div></footer>
</body>
</html>
`;
}

function cta(up, heading = 'Find these in your code') {
  return `<section class="cta">
<h2>${heading}</h2>
<p>querydig reads your source code, no database or running app needed, and lists every N+1 and slow query with the reason and the fix.</p>
<ul>
<li><strong>Terminal:</strong> <code>npx querydig</code> in your repo. About 3 to 4 seconds for 2,000 files.</li>
<li><strong>Editor:</strong> the <a href="${VSCODE}">VS Code extension</a> underlines them as you type.</li>
<li><strong>Pull requests:</strong> the <a href="${GH}#github-action">GitHub Action</a> comments on new ones.</li>
<li><strong>Browser:</strong> paste a snippet into the <a href="${up}playground/">playground</a>. Nothing is uploaded.</li>
</ul>
<div class="btns"><a class="btn p" href="${VSCODE}">Install for VS Code</a><a class="btn" href="${up}playground/">Try it in the browser</a><a class="btn" href="${GH}">Star on GitHub</a></div>
</section>`;
}

const out = (...p) => { const dir = join(site, ...p); mkdirSync(dir, { recursive: true }); return join(dir, 'index.html'); };
rmSync(join(site, 'rules'), { recursive: true, force: true });
rmSync(join(site, 'n-plus-one'), { recursive: true, force: true });
const urls = [];

// ---------- rule pages ----------
const ormsByRule = new Map();
for (const o of ORMS) ormsByRule.set(o.rule, [...(ormsByRule.get(o.rule) ?? []), o]);

for (const r of RULES) {
  const path = `rules/${r.id.toLowerCase()}/`;
  const ex = r.example ? `<h2>Example</h2>
<div class="ex bad"><b>✕ Slow</b><pre>${esc(r.example.bad)}</pre></div>
<div class="ex good"><b>✓ Fast</b><pre>${esc(r.example.good)}</pre></div>` : '';
  const related = ormsByRule.get(r.id) ?? [];
  const body = `<h1>${esc(r.id)}: ${md(r.title)}</h1>
<div class="tags"><span class="tag sev-${r.severity}">${r.severity}</span><span class="tag">${DB_LABEL[r.db] ?? r.db}</span><span class="tag">${esc(r.name)}</span></div>
<h2>Why it's slow</h2>
<p>${md(r.why)}</p>
<h2>How to fix it</h2>
<p>${md(r.fix)}</p>
${ex}
<h2>Silence it when it's intended</h2>
<p>Add <code>// querydig-ignore ${esc(r.id)}</code> (or <code># querydig-ignore ${esc(r.id)}</code> in Python and Ruby) on the line above, or turn the rule off in <code>querydig.config.json</code>. Run <code>npx querydig explain ${esc(r.id)}</code> for this page in your terminal.</p>
${related.length ? `<p class="rel">Guides: ${related.map((o) => `<a href="../../n-plus-one/${o.slug}/">N+1 queries in ${esc(o.name)}</a>`).join(' · ')}</p>` : ''}
${cta('../../', 'Find this pattern in your code')}`;
  writeFileSync(out('rules', r.id.toLowerCase()), page({
    path,
    title: `${r.id}: ${r.title} · querydig`,
    description: clip(`${r.title}. ${r.why}`),
    crumbs: `<a href="../">Rules</a> / ${esc(r.id)}`,
    body,
    jsonld: graph(
      { '@type': 'TechArticle', headline: `${r.id}: ${r.title}`, description: r.why, url: BASE + path, author: AUTHOR },
      breadcrumbs(['Rules', 'rules/'], [r.id, path]),
    ),
  }));
  urls.push([path, RULES_CHANGED]);
}

const groups = [['any', 'Any database'], ['mongodb', 'MongoDB'], ['sql', 'SQL']];
writeFileSync(out('rules'), page({
  path: 'rules/',
  title: `${RULES.length} rules for N+1 and slow SQL & MongoDB queries · querydig`,
  description: 'Every slow query pattern querydig detects, why it is slow and how to fix it: N+1 queries, writes in loops, unbounded reads, OFFSET pagination and more.',
  crumbs: 'Rules',
  jsonld: graph(breadcrumbs(['Rules', 'rules/'])),
  body: `<h1>${RULES.length} rules for <em>slow queries</em></h1>
<p class="lede">Every pattern querydig flags, with why it's slow and how to fix it. Critical and high findings are the ones that take endpoints down as data grows.</p>
${groups.map(([db, label]) => `<h2>${label}</h2><div class="grid">${RULES.filter((r) => r.db === db).map((r) => `<a class="card" href="${r.id.toLowerCase()}/"><small>${r.id} · <span class="sev-${r.severity}" style="border:0">${r.severity}</span></small><span>${md(r.title)}</span></a>`).join('')}</div>`).join('\n')}
${cta('../')}`,
}));
urls.push(['rules/', RULES_CHANGED]);

// ---------- ORM guides ----------
for (const o of ORMS) {
  const path = `n-plus-one/${o.slug}/`;
  const rule = RULES.find((r) => r.id === o.rule);
  const others = ORMS.filter((x) => x !== o && x.lang === o.lang).concat(ORMS.filter((x) => x !== o && x.lang !== o.lang)).slice(0, 6);
  const body = `<h1>How to find N+1 queries in <em>${esc(o.name)}</em></h1>
<p class="lede">${esc(o.intro)}</p>
<div class="tags"><span class="tag">${esc(o.lang)}</span><span class="tag">${esc(o.name)}</span><span class="tag sev-${rule.severity}">${rule.id} · ${rule.severity}</span></div>
<h2>What it looks like</h2>
<div class="ex bad"><b>✕ ${esc(o.badLabel)}</b><pre>${esc(o.bad)}</pre></div>
<p>${esc(o.why)}</p>
<h2>What querydig reports</h2>
<div class="out">${o.output}</div>
<h2>The fix</h2>
<div class="ex good"><b>✓ ${esc(o.goodLabel)}</b><pre>${esc(o.good)}</pre></div>
<p>${md(o.fixNote)}</p>
<h2>Catch the next one automatically</h2>
<p>Run <code>npx querydig</code> in your project to list every N+1 at once. To stop new ones, add the <a href="https://github.com/milankatira/querydig#github-action">GitHub Action</a> (it comments on pull requests) or the <a href="${VSCODE}">VS Code extension</a> (it underlines them as you type). querydig only reads code, so it also catches N+1s on code paths your tests never run. Read more about the rule: <a href="../../rules/${rule.id.toLowerCase()}/">${rule.id} ${md(rule.title)}</a>.</p>
<p class="rel">Other guides: ${others.map((x) => `<a href="../${x.slug}/">${esc(x.name)}</a>`).join(' · ')}</p>
${cta('../../', `Find every N+1 in your ${esc(o.name)} code`)}`;
  writeFileSync(out('n-plus-one', o.slug), page({
    path,
    title: `How to find N+1 queries in ${o.name} (${o.lang}) · querydig`,
    description: `Spot and fix N+1 queries in ${o.name}: what they look like, why they're slow, the ${o.fixWord} fix, and how to catch them automatically with querydig.`,
    crumbs: `<a href="../">N+1 by ORM</a> / ${esc(o.name)}`,
    body,
    jsonld: graph(
      { '@type': 'TechArticle', headline: `How to find N+1 queries in ${o.name}`, description: o.intro, url: BASE + path, author: AUTHOR },
      breadcrumbs(['N+1 by ORM', 'n-plus-one/'], [o.name, path]),
    ),
  }));
  urls.push([path, GUIDES_CHANGED]);
}

writeFileSync(out('n-plus-one'), page({
  path: 'n-plus-one/',
  title: 'Find N+1 queries in Prisma, Django, Rails & more · querydig',
  description: `${ORMS.length} guides to spotting and fixing N+1 queries, with examples for Prisma, Drizzle, Supabase, Mongoose, Django, Rails, Laravel, Spring Data JPA and more.`,
  crumbs: 'N+1 by ORM',
  jsonld: graph(breadcrumbs(['N+1 by ORM', 'n-plus-one/'])),
  body: `<h1>Find N+1 queries in <em>your ORM</em></h1>
<p class="lede">An N+1 query runs one query for a list, then one more for every item in it. Each guide shows what it looks like in that ORM, what querydig reports, and the one-line fix.</p>
<div class="grid">${ORMS.map((o) => `<a class="card" href="${o.slug}/"><small>${esc(o.lang)}</small><span>N+1 queries in ${esc(o.name)}</span></a>`).join('')}</div>
${cta('../')}`,
}));
urls.push(['n-plus-one/', GUIDES_CHANGED]);

// ---------- 404 ----------
// GitHub Pages serves this for any missing address, at any depth, so its links must be absolute.
writeFileSync(join(site, '404.html'), page({
  path: '',
  title: 'Page not found · querydig',
  description: 'This page does not exist.',
  crumbs: '404',
  notFound: true,
  body: `<h1>Page not found</h1>
<p class="lede">The link may be old, or have a typo in it. Try one of these instead.</p>
<div class="grid"><a class="card" href="${BASE}"><span>Home</span></a><a class="card" href="${BASE}n-plus-one/"><span>N+1 queries by ORM</span></a><a class="card" href="${BASE}rules/"><span>All ${RULES.length} rules</span></a><a class="card" href="${BASE}playground/"><span>Playground</span></a></div>`,
}));

// ---------- sitemap ----------
const all = [['', lastChanged('site/index.html')], ['playground/', lastChanged('site/playground/index.html')], ...urls];
writeFileSync(join(site, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${all.map(([p, date]) => `  <url>\n    <loc>${BASE}${p}</loc>${date ? `\n    <lastmod>${date}</lastmod>` : ''}\n  </url>`).join('\n')}
</urlset>
`);
console.log(`pages: ${RULES.length} rules, ${ORMS.length} ORM guides, ${all.length} sitemap URLs`);
