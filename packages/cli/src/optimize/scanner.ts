/**
 * Zero-dependency, lexer-aware TypeScript scanner for `hyper optimize`.
 *
 * Strips comments and masks string/template/regex literals while preserving
 * exact line breaks so downstream rules never match inside comments or strings
 * and always report accurate 1-indexed `file:line` locations.
 */

export interface HandlerScope {
  readonly file: string
  readonly verb: string
  readonly pathLiteral?: string
  readonly startOffset: number
  readonly endOffset: number
  readonly startLine: number
  readonly paramsText: string
  readonly bodyClean: string
  readonly bodyRaw: string
}

/**
 * Produce a same-length, same-line-number masked view of `source` where:
 * - `// ...` and `/* ... *\/` comments are replaced by spaces (preserving `\n`)
 * - `'...'`, `"..."`, and simple `` `...` `` string contents are replaced by spaces
 * - regex literal bodies `/.../` are replaced by spaces
 *
 * Template literal `${ ... }` expressions remain visible so code inside interpolations
 * is still scanned accurately.
 */
export function maskSource(source: string): string {
  const len = source.length
  const out: string[] = new Array(len)
  let i = 0
  let prevSigChar = ""
  const templateBraceDepths: number[] = []
  let braceDepth = 0

  const writeBlank = (idx: number): void => {
    out[idx] = source[idx] === "\n" ? "\n" : " "
  }

  while (i < len) {
    const ch = source[i]!
    const next = source[i + 1]

    // Single-line comment
    if (ch === "/" && next === "/") {
      writeBlank(i)
      writeBlank(i + 1)
      i += 2
      while (i < len && source[i] !== "\n") {
        writeBlank(i)
        i++
      }
      continue
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      writeBlank(i)
      writeBlank(i + 1)
      i += 2
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        writeBlank(i)
        i++
      }
      if (i < len) {
        writeBlank(i)
        writeBlank(i + 1)
        i += 2
      }
      continue
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch
      out[i] = quote
      i++
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          writeBlank(i)
          if (i + 1 < len) writeBlank(i + 1)
          i += 2
          continue
        }
        writeBlank(i)
        i++
      }
      if (i < len) {
        out[i] = quote
        i++
      }
      prevSigChar = quote
      continue
    }

    // Template literal
    if (ch === "`") {
      out[i] = "`"
      i++
      while (i < len) {
        if (source[i] === "\\") {
          writeBlank(i)
          if (i + 1 < len) writeBlank(i + 1)
          i += 2
          continue
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          out[i] = " "
          out[i + 1] = " "
          i += 2
          templateBraceDepths.push(braceDepth)
          braceDepth++
          prevSigChar = "{"
          break
        }
        if (source[i] === "`") {
          out[i] = "`"
          i++
          prevSigChar = "`"
          break
        }
        writeBlank(i)
        i++
      }
      continue
    }

    // Resume template literal after closing `}` of `${...}`
    if (ch === "}" && templateBraceDepths.length > 0) {
      braceDepth--
      if (braceDepth === templateBraceDepths[templateBraceDepths.length - 1]) {
        templateBraceDepths.pop()
        out[i] = " "
        i++
        while (i < len) {
          if (source[i] === "\\") {
            writeBlank(i)
            if (i + 1 < len) writeBlank(i + 1)
            i += 2
            continue
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            out[i] = " "
            out[i + 1] = " "
            i += 2
            templateBraceDepths.push(braceDepth)
            braceDepth++
            prevSigChar = "{"
            break
          }
          if (source[i] === "`") {
            out[i] = "`"
            i++
            prevSigChar = "`"
            break
          }
          writeBlank(i)
          i++
        }
        continue
      }
      out[i] = ch
      prevSigChar = ch
      i++
      continue
    }

    // Regex literal heuristic: `/` after expression-starting punctuation
    if (
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      (prevSigChar === "" || "=(,:;[!?&|+-*~^{}%\n".includes(prevSigChar))
    ) {
      out[i] = "/"
      i++
      let inClass = false
      while (i < len && source[i] !== "\n") {
        if (source[i] === "\\") {
          writeBlank(i)
          if (i + 1 < len) writeBlank(i + 1)
          i += 2
          continue
        }
        if (source[i] === "[") inClass = true
        else if (source[i] === "]") inClass = false
        else if (source[i] === "/" && !inClass) {
          out[i] = "/"
          i++
          while (i < len && /[a-z]/i.test(source[i]!)) {
            out[i] = source[i]!
            i++
          }
          break
        }
        writeBlank(i)
        i++
      }
      prevSigChar = "/"
      continue
    }

    if (ch === "{") braceDepth++
    else if (ch === "}" && braceDepth > 0) braceDepth--

    out[i] = ch
    if (ch !== " " && ch !== "\t" && ch !== "\r") prevSigChar = ch
    i++
  }

  return out.join("")
}

/** Convert a 0-based character offset to a 1-based line number. */
export function offsetToLine(source: string, offset: number): number {
  let line = 1
  const end = Math.min(offset, source.length)
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) line++
  }
  return line
}

const CALL_RE = /\.(get|post|put|patch|delete|all|handle)\s*\(/g

function findMatchingClose(
  clean: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0
  for (let i = openIdx; i < clean.length; i++) {
    const ch = clean[i]
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Split top-level comma-separated argument spans inside `(...)`. */
function splitTopLevelArgs(
  clean: string,
  start: number,
  end: number,
): Array<{ readonly start: number; readonly end: number }> {
  const args: Array<{ readonly start: number; readonly end: number }> = []
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let curStart = start

  for (let i = start; i < end; i++) {
    const ch = clean[i]
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen--
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace--
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket--
    else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      args.push({ start: curStart, end: i })
      curStart = i + 1
    }
  }
  if (curStart < end) args.push({ start: curStart, end })
  return args
}

function unquoteLiteral(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith("`") && trimmed.endsWith("`") && !trimmed.includes("${")))
  ) {
    return trimmed.slice(1, -1)
  }
  return undefined
}

/**
 * Extract all Hyper route handler scopes (`.get(...)`, `.post(...)`, ..., `.handle(...)`)
 * from a TypeScript file using the comment/string-masked source view.
 */
export function extractHandlerScopes(
  file: string,
  raw: string,
  clean: string = maskSource(raw),
): readonly HandlerScope[] {
  const scopes: HandlerScope[] = []
  CALL_RE.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = CALL_RE.exec(clean)) !== null) {
    const verb = match[1]!
    const openParen = match.index + match[0].length - 1
    const closeParen = findMatchingClose(clean, openParen, "(", ")")
    if (closeParen === -1) continue

    const args = splitTopLevelArgs(clean, openParen + 1, closeParen)
    if (args.length === 0) continue

    // Skip `Map.get(key)` / `Headers.get("...")` / `req.headers.get(...)`:
    // Hyper verb calls either have >=2 args (`.get("/path", handler)` or `.get("/path", opts, handler)`)
    // or are `.handle(handler)` with 1 function argument.
    let pathLiteral: string | undefined
    let resolvedVerb = verb.toUpperCase()
    let handlerSpan: { readonly start: number; readonly end: number } | undefined

    if (verb === "handle") {
      handlerSpan = args[0]
      const lookback = raw.slice(Math.max(0, match.index - 400), match.index)
      const chainRe = /\broute\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*(['"`])(\/[^'"`]*)\2/g
      let lastChain: RegExpExecArray | null = null
      let c: RegExpExecArray | null
      while ((c = chainRe.exec(lookback)) !== null) lastChain = c
      if (lastChain) {
        resolvedVerb = lastChain[1]!.toUpperCase()
        pathLiteral = lastChain[3]!
      } else {
        resolvedVerb = "HANDLE"
      }
    } else {
      if (args.length < 2) continue
      const firstRaw = raw.slice(args[0]!.start, args[0]!.end)
      pathLiteral = unquoteLiteral(firstRaw)
      if (pathLiteral === undefined || !pathLiteral.startsWith("/")) continue
      handlerSpan = args[args.length - 1]
    }

    if (!handlerSpan) continue
    const hClean = clean.slice(handlerSpan.start, handlerSpan.end)
    const trimLead = hClean.length - hClean.trimStart().length
    const hStart = handlerSpan.start + trimLead
    const hCleanTrim = clean.slice(hStart, handlerSpan.end).trimEnd()

    // Must be an arrow function or function expression
    let paramsText = ""
    let bodyRelStart = -1

    const arrowIdx = findTopLevelArrow(hCleanTrim)
    if (arrowIdx !== -1) {
      paramsText = hCleanTrim.slice(0, arrowIdx).trim()
      bodyRelStart = arrowIdx + 2
    } else if (/^(?:async\s+)?function\b/.test(hCleanTrim)) {
      const pOpen = hCleanTrim.indexOf("(")
      const pClose = pOpen !== -1 ? findMatchingClose(hCleanTrim, pOpen, "(", ")") : -1
      const bOpen = pClose !== -1 ? hCleanTrim.indexOf("{", pClose) : -1
      if (pOpen !== -1 && pClose !== -1 && bOpen !== -1) {
        paramsText = hCleanTrim.slice(pOpen, pClose + 1).trim()
        bodyRelStart = bOpen
      }
    }

    if (bodyRelStart === -1) continue

    const bodyStart = hStart + bodyRelStart
    const bodyEnd = hStart + hCleanTrim.length
    scopes.push({
      file,
      verb: resolvedVerb,
      ...(pathLiteral !== undefined && { pathLiteral }),
      startOffset: bodyStart,
      endOffset: bodyEnd,
      startLine: offsetToLine(raw, hStart),
      paramsText,
      bodyClean: clean.slice(bodyStart, bodyEnd),
      bodyRaw: raw.slice(bodyStart, bodyEnd),
    })
  }

  return scopes
}

function findTopLevelArrow(s: string): number {
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  for (let i = 0; i < s.length - 1; i++) {
    const ch = s[i]
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen--
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace--
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket--
    else if (
      ch === "=" &&
      s[i + 1] === ">" &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      return i
    }
  }
  return -1
}
