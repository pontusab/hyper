#!/usr/bin/env bun
/**
 * Records the real dark-mode WebGPU hero animation (`HyperHeroGpu` +
 * `HeroHeadlineElectric`) at 1200×630 and encodes an iMessage / Open Graph
 * compatible H.264 MP4 (`apps/website/public/og-hero.mp4`).
 *
 * Uses a deterministic virtual clock hook over Chrome DevTools Protocol so
 * every WebGPU compute/render pass and 2D lightning frame steps by an exact
 * frame delta with zero jitter or dropped frames.
 *
 * Usage:
 *   bun run ./tools/record-og-video.ts            # render apps/website/public/og-hero.mp4
 *   bun run ./tools/record-og-video.ts --preview  # capture one verification PNG to /tmp/og-hero-preview.png
 */

import { rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const WORKSPACE = resolve(import.meta.dir, "..")
const WEBSITE_DIR = join(WORKSPACE, "apps/website")
const OUT_MP4 = join(WEBSITE_DIR, "public/og-hero.mp4")
const PREVIEW_PNG = join(tmpdir(), "og-hero-preview.png")

const WIDTH = 1200
const HEIGHT = 630
const DPR = 2
const FPS = Number(process.env.OG_FPS ?? 60)
// Two full SURGE_PERIOD cycles (2 × 3.6s = 7.2s) from hero-mark.ts.
const DURATION_SEC = Number(process.env.OG_DURATION_SEC ?? 7.2)
const TOTAL_FRAMES = Math.round(DURATION_SEC * FPS)
const WARMUP_FRAMES = Math.round(FPS * 1.1)
const PREVIEW_ONLY = process.argv.includes("--preview")

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter((p): p is string => Boolean(p))

async function findChrome(): Promise<string> {
  for (const p of CHROME_CANDIDATES) {
    try {
      await stat(p)
      return p
    } catch {
      // try next
    }
  }
  throw new Error("Could not find Chrome/Chromium. Set CHROME_PATH.")
}

async function pickFreePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
  const port = s.port!
  s.stop(true)
  return port
}

async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // still booting
    }
    await Bun.sleep(150)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

class CdpClient {
  private readonly ws: WebSocket
  private nextId = 0
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >()

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number
        result?: unknown
        error?: { message: string }
      }
      if (msg.id === undefined) return
      const slot = this.pending.get(msg.id)
      if (!slot) return
      this.pending.delete(msg.id)
      if (msg.error) slot.reject(new Error(msg.error.message))
      else slot.resolve(msg.result)
    })
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true })
      ws.addEventListener("error", () => rejectOpen(new Error(`CDP connect failed: ${wsUrl}`)), {
        once: true,
      })
    })
    return new CdpClient(ws)
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const id = ++this.nextId
    return new Promise<T>((resolveReq, rejectReq) => {
      this.pending.set(id, {
        resolve: (v) => resolveReq(v as T),
        reject: rejectReq,
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close(): void {
    this.ws.close()
  }
}

/**
 * Injected before page scripts run:
 *   1. Forces dark mode (`hyper:theme = "dark"`).
 *   2. Wraps `requestAnimationFrame` / `cancelAnimationFrame` / `performance.now`
 *      so once `window.__startStepping()` is called, every frame advances by an
 *      exact deterministic `dt` while letting WebGPU present cleanly.
 */
const CLOCK_HARNESS = `(() => {
  try { localStorage.setItem("hyper:theme", "dark"); } catch {}
  const origRAF = window.requestAnimationFrame.bind(window);
  const origCAF = window.cancelAnimationFrame.bind(window);
  const origNow = performance.now.bind(performance);

  let stepping = false;
  let virtualNow = 0;
  let nextHandle = 1;
  const queued = new Map();
  const nativeToVirtual = new Map();

  window.performance.now = () => (stepping ? virtualNow : origNow());

  window.requestAnimationFrame = (cb) => {
    const id = nextHandle++;
    if (stepping) {
      queued.set(id, cb);
      return id;
    }
    const nativeId = origRAF((ts) => {
      nativeToVirtual.delete(id);
      if (stepping) {
        queued.set(id, cb);
        return;
      }
      cb(ts);
    });
    nativeToVirtual.set(id, nativeId);
    return id;
  };

  window.cancelAnimationFrame = (id) => {
    queued.delete(id);
    const nativeId = nativeToVirtual.get(id);
    if (nativeId !== undefined) {
      nativeToVirtual.delete(id);
      origCAF(nativeId);
    }
  };

  window.__startStepping = () => {
    virtualNow = origNow();
    stepping = true;
    return virtualNow;
  };

  window.__stepFrame = (dtMs) => new Promise((resolve) => {
    virtualNow += dtMs;
    const batch = Array.from(queued.values());
    queued.clear();
    for (const cb of batch) {
      try { cb(virtualNow); } catch (err) { console.error(err); }
    }
    // Wait one real compositor tick so WebGPU & 2D canvas present before capture.
    origRAF(() => origRAF(() => resolve(batch.length)));
  });
})();`

/**
 * Clean 1200×630 OG card framing matching `apps/website/app/opengraph-image.png`:
 * pure black backdrop, large particle HYPER wordmark, electric side & headline
 * bolts, and the single-line white Geist headline directly underneath.
 */
const OG_FRAMING_CSS = `
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    width: ${WIDTH}px !important;
    height: ${HEIGHT}px !important;
    overflow: hidden !important;
    background: #000000 !important;
  }
  header,
  aside,
  footer,
  .home-sections,
  main > section ~ * {
    display: none !important;
  }
  main {
    min-height: ${HEIGHT}px !important;
    height: ${HEIGHT}px !important;
    background: #000000 !important;
  }
  main > section:first-of-type {
    min-height: ${HEIGHT}px !important;
    height: ${HEIGHT}px !important;
    padding: 0 40px !important;
    border: 0 !important;
    justify-content: center !important;
    background: #000000 !important;
  }
  main > section:first-of-type > div {
    max-width: 100% !important;
    transform: translateY(-6px);
  }
  main > section:first-of-type [data-hero-mark] {
    width: 810px !important;
    max-width: 810px !important;
  }
  main > section:first-of-type h1 {
    margin-top: 72px !important;
    max-width: 100% !important;
    font-size: 38px !important;
    line-height: 1.08 !important;
    letter-spacing: -0.04em !important;
    white-space: nowrap !important;
    color: #ffffff !important;
  }
  main > section:first-of-type p,
  main > section:first-of-type h1 ~ * {
    display: none !important;
  }
`

async function main(): Promise<void> {
  const chromePath = await findChrome()
  const nextPort = await pickFreePort()
  const userDir = join(tmpdir(), `hyper-og-chrome-${Date.now()}`)

  console.log(`Starting Next.js production server on http://localhost:${nextPort} ...`)
  const nextProc = Bun.spawn(
    ["bun", "x", "next", "start", "-H", "127.0.0.1", "-p", String(nextPort)],
    { cwd: WEBSITE_DIR, stdout: "pipe", stderr: "pipe" },
  )

  let chromeProc: ReturnType<typeof Bun.spawn> | null = null
  let cdp: CdpClient | null = null

  try {
    await waitForHttp(`http://127.0.0.1:${nextPort}/`)

    chromeProc = Bun.spawn(
      [
        chromePath,
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDir}`,
        `--window-size=${WIDTH},${HEIGHT}`,
        "--enable-unsafe-webgpu",
        "--ignore-gpu-blocklist",
        "--use-angle=metal",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "about:blank",
      ],
      { stdout: "pipe", stderr: "pipe" },
    )

    const stderrReader = chromeProc.stderr.getReader()
    const dec = new TextDecoder()
    let browserWs = ""
    let stderrBuf = ""
    while (!browserWs) {
      const { value, done } = await stderrReader.read()
      if (done) break
      stderrBuf += dec.decode(value)
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) browserWs = match[1]!
    }
    if (!browserWs) throw new Error(`Chrome failed to start:\n${stderrBuf}`)

    const debugPort = new URL(browserWs).port
    const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) =>
      r.json(),
    )) as Array<{ webSocketDebuggerUrl: string; type: string }>
    const pageTarget = targets.find((t) => t.type === "page")
    if (!pageTarget) throw new Error("No Chrome page target found")

    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl)
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: DPR,
      mobile: false,
    })
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: CLOCK_HARNESS })

    console.log("Loading dark-mode Hero page...")
    await cdp.send("Page.navigate", { url: `http://localhost:${nextPort}/` })

    // Wait for fonts, dark theme, and WebGPU canvas to become ready (`opacity-100`).
    const readyInfo = await cdp.send<{ result: { value: { ok: boolean; reason?: string } } }>(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline) {
            const gpuCanvas = document.querySelector("[data-hero-gpu]");
            const elecCanvas = document.querySelector("[data-hero-electric]");
            if (gpuCanvas && elecCanvas && gpuCanvas.classList.contains("opacity-100")) {
              await document.fonts.ready;
              return { ok: true };
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          return {
            ok: false,
            reason: "WebGPU hero did not become ready (opacity-100 not set)",
          };
        })()`,
      },
    )
    if (!readyInfo.result.value.ok) {
      throw new Error(readyInfo.result.value.reason ?? "Hero failed to initialize")
    }

    // Apply OG card framing CSS and force dark theme attributes.
    await cdp.send("Runtime.evaluate", {
      awaitPromise: true,
      expression: `(async () => {
        document.documentElement.dataset.theme = "dark";
        document.documentElement.classList.add("dark");
        document.documentElement.classList.remove("light");
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(OG_FRAMING_CSS)};
        document.head.appendChild(style);
        window.dispatchEvent(new Event("resize"));
        await document.fonts.ready;
        await new Promise((r) => setTimeout(r, 350));
      })()`,
    })

    // Switch into deterministic stepping mode.
    await cdp.send("Runtime.evaluate", { expression: "window.__startStepping()" })

    const dtMs = 1000 / FPS
    console.log(`Warming up ${WARMUP_FRAMES} deterministic frames (${FPS} fps)...`)
    for (let i = 0; i < WARMUP_FRAMES; i++) {
      await cdp.send("Runtime.evaluate", {
        awaitPromise: true,
        expression: `window.__stepFrame(${dtMs})`,
      })
    }

    if (PREVIEW_ONLY) {
      const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      })
      await Bun.write(PREVIEW_PNG, Buffer.from(shot.data, "base64"))
      console.log(`Saved preview PNG -> ${PREVIEW_PNG}`)
      return
    }

    console.log(
      `Recording ${TOTAL_FRAMES} frames (${DURATION_SEC}s @ ${FPS}fps, ${WIDTH}×${HEIGHT}) -> ${OUT_MP4}`,
    )

    const ffmpeg = Bun.spawn(
      [
        "ffmpeg",
        "-y",
        "-loglevel",
        "warning",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-framerate",
        String(FPS),
        "-i",
        "-",
        "-vf",
        `scale=${WIDTH}:${HEIGHT}:flags=lanczos`,
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-level:v",
        "4.0",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "24",
        "-maxrate",
        "3200k",
        "-bufsize",
        "6400k",
        "-preset",
        "veryslow",
        "-g",
        String(FPS * 2),
        "-movflags",
        "+faststart",
        "-an",
        OUT_MP4,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    )

    const t0 = performance.now()
    for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
      await cdp.send("Runtime.evaluate", {
        awaitPromise: true,
        expression: `window.__stepFrame(${dtMs})`,
      })
      const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      })
      ffmpeg.stdin.write(Buffer.from(shot.data, "base64"))
      if ((frame + 1) % FPS === 0 || frame + 1 === TOTAL_FRAMES) {
        const pct = Math.round(((frame + 1) / TOTAL_FRAMES) * 100)
        process.stdout.write(`\rCaptured ${frame + 1}/${TOTAL_FRAMES} frames (${pct}%)`)
      }
    }
    process.stdout.write("\nEncoding MP4...\n")
    await ffmpeg.stdin.end()

    const ffmpegStderr = await new Response(ffmpeg.stderr).text()
    const ffCode = await ffmpeg.exited
    if (ffCode !== 0) {
      throw new Error(`ffmpeg exited ${ffCode}:\n${ffmpegStderr}`)
    }

    const fileStat = await stat(OUT_MP4)
    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1)
    console.log(
      `Wrote ${OUT_MP4} (${(fileStat.size / 1024 / 1024).toFixed(2)} MB) in ${elapsedSec}s`,
    )
  } finally {
    cdp?.close()
    if (chromeProc) {
      chromeProc.kill()
      await chromeProc.exited
    }
    nextProc.kill()
    await nextProc.exited
    await rm(userDir, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
