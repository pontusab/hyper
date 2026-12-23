import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { Hyper, HyperError } from "@hyper/core"
import { PostHog } from "posthog-node"
import { posthog, type PostHogConfig } from "../index.ts"

type Sent = {
  event: string
  distinct_id: string
  properties: Record<string, any>
  options?: Record<string, unknown>
}
const stderr = spyOn(console, "error").mockImplementation(() => {})
afterAll(() => stderr.mockRestore())

/** Runs requests against the real SDK and returns what it sent once the app shut down. */
async function run(
  config: PostHogConfig,
  build: (app: Hyper) => { fetch: (r: Request) => Response | Promise<Response> },
  paths: string[],
): Promise<Sent[]> {
  const sent: Sent[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const raw = new Uint8Array(await req.arrayBuffer())
      const gz = raw[0] === 0x1f && raw[1] === 0x8b
      const text = new TextDecoder().decode(gz ? Bun.gunzipSync(raw) : raw)
      if (text) sent.push(...((JSON.parse(text) as { batch?: Sent[] }).batch ?? []))
      return Response.json({ status: 1 })
    },
  })
  const client = new PostHog("phc_test", { host: `http://localhost:${server.port}` })
  const plugin = posthog(client, config)
  const app = build(new Hyper().use(plugin))
  for (const path of paths) await app.fetch(new Request(`http://local${path}`))
  await plugin.dispose!()
  await server.stop(true)
  return sent
}

describe("@hyper/posthog", () => {
  test("captures events for the current user and delivers them on shutdown", async () => {
    const sent = await run(
      { distinctId: ({ req }) => new URL(req.url).searchParams.get("u") },
      (app) =>
        app.get("/buy", ({ ctx }) => {
          ctx.posthog?.capture("bought", { plan: "pro" }, { groups: { company: "acme" } })
          return { ok: true }
        }),
      ["/buy?u=ada", "/buy"],
    )
    expect(sent.map((e) => e.event)).toEqual(["bought", "bought"])
    expect(sent[0]).toMatchObject({
      distinct_id: "ada",
      properties: { plan: "pro", $groups: { company: "acme" } },
    })
    expect(sent[1]!.distinct_id).not.toBe("ada")
    expect(sent[1]!.options?.process_person_profile).toBe(false)
  })

  test("reports unexpected errors with the pattern, and delivers them on shutdown", async () => {
    const sent = await run(
      { distinctId: () => "ada" },
      (app) =>
        app
          .get("/users/:id", () => {
            throw new Error("boom")
          })
          .get("/missing", () => {
            throw new HyperError({ status: 404, message: "no" })
          }),
      ["/users/42?token=secret", "/missing", "/nowhere"],
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      event: "$exception",
      distinct_id: "ada",
      properties: { route: "/users/:id", method: "GET" },
    })
    // The stack trace quotes this file, which has the URL in it.
    const { $exception_list: _, ...properties } = sent[0]!.properties
    expect(JSON.stringify(properties)).not.toContain("secret")
  })

  test("a broken distinctId callback fails neither the request nor the report", async () => {
    const sent = await run(
      {
        distinctId: () => {
          throw new Error("callback failed")
        },
      },
      (app) =>
        app.get("/x", ({ ctx }) => {
          ctx.posthog?.capture("seen")
          throw new Error("boom")
        }),
      ["/x"],
    )
    expect(sent.map((e) => e.event)).toEqual(["seen", "$exception"])
  })

  test("captureErrors: false leaves errors out", async () => {
    const sent = await run(
      { captureErrors: false },
      (app) =>
        app.get("/x", () => {
          throw new Error("boom")
        }),
      ["/x"],
    )
    expect(sent).toHaveLength(0)
  })
})
