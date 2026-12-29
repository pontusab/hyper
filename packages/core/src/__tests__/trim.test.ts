import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FORBIDDEN_JSON_KEYS, assertNoProtoKeys, timingSafeEqualStr } from "../index.ts"
import { parseJsonBody } from "../http/request.ts"
import { isForbiddenJsonKey } from "../security/defaults.ts"

describe("bun compile --trim", () => {
  // One "constructor" literal or `node:crypto` import anywhere in core undoes this.
  test("a core app does not keep eval or node:crypto", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-trim-"))
    try {
      const entry = join(dir, "app.ts")
      const core = JSON.stringify(join(import.meta.dir, "../index.ts"))
      await writeFile(
        entry,
        `import { Hyper } from ${core}\nnew Hyper().get("/", () => "hi").listen()\n`,
      )
      const p = Bun.spawn(
        [
          "bun",
          "compile",
          "--production",
          "--trim",
          "--explain=trim",
          `--tsconfig-override=${join(import.meta.dir, "../../../../tsconfig.base.json")}`,
          `--outfile=${join(dir, "app")}`,
          entry,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [out, err, code] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited])
      const report = out + err
      expect(code).toBe(0)
      expect(report).toContain("trim: removed eval, new Function")
      expect(report).not.toContain("trim: kept node:crypto")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)

  test("bare GET app() tree-shakes body parsing, ws, env, projections, invoke, testApp, and Hyper", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-bundle-"))
    try {
      const entry = join(dir, "hello.ts")
      const core = JSON.stringify(join(import.meta.dir, "../index.ts"))
      await writeFile(
        entry,
        `import { app, route } from ${core}\nexport default app({ routes: [route.get("/").handle(() => "hi")] })\n`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        minify: true,
        target: "bun",
        metafile: true,
      })
      expect(built.success).toBe(true)
      const out = Object.values(built.metafile.outputs)[0]!
      const kept = Object.entries(out.inputs)
        .filter(([, info]) => info.bytesInOutput > 0)
        .map(([path]) => path)

      for (const dropped of [
        "http/request.ts",
        "http/ws.ts",
        "schema/env.ts",
        "schema/context.ts",
        "schema/response-validation.ts",
        "tooling/invoke.ts",
        "tooling/test.ts",
        "tooling/projection.ts",
        "runtime/sub-app.ts",
        "runtime/server.ts",
        "runtime/pages.ts",
        "routing/hyper.ts",
      ]) {
        expect(kept.some((p) => p.endsWith(dropped))).toBe(false)
      }
      expect(out.bytes).toBeLessThan(37_500)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("guards rewritten for --trim behave the same", () => {
  test("constructor is still a forbidden key", async () => {
    expect(FORBIDDEN_JSON_KEYS).toEqual(["__proto__", "constructor", "prototype"])
    expect(isForbiddenJsonKey("constructor")).toBe(true)
    expect(isForbiddenJsonKey("constructoR")).toBe(false)
    const text = '{"a":[{"constructor":{"x":1}}]}'
    expect(() => assertNoProtoKeys(JSON.parse(text))).toThrow("constructor")
    const req = new Request("http://local/", { method: "POST", body: text })
    await expect(parseJsonBody(req)).rejects.toThrow()
  })

  test("timingSafeEqualStr compares by value", () => {
    expect(timingSafeEqualStr("secret", "secret")).toBe(true)
    expect(timingSafeEqualStr("secret", "secreT")).toBe(false)
    expect(timingSafeEqualStr("secret", "secret2")).toBe(false)
  })
})
