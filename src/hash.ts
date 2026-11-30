import { createHash } from 'node:crypto';

/** Stable hex digest used for finding fingerprints (baselines depend on it: keep SHA-1). */
export const digest = (s: string): string => createHash('sha1').update(s).digest('hex');
