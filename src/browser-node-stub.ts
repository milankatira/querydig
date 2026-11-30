// Browser stand-ins for the Node built-ins referenced by src/parser.ts (the CLI's grammar loader)
// and web-tree-sitter's Node code path. The playground bundle never calls them.
export const createRequire = () => () => ({});
export const existsSync = () => false;
export const readFileSync = (): never => { throw new Error('no file system in the browser'); };
export const dirname = (p: string) => p;
export const join = (...p: string[]) => p.join('/');
export const fileURLToPath = (u: unknown) => String(u);
export default {};
