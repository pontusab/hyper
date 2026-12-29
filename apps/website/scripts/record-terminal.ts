#!/usr/bin/env bun
/**
 * Records the homepage terminal session.
 *
 * Drives a real zsh in a PTY against the *published* CLI, from an empty home
 * directory so nothing comes from a warm cache. Output goes through a headless
 * terminal emulator and is stored as timed line changes, which the site replays
 * without shipping an emulator.
 *
 *   bun run record:terminal
 *   bun run record:terminal --local   # this checkout's CLI, to preview a release
 *
 * Needs network access, and port 3000 must be free.
 */

import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Terminal } from "@xterm/headless"
import type { Chapter, Frame, Recording, Span } from "../lib/terminal-recording"

const COLS = 84
const ROWS = 26
const OUT = resolve(import.meta.dir, "../content/terminal-session.json")
/** Longest pause kept in the replay; real waits beyond this are shortened. */
const MAX_IDLE_MS = 1400
const FRAME_MS = 33

/** Checks the port without sending a request, which would show up in the app's log. */
async function isListening() {
  try {
    const socket = await Bun.connect({ hostname: "localhost", port: 3000, socket: { data() {} } })
    socket.end()
    return true
  } catch {
    return false
  }
}

if (await isListening()) throw new Error("port 3000 is in use; stop that server before recording")

// Kept short because `hyper build` prints the absolute output path.
const home = await realpath(await mkdtemp("/tmp/hyper-"))
await mkdir(join(home, ".tmp"))

// Puts `bunx` and `bun` shims first on PATH when `--local` is passed so recording uses this checkout.
const localBin = process.argv.includes("--local") ? join(home, ".bin") : undefined
if (localBin) {
  const cli = resolve(import.meta.dir, "../../../packages/cli/bin/hyper.js")
  const createHyper = resolve(import.meta.dir, "../../../packages/create-hyper/bin/create-hyper.js")
  await mkdir(localBin)
  await Bun.write(
    join(localBin, "bunx"),
    `#!/bin/sh\ncase "$1" in\n  hyper|@usehyper/cli|@usehyper/cli@*) shift; exec "${process.execPath}" "${cli}" "$@" ;;\nesac\nexec "${process.execPath}" x "$@"\n`,
  )
  await chmod(join(localBin, "bunx"), 0o755)
  await Bun.write(
    join(localBin, "bun"),
    `#!/bin/sh
if [ "$1" = "create" ] && [ "$2" = "hyper" ]; then
  shift 2
  exec "${process.execPath}" "${createHyper}" "$@" --offline
fi
if [ "$1" = "install" ] && [ -f package.json ]; then
  "${process.execPath}" -e 'const p = JSON.parse(await Bun.file("package.json").text()); if (p.devDependencies?.["@usehyper/cli"]) { p.devDependencies["@usehyper/cli"] = "latest"; await Bun.write("package.json", JSON.stringify(p, null, 2) + "\\n"); }'
fi
exec "${process.execPath}" "$@"
`,
  )
  await chmod(join(localBin, "bun"), 0o755)
}

const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 5000, allowProposedApi: true })
const decoder = new TextDecoder()
const frames: Frame[] = []
const chapters: Chapter[] = []
let previous: string[] = []
let transcript = ""
let dirty = false
let cursorVisible = true
for (const final of ["h", "l"]) {
  term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
    if (params.includes(25)) cursorVisible = final === "h"
    return false
  })
}
const startedAt = performance.now()

function color(mode: "fg" | "bg", cell: NonNullable<ReturnType<typeof readCell>>) {
  const isDefault = mode === "fg" ? cell.isFgDefault() : cell.isBgDefault()
  if (isDefault) return undefined
  const value = mode === "fg" ? cell.getFgColor() : cell.getBgColor()
  const isRgb = mode === "fg" ? cell.isFgRGB() : cell.isBgRGB()
  return isRgb ? `#${value.toString(16).padStart(6, "0")}` : value
}

function readCell(line: number, column: number) {
  return term.buffer.active.getLine(line)?.getCell(column)
}

function readLine(index: number): Span[] {
  const spans: Span[] = []
  let lastStyle = ""
  for (let x = 0; x < COLS; x++) {
    const cell = readCell(index, x)
    if (!cell || cell.getWidth() === 0) continue
    const fg = color("fg", cell)
    const bg = color("bg", cell)
    const style = {
      ...(fg !== undefined && { f: fg }),
      ...(bg !== undefined && { b: bg }),
      ...(cell.isBold() && { s: 1 as const }),
      ...(cell.isDim() && { d: 1 as const }),
      ...(cell.isUnderline() && { u: 1 as const }),
      ...(cell.isInverse() && { i: 1 as const }),
    }
    const key = JSON.stringify(style)
    const chars = cell.getChars() || " "
    const last = spans.at(-1)
    if (last && key === lastStyle) spans[spans.length - 1] = { ...last, t: last.t + chars }
    else spans.push({ t: chars, ...style })
    lastStyle = key
  }
  // Drop unstyled trailing whitespace.
  const tail = spans.at(-1)
  if (tail && Object.keys(tail).length === 1) {
    const trimmed = tail.t.trimEnd()
    if (trimmed) spans[spans.length - 1] = { t: trimmed }
    else spans.pop()
  }
  return spans
}

function capture() {
  if (!dirty) return
  dirty = false
  const buffer = term.buffer.active
  const lines: [number, Span[]][] = []
  const next: string[] = []
  for (let i = 0; i < buffer.length; i++) {
    const spans = readLine(i)
    const key = JSON.stringify(spans)
    next.push(key)
    if ((previous[i] ?? "[]") !== key) lines.push([i, spans])
  }
  previous = next
  frames.push({
    at: Math.round(performance.now() - startedAt),
    rows: buffer.length,
    cursor: cursorVisible ? [buffer.baseY + buffer.cursorY, buffer.cursorX] : null,
    lines,
  })
}

const shell = Bun.spawn(["/bin/zsh", "-f", "-i"], {
  cwd: home,
  env: {
    HOME: home,
    TMPDIR: join(home, ".tmp"),
    PATH: `${localBin ? `${localBin}:` : ""}${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    SHELL: "/bin/zsh",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    GIT_PAGER: "cat",
    LANG: "en_US.UTF-8",
    PS1: "%F{39}%~%f %B$%b ",
    PROMPT_EOL_MARK: "",
  },
  terminal: {
    cols: COLS,
    rows: ROWS,
    data(_terminal, data) {
      transcript += decoder.decode(data, { stream: true })
      term.write(data, () => {
        dirty = true
      })
    },
  },
})
const pty = shell.terminal!
const timer = setInterval(capture, FRAME_MS)

async function waitFor(pattern: string | RegExp, from: number, timeoutMs = 90_000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const text = Bun.stripANSI(transcript.slice(from))
    if (typeof pattern === "string" ? text.includes(pattern) : pattern.test(text)) return
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for ${pattern}\n${transcript.slice(from)}`)
}

const mark = () => transcript.length

async function type(command: string) {
  for (const char of command) {
    pty.write(char)
    await Bun.sleep(char === " " ? 70 : 34 + Math.random() * 42)
  }
  await Bun.sleep(260)
  const from = mark()
  pty.write("\r")
  return from
}

const prompt = /~\S* \$ $/

async function run(command: string) {
  const from = await type(command)
  await waitFor(prompt, from)
}

function chapter(name: string) {
  capture()
  chapters.push({ name, frame: frames.length })
}

async function answer(question: string, from: number, thinkMs: number) {
  await waitFor(question, from)
  await Bun.sleep(thinkMs)
  const next = mark()
  pty.write("\r")
  return next
}

async function untilListening() {
  const deadline = performance.now() + 20_000
  while (!(await isListening())) {
    if (performance.now() > deadline) {
      throw new Error(`server did not start\n${Bun.stripANSI(transcript.slice(-2000))}`)
    }
    await Bun.sleep(50)
  }
}

const APP_BEFORE_OPTIMIZE = `import { readFileSync } from "node:fs"
import { Hyper, ok, route } from "@hyper/core"

export default new Hyper()
  .get("/health", () => ok({ ok: true }))
  .use(
    route
      .get("/hello/:name")
      .example({ name: "ada", input: { params: { name: "ada" } } })
      .handle((c) => {
        const raw = readFileSync("package.json", "utf8")
        const pkg = JSON.parse(raw) as { name: string }
        return ok({ hello: c.params.name, app: pkg.name })
      }),
  )
`

const APP_AFTER_OPTIMIZE = `import { Hyper, ok, route } from "@hyper/core"
import pkg from "../package.json"

const APP_NAME = pkg.name

export default new Hyper()
  .use(route.get("/health").staticJson({ ok: true }))
  .use(
    route
      .get("/hello/:name")
      .example({ name: "ada", input: { params: { name: "ada" } } })
      .handle(({ params }) => ok({ hello: params.name, app: APP_NAME })),
  )
`

try {
  await waitFor(prompt, 0)

  chapter("Create")
  await Bun.sleep(500)
  let from = await type("bun create hyper app")
  await waitFor("Pick a runtime", from)
  await Bun.sleep(700)
  pty.write("\x1b[B") // briefly highlight Cloudflare Workers
  await Bun.sleep(550)
  pty.write("\x1b[B") // briefly highlight Node.js
  await Bun.sleep(550)
  pty.write("\x1b[A")
  await Bun.sleep(250)
  pty.write("\x1b[A") // back to Bun
  await Bun.sleep(450)
  from = mark()
  pty.write("\r")
  await waitFor("Pick a template", from)
  await Bun.sleep(900)
  pty.write("\x1b[A") // up from the default, API, to Minimal, which doesn't log requests
  await Bun.sleep(700)
  from = mark()
  pty.write("\r")
  from = await answer("Add components", from, 1300)
  from = await answer("AGENTS.md", from, 700)
  from = await answer("Initialize git?", from, 600)
  await waitFor("Ready.", from)
  await waitFor(prompt, from)
  await Bun.sleep(1200)

  chapter("Start")
  await run("cd app")
  await Bun.sleep(300)
  await type("bun run dev")
  await untilListening()
  await Bun.sleep(1400)
  from = mark()
  pty.write("\x03")
  await waitFor(prompt, from)

  chapter("Test")
  await Bun.sleep(500)
  await run("bunx hyper test")
  await Bun.sleep(1000)

  chapter("Optimize")
  // Stage a route with common footguns (blocking readFileSync, full ctx, non-static /health).
  const appDir = join(home, "app")
  await Bun.write(join(appDir, "src/app.ts"), APP_BEFORE_OPTIMIZE)
  Bun.spawnSync(["git", "add", "src/app.ts"], { cwd: appDir })
  Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=dev",
      "-c",
      "user.email=dev@hyperjs.ai",
      "commit",
      "-qm",
      "feat: return app name",
    ],
    { cwd: appDir },
  )
  await Bun.sleep(400)
  await run("bunx hyper optimize")
  await Bun.sleep(2400)
  // Apply the exact safe hints in src/app.ts, show the real git diff, then re-verify.
  await Bun.write(join(appDir, "src/app.ts"), APP_AFTER_OPTIMIZE)
  await run("git diff -U0 src/app.ts")
  await Bun.sleep(1600)
  await run("bunx hyper optimize")
  await Bun.sleep(2400)

  chapter("Build")
  await run("bunx hyper build")
  await Bun.sleep(900)
  await run("./dist/app &")
  await untilListening()
  await Bun.sleep(400)
  await run("curl localhost:3000/hello/ada")
  await Bun.sleep(200)
  capture()
} finally {
  clearInterval(timer)
  pty.write("\x03kill %1\r")
  await Bun.sleep(300)
  shell.kill("SIGKILL") // interactive zsh ignores SIGTERM
  await shell.exited
  await rm(home, { recursive: true, force: true })
}

// Shorten long waits, keeping everything else at recorded speed.
let clock = 0
let last = frames[0]?.at ?? 0
const paced = frames.map((frame) => {
  clock += Math.min(frame.at - last, MAX_IDLE_MS)
  last = frame.at
  return { ...frame, at: clock }
})

const recording: Recording = { cols: COLS, rows: ROWS, chapters, frames: paced }
await Bun.write(OUT, `${JSON.stringify(recording)}\n`)
await Bun.write(join(tmpdir(), "hyper-terminal.txt"), Bun.stripANSI(transcript))
console.log(
  `recorded ${paced.length} frames, ${(clock / 1000).toFixed(1)}s, ${(Bun.file(OUT).size / 1024).toFixed(0)} KB`,
)
