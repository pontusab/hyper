/**
 * Whether an `Accept-Encoding` header allows `encoding`. An encoding the header names
 * is judged by its own `q` value, others by `*`; `q=0` means "don't send this".
 */
export function acceptsEncoding(header: string, encoding: string): boolean {
  const list = header.toLowerCase()
  if (!list.includes(encoding) && !list.includes("*")) return false
  let wildcard = false
  for (const part of list.split(",")) {
    const [name, ...params] = part.split(";")
    const token = name!.trim()
    if (token !== encoding && token !== "*") continue
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
    const allowed = q === undefined || Number(q.slice(2)) > 0
    if (token === encoding) return allowed
    wildcard = allowed
  }
  return wildcard
}
