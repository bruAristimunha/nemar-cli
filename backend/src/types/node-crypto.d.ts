/**
 * The part of `node:crypto` the Worker uses: an incremental SHA-256 (the direct derivative store hashes a file
 * chunk by chunk as it streams, plan derivative-store-direct, card D2) and the MD5 S3's multi-object delete
 * needs as `Content-MD5`. workerd provides the module under the
 * `nodejs_compat` flag (`wrangler-sccn.toml`), and Bun provides it natively, but the backend's type configuration
 * loads only `@cloudflare/workers-types`, which does not declare it. The test configurations load `bun-types`
 * (and Node's types with it) and never include this file.
 */
declare module "node:crypto" {
  interface Hash {
    update(data: Uint8Array): Hash;
    digest(encoding: "hex" | "base64"): string;
  }
  export function createHash(algorithm: "sha256" | "md5"): Hash;
}
