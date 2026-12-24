/**
 * `Bun.file()` for Node: a lazy `Blob` over a path, so `new Response(file)` streams it.
 */

import { createReadStream, statSync } from "node:fs"
import { extname } from "node:path"
import { Readable } from "node:stream"

const MIME: Record<string, string> = {
  ".css": "text/css;charset=utf-8",
  ".csv": "text/csv;charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html;charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript;charset=utf-8",
  ".json": "application/json;charset=utf-8",
  ".mjs": "text/javascript;charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain;charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".xml": "text/xml;charset=utf-8",
}

export class NodeFile extends Blob {
  readonly #path: string
  readonly #type: string
  readonly #start: number
  readonly #end: number | undefined

  constructor(path: string, type?: string, start = 0, end?: number) {
    super([])
    this.#path = path
    this.#type = type ?? MIME[extname(path).toLowerCase()] ?? "application/octet-stream"
    this.#start = start
    this.#end = end
  }
  get name(): string {
    return this.#path
  }
  override get type(): string {
    return this.#type
  }
  override get size(): number {
    const size = statSync(this.#path, { throwIfNoEntry: false })?.size ?? 0
    return Math.max(0, Math.min(this.#end ?? size, size) - this.#start)
  }
  override slice(start = 0, end: number = this.size, type: string = this.#type): Blob {
    const size = this.size
    const at = (n: number): number => (n < 0 ? Math.max(0, size + n) : Math.min(n, size))
    return new NodeFile(this.#path, type, this.#start + at(start), this.#start + at(end))
  }
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    // An unreadable path has to throw here: a stream that errors later takes the whole isolate down.
    if (!statSync(this.#path).isFile()) throw new TypeError("Not a file")
    if (this.#end !== undefined && this.#end <= this.#start) return new Blob([]).stream()
    const source = createReadStream(this.#path, {
      start: this.#start,
      ...(this.#end !== undefined && { end: this.#end - 1 }),
    })
    return Readable.toWeb(source) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>
  }
  override async arrayBuffer(): Promise<ArrayBuffer> {
    return new Response(this.stream()).arrayBuffer()
  }
  override async text(): Promise<string> {
    return new Response(this.stream()).text()
  }
  override async json(): Promise<unknown> {
    return JSON.parse(await this.text())
  }
  async exists(): Promise<boolean> {
    return statSync(this.#path, { throwIfNoEntry: false })?.isFile() ?? false
  }
}
