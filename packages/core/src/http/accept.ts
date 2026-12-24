/**
 * RFC 9110 `Accept-Encoding` negotiation (`q=0` explicitly disallows an encoding).
 */

export function acceptsEncoding(header: string, encoding: string): boolean {
  const enc = encoding.toLowerCase()
  const list = header.toLowerCase()
  if (!list.includes(enc) && !list.includes("*")) return false
  let wildcard = false
  for (const part of list.split(",")) {
    const [name, ...params] = part.split(";")
    const token = name!.trim()
    if (token !== enc && token !== "*") continue
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
    const allowed = q === undefined || Number(q.slice(2)) > 0
    if (token === enc) return allowed
    wildcard = allowed
  }
  return wildcard
}
