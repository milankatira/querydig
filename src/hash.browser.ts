/**
 * Browser stand-in for ./hash.ts (no node:crypto). Fingerprints only matter for baselines,
 * which the playground doesn't use, so a fast non-cryptographic FNV-1a hash is enough.
 */
export const digest = (s: string): string => {
  let a = 0x811c9dc5, b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  const h = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return h(a) + h(b) + h(a ^ b) + h(Math.imul(a, b));
};
