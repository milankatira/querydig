import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

// Checks the generated site the way a search engine reads it. The pages need dist/, so this file
// is skipped until `npm run build` has run.
const root = fileURLToPath(new URL('..', import.meta.url));
const site = join(root, 'site');
const BASE = 'https://milankatira.github.io/querydig/';
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

function htmlPages(dir = site): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return htmlPages(path);
    return name === 'index.html' ? [path] : [];
  });
}
const urlOf = (file: string) => BASE + relative(site, dirname(file)).split(sep).filter(Boolean).map((p) => `${p}/`).join('');

describe.skipIf(!existsSync(join(root, 'dist/index.js')))('site pages', () => {
  let pages: { file: string; url: string; html: string; title: string; description: string }[];

  beforeAll(() => {
    execFileSync(process.execPath, ['scripts/build-pages.mjs'], { cwd: root });
    pages = htmlPages().map((file) => {
      const html = readFileSync(file, 'utf8');
      return {
        file,
        url: urlOf(file),
        html,
        title: unescape(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? ''),
        description: unescape(html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? ''),
      };
    });
  }, 60_000);

  it('have a unique title and a description that fits and ends cleanly', () => {
    expect(new Set(pages.map((p) => p.title)).size).toBe(pages.length);
    for (const { url, title, description } of pages) {
      expect(title, url).not.toBe('');
      expect(description.length, url).toBeGreaterThan(50);
      expect(description.length, url).toBeLessThanOrEqual(160);
      expect(description, url).toMatch(/[.!?…)]$/);
    }
  });

  it('have one h1 and point their canonical at themselves', () => {
    for (const { url, html } of pages) {
      expect(html.match(/<h1[\s>]/g), url).toHaveLength(1);
      expect(html.match(/<link rel="canonical" href="([^"]*)"/)?.[1], url).toBe(url);
    }
  });

  it('have structured data that parses', () => {
    for (const { url, html } of pages) {
      for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
        expect(JSON.parse(json!)['@context'], url).toBe('https://schema.org');
      }
    }
  });

  it('only link to pages that exist', () => {
    for (const { file, url, html } of pages) {
      for (const [, href] of html.matchAll(/<a [^>]*href="([^"#]*)/g)) {
        if (!href || /^[a-z-]+:/i.test(href)) continue;
        const target = resolve(dirname(file), href);
        expect(existsSync(href.endsWith('/') ? join(target, 'index.html') : target), `${url} links to ${href}`).toBe(true);
      }
    }
  });

  it('are all in the sitemap, and nothing else is', () => {
    const sitemap = readFileSync(join(site, 'sitemap.xml'), 'utf8');
    const listed = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!);
    expect(listed.sort()).toEqual(pages.map((p) => p.url).sort());
  });

  it('include a 404 page that search engines skip', () => {
    const html = readFileSync(join(site, '404.html'), 'utf8');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).not.toMatch(/href="\.\.?\//);
  });
});
