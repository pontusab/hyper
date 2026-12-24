/** The part of `@cloudflare/workers-types` this app needs. The whole package conflicts with Bun's types. */
declare module "cloudflare:workers" {
  export const env: Record<string, unknown>
  export function waitUntil(promise: Promise<unknown>): void
}
