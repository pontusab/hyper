"use client"

import { useState } from "react"
import { CodePanel } from "./code-panel"
import { CREATE_CMD } from "./create-command"

export function StarterExamples({ starter }: { readonly starter: string }) {
  const examples = {
    Routes: { filename: "src/app.ts", code: starter },
    Run: {
      filename: "terminal",
      code: `${CREATE_CMD}\ncd app\nbun run dev`,
      running: 'http://localhost:3000/hello/Ada → {"hello":"Ada"}',
    },
    Test: { filename: "terminal · app/", code: "bun test" },
    Client: {
      filename: "terminal · app/",
      code: "bunx hyper add client\nbunx hyper client ./client",
    },
    OpenAPI: { filename: "terminal · app/", code: "bunx hyper openapi openapi.json" },
    MCP: { filename: "terminal · app/", code: "bunx hyper add mcp\nbunx hyper mcp" },
    Build: { filename: "terminal · app/", code: "bunx hyper build", running: "dist/app" },
  }
  const [tab, setTab] = useState<keyof typeof examples>("Routes")

  return (
    <section id="examples" className="home-section">
      <div className="home-heading">
        <h2>Your first API.</h2>
        <div className="home-tabs" role="tablist" aria-label="Starter project">
          {(Object.keys(examples) as (keyof typeof examples)[]).map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={name === tab}
              onClick={() => setTab(name)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" aria-label={tab}>
        <CodePanel key={tab} {...examples[tab]} />
      </div>
    </section>
  )
}
