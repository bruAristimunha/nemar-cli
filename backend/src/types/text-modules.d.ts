/**
 * Text-module imports (`import text from "./file.txt"`): wrangler's default module rules bundle a
 * `.txt` file as its text, and Bun resolves it the same way (`bun-types` declares it for the root
 * project). Used by `shared/standard-edits/license.ts` for the vendored official license texts.
 */
declare module "*.txt" {
  const text: string;
  export default text;
}
