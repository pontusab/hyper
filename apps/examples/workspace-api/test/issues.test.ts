import { describe, expect, test } from "bun:test"
import { assertResponse, call } from "@hyper/testing"
import { createTestApp, loginAs } from "./helpers.ts"

describe("issue, comment & activity routes", () => {
  test("creates, filters, paginates, updates, comments on, and deletes issues", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")
    const member = await loginAs(app, "grace@acme.dev")

    const projectsRes = await call(app, "GET", "/api/v1/projects", { auth: admin.token })
    const projectId = ((await projectsRes.json()) as { items: Array<{ id: string }> }).items[0]!.id

    // Create a new urgent issue as member
    const createRes = await call(app, "POST", `/api/v1/projects/${projectId}/issues`, {
      auth: member.token,
      json: {
        title: "Investigate p99 latency spike",
        description: "Capture Server-Timing spans on list endpoints.",
        priority: "urgent",
        labels: ["Performance", "API"],
        assigneeId: admin.userId,
      },
    })
    expect(createRes.status).toBe(201)
    const createdIssue = (await createRes.json()) as {
      id: string
      number: number
      labels: string[]
      status: string
    }
    expect(createdIssue.number).toBe(3)
    expect(createdIssue.status).toBe("open")
    expect(createdIssue.labels).toEqual(["performance", "api"])

    // Filter by priority=urgent
    const urgentRes = await call(app, "GET", `/api/v1/projects/${projectId}/issues`, {
      auth: member.token,
      query: { priority: "urgent" },
    })
    await assertResponse(urgentRes).hasStatus(200)
    const urgentPage = (await urgentRes.json()) as { items: Array<{ id: string }>; total: number }
    expect(urgentPage.total).toBe(1)
    expect(urgentPage.items[0]?.id).toBe(createdIssue.id)

    // Cursor pagination with limit=2 across 3 issues
    const page1Res = await call(app, "GET", `/api/v1/projects/${projectId}/issues`, {
      auth: member.token,
      query: { limit: "2" },
    })
    const page1 = (await page1Res.json()) as {
      items: Array<{ id: string }>
      nextCursor: string | null
      total: number
    }
    expect(page1.total).toBe(3)
    expect(page1.items.length).toBe(2)
    expect(page1.nextCursor).toBeString()

    const page2Res = await call(app, "GET", `/api/v1/projects/${projectId}/issues`, {
      auth: member.token,
      query: { limit: "2", cursor: page1.nextCursor! },
    })
    const page2 = (await page2Res.json()) as {
      items: Array<{ id: string }>
      nextCursor: string | null
    }
    expect(page2.items.length).toBe(1)
    expect(page2.nextCursor).toBeNull()

    // Update status and add a comment
    const patchRes = await call(
      app,
      "PATCH",
      `/api/v1/projects/${projectId}/issues/${createdIssue.id}`,
      {
        auth: member.token,
        json: { status: "in_progress" },
      },
    )
    expect(patchRes.status).toBe(200)
    expect(((await patchRes.json()) as { status: string }).status).toBe("in_progress")

    const commentRes = await call(
      app,
      "POST",
      `/api/v1/projects/${projectId}/issues/${createdIssue.id}/comments`,
      {
        auth: admin.token,
        json: { body: "Profiling with Bun.nanoseconds() right now." },
      },
    )
    expect(commentRes.status).toBe(201)

    const getRes = await call(
      app,
      "GET",
      `/api/v1/projects/${projectId}/issues/${createdIssue.id}`,
      { auth: member.token },
    )
    expect(getRes.status).toBe(200)
    const detail = (await getRes.json()) as {
      issue: { status: string }
      comments: Array<{ body: string }>
    }
    expect(detail.issue.status).toBe("in_progress")
    expect(detail.comments.length).toBe(1)
    expect(detail.comments[0]?.body).toContain("Bun.nanoseconds")

    // Member cannot delete issues (admin only)
    const memberDelete = await call(
      app,
      "DELETE",
      `/api/v1/projects/${projectId}/issues/${createdIssue.id}`,
      { auth: member.token },
    )
    expect(memberDelete.status).toBe(403)

    // Admin deletes the issue -> 204 No Content
    const adminDelete = await call(
      app,
      "DELETE",
      `/api/v1/projects/${projectId}/issues/${createdIssue.id}`,
      { auth: admin.token },
    )
    expect(adminDelete.status).toBe(204)
  })

  test("serves recent activity feed and streams live events via SSE", async () => {
    const { app } = createTestApp()
    const admin = await loginAs(app, "ada@acme.dev")

    const feedRes = await call(app, "GET", "/api/v1/activity", {
      auth: admin.token,
      query: { limit: "10" },
    })
    expect(feedRes.status).toBe(200)
    const feed = (await feedRes.json()) as { items: Array<{ type: string }> }
    expect(feed.items.length).toBeGreaterThan(0)

    const controller = new AbortController()
    const streamRes = await app.fetch(
      new Request("http://test/api/v1/activity/stream?limit=2", {
        headers: { authorization: admin.token },
        signal: controller.signal,
      }),
    )
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream")

    const reader = streamRes.body!.getReader()
    const firstChunk = await reader.read()
    const text = new TextDecoder().decode(firstChunk.value)
    expect(text).toContain("event:")
    expect(text).toContain("data:")
    controller.abort()
    await reader.cancel()
  })
})
