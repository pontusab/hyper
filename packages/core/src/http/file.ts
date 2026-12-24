/**
 * Safe disk file response helper (`Bun.file`) refusing `..` path traversal and null bytes by default.
 */

import type { BunFile } from "bun"
import { HyperError } from "../security/error.ts"

export interface FileOptions {
  /** Allow `..` path segments. Only set for paths already sandboxed upstream. Default: `false`. */
  readonly allowTraversal?: boolean
  /** Override MIME type; otherwise Bun sniffs from extension. */
  readonly type?: string
}

export function file(path: string, opts: FileOptions = {}): BunFile {
  if (path.includes("\0") || (!opts.allowTraversal && hasTraversal(path))) {
    throw new HyperError({
      status: 400,
      code: "path_traversal",
      message: "Refusing to serve a path containing '..' segments or null bytes.",
      why: "Path traversal and null-byte truncation are common file-serving attacks; Hyper rejects them at the file helper.",
      fix: "Pass `allowTraversal: true` only when serving from a sandboxed prefix you control.",
    })
  }
  return Bun.file(path, opts.type ? { type: opts.type } : undefined)
}

function hasTraversal(p: string): boolean {
  for (const seg of p.replace(/\\/g, "/").split("/")) {
    if (seg === "..") return true
  }
  return false
}
