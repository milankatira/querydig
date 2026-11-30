/** README badge for the query health grade: a static shields.io image that links back to querydig. */

export const BADGE_LINK = 'https://milankatira.github.io/querydig/';
export const BADGE_START = '<!-- querydig-badge -->';
export const BADGE_END = '<!-- /querydig-badge -->';

const COLORS: Record<string, string> = { A: 'brightgreen', B: 'green', C: 'yellow', D: 'orange', F: 'red' };

/** shields.io escapes: "-" → "--", "_" → "__", space → "_" (then URL-encode the rest). */
const shield = (s: string) => encodeURIComponent(s.replace(/-/g, '--').replace(/_/g, '__').replace(/ /g, '_'));

export function badgeUrl(grade: string, score: number): string {
  return `https://img.shields.io/badge/${shield('query health')}-${shield(`${grade} ${score}`)}-${COLORS[grade] ?? 'lightgrey'}`;
}

export function badgeMarkdown(s: { grade: string; score: number }): string {
  return `[![query health: ${s.grade} ${s.score}](${badgeUrl(s.grade, s.score)})](${BADGE_LINK})`;
}

/**
 * Put the badge into a README: replace the block between the querydig-badge markers, or insert one
 * after the first heading (or at the top). Running it again only updates the grade.
 */
export function upsertBadge(readme: string, md: string): string {
  const block = `${BADGE_START}\n${md}\n${BADGE_END}`;
  const start = readme.indexOf(BADGE_START);
  const end = readme.indexOf(BADGE_END);
  if (start !== -1 && end > start) return readme.slice(0, start) + block + readme.slice(end + BADGE_END.length);
  const heading = /^#\s.*$/m.exec(readme);
  if (heading) {
    const at = heading.index + heading[0].length;
    return `${readme.slice(0, at)}\n\n${block}\n${readme.slice(at).replace(/^\n+/, '\n')}`;
  }
  return `${block}\n\n${readme}`;
}
