import { describe, expect, test } from "bun:test"
import { resolveTarget } from "../rewrite.ts"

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
})
