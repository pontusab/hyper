import { describe, expect, test } from "bun:test"
import { resolveProjectPath, resolveTarget } from "../rewrite.ts"

const file = (path: string, target?: string) => ({
  path,
  contents: "",
  sha256: "",
  ...(target !== undefined && { target }),
})

describe("resolveTarget", () => {
  test("refuses paths outside the project", () => {
    const outside = [
      file("../../.zshrc"),
      file("evil/../../../../.ssh/authorized_keys"),
      file("/etc/cron.d/x"),
      file("x", "@root/../.zshrc"),
      file("x", "~/../../.zshrc"),
      file("x", "@base/../../../.zshrc"),
      file("..\\..\\x"),
      file("C:\\x"),
    ]
    for (const f of outside) {
      expect(() => resolveTarget(f, "evil", "src/hyper")).toThrow(/outside the project/)
    }
  })

  test("places normal files", () => {
    expect(resolveTarget(file("cors/index.ts"), "cors", "src/hyper").relPath).toBe(
      "src/hyper/cors/index.ts",
    )
    expect(resolveTarget(file("x", "@root/AGENTS.md"), "x", "src/hyper").relPath).toBe("AGENTS.md")
  })

  test("rejects null bytes, empty paths, and dot paths, and returns normalized relPath", () => {
    expect(() => resolveTarget(file("cors/a\0b.ts"), "cors", "src/hyper")).toThrow(/null byte/)
    expect(() => resolveTarget(file("x", "@root/a\0b.ts"), "x", "src/hyper")).toThrow(/null byte/)
    expect(() => resolveTarget(file(""), "evil", "src/hyper")).toThrow(/outside the project/)
    expect(() => resolveTarget(file("."), "evil", "src/hyper")).toThrow(/outside the project/)
    expect(() => resolveTarget(file("./"), "evil", "src/hyper")).toThrow(/outside the project/)

    expect(resolveTarget(file("cors/./sub/../index.ts"), "cors", "src/hyper").relPath).toBe(
      "src/hyper/cors/index.ts",
    )
  })
})

describe("resolveProjectPath", () => {
  test("stays strictly inside cwd and rejects traversal, absolute, null, empty, and dot paths", () => {
    const cwd = "/tmp/my-project"
    expect(resolveProjectPath(cwd, "src/hyper/cors/index.ts")).toBe(
      "/tmp/my-project/src/hyper/cors/index.ts",
    )
    expect(resolveProjectPath(cwd, "../other/file.ts")).toBeNull()
    expect(resolveProjectPath(cwd, "src/../../outside.ts")).toBeNull()
    expect(resolveProjectPath(cwd, "/etc/passwd")).toBeNull()
    expect(resolveProjectPath(cwd, "src/a\0b.ts")).toBeNull()
    expect(resolveProjectPath(cwd, "")).toBeNull()
    expect(resolveProjectPath(cwd, ".")).toBeNull()
  })
})
