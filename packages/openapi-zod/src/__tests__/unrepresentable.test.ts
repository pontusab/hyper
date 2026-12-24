import { expect, test } from "bun:test"
import { Hyper, toClientManifest, toMCPManifest } from "@hyper/core"
import { generate } from "@hyper/openapi"
import { z } from "zod"
import { zodConverter } from "../index.ts"

const body = z.object({
  title: z.string(),
  due: z.coerce.date(),
  remind: z.date().optional(),
  big: z.bigint().optional(),
})
const app = new Hyper()
  .post("/todos", { body, meta: { name: "add", mcp: { description: "Add" } } }, () => "ok")
  .build()
const date = { type: "string", format: "date-time" }

test("a date doesn't remove the schema of the whole object", () => {
  for (const converters of [[], [zodConverter]]) {
    const { requestBody } = generate(app, { converters }).paths["/todos"]!.post!
    expect(requestBody!.required).toBe(true)
    expect(requestBody!.content["application/json"]!.schema).toMatchObject({
      properties: { title: { type: "string" }, due: date, remind: date, big: {} },
      required: ["title", "due"],
    })
  }
})

test("MCP tools and generated clients describe it too", () => {
  const properties = { title: { type: "string" }, due: date }
  const tool = toMCPManifest(app).tools[0]!
  expect(tool.inputSchema.properties.body).toMatchObject({ properties })
  expect(toClientManifest(app).routes[0]!.body).toMatchObject({ jsonSchema: { properties } })
})
