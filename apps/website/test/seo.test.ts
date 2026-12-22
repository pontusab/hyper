import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import robots from "../app/robots"
import sitemap from "../app/sitemap"
import { DESCRIPTION, HOME_TITLE, pageMetadata } from "../lib/site"

const ROOT = join(import.meta.dir, "..")

describe("crawling", () => {
  test("robots.txt allows everything and points at the sitemap", () => {
    expect(robots()).toEqual({
      rules: { userAgent: "*", allow: "/" },
      sitemap: "https://hyperjs.ai/sitemap.xml",
    })
  })

  test("the sitemap lists every docs file exactly once", async () => {
    const urls = sitemap().map((entry) => entry.url)
    expect(new Set(urls).size).toBe(urls.length)

    const files = await Array.fromAsync(new Bun.Glob("**/*.mdx").scan(join(ROOT, "content/docs")))
    for (const file of files) {
      const slug = file.replace(/\.mdx$/, "")
      expect(urls).toContain(`https://hyperjs.ai/docs${slug === "index" ? "" : `/${slug}`}`)
    }
  })
})

describe("metadata", () => {
  test("the homepage metadata uses the hero copy", async () => {
    const hero = (await readFile(join(ROOT, "components/hero.tsx"), "utf8")).replace(/\s+/g, " ")
    expect(hero).toContain(`${HOME_TITLE.replace("Hyper — ", "")}.`)
    expect(hero).toContain(DESCRIPTION)
  })

  test("a page's social URL matches its canonical", () => {
    const meta = pageMetadata({ title: "Routing", description: "d", path: "/docs/routing" })
    expect(meta.alternates?.canonical).toBe("https://hyperjs.ai/docs/routing")
    expect(meta.openGraph?.url).toBe("https://hyperjs.ai/docs/routing")
  })

  test("Markdown pages name the HTML page as canonical", async () => {
    // The docs directory resolves from the cwd at import time, and CI runs from the repo root.
    const cwd = process.cwd()
    process.chdir(ROOT)
    const { GET } = await import("../app/api/docs-md/[[...slug]]/route").finally(() =>
      process.chdir(cwd),
    )
    const res = await GET(new Request("http://localhost/"), {
      params: Promise.resolve({ slug: ["benchmarks"] }),
    })
    expect(res.headers.get("link")).toBe('<https://hyperjs.ai/docs/benchmarks>; rel="canonical"')
    const body = await res.text()
    expect(body).toContain("| Hyper | Bun AOT |")
    expect(body).not.toContain("<BenchmarkTable")
  })
})
