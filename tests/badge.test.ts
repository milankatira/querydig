import { describe, expect, it } from 'vitest';
import { badgeMarkdown, badgeUrl, upsertBadge, BADGE_START, BADGE_END } from '../src/report/badge.js';

describe('badge', () => {
  it('colours by grade and escapes shields syntax', () => {
    expect(badgeUrl('A', 94)).toBe('https://img.shields.io/badge/query_health-A_94-brightgreen');
    expect(badgeUrl('C', 71)).toMatch(/-yellow$/);
    expect(badgeUrl('F', 0)).toMatch(/-red$/);
    expect(badgeUrl('?', 1)).toMatch(/-lightgrey$/);
  });

  it('renders a linked Markdown image', () => {
    expect(badgeMarkdown({ grade: 'B', score: 82 })).toBe(
      '[![query health: B 82](https://img.shields.io/badge/query_health-B_82-green)](https://milankatira.github.io/querydig/)',
    );
  });

  it('inserts after the first heading, then updates in place', () => {
    const readme = '# my-app\n\nSome text.\n';
    const once = upsertBadge(readme, badgeMarkdown({ grade: 'C', score: 70 }));
    expect(once.startsWith('# my-app\n\n' + BADGE_START)).toBe(true);
    expect(once).toContain('Some text.');
    const twice = upsertBadge(once, badgeMarkdown({ grade: 'A', score: 95 }));
    expect(twice.split(BADGE_START).length - 1).toBe(1);
    expect(twice.split(BADGE_END).length - 1).toBe(1);
    expect(twice).toContain('A_95');
    expect(twice).not.toContain('C_70');
  });

  it('prepends when there is no heading', () => {
    expect(upsertBadge('', 'X').startsWith(BADGE_START)).toBe(true);
  });
});
