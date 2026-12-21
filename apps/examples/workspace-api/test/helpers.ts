import { memoryDrain } from "@hyper/log"
import { call } from "@hyper/testing"
import { type CreateWorkspaceAppOptions, createWorkspaceApp } from "../src/app.ts"

export function createTestApp(overrides: CreateWorkspaceAppOptions = {}) {
  const drain = memoryDrain()
  const app = createWorkspaceApp({
    ...overrides,
    logDrain: overrides.logDrain ?? drain,
    config: {
      nodeEnv: "test",
      ...overrides.config,
    },
  })
  return { app, drain }
}

export async function loginAs(
  app: ReturnType<typeof createWorkspaceApp>,
  email: string,
  password = "password123!",
): Promise<{ readonly token: string; readonly userId: string }> {
  const res = await call(app, "POST", "/api/v1/auth/login", {
    json: { email, password },
  })
  if (res.status !== 200) {
    throw new Error(`Expected 200 login for ${email}, got ${res.status}: ${await res.text()}`)
  }
  const body = (await res.json()) as { accessToken: string; user: { id: string } }
  return { token: `Bearer ${body.accessToken}`, userId: body.user.id }
}
