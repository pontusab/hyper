/**
 * A Redis for tests: `TEST_REDIS_URL` if set, otherwise a throwaway `redis-server`.
 * `null` when neither is there, so those tests are skipped on machines without Redis.
 */

import { RedisClient } from "bun"

export interface TestRedis {
  /** A new connection, as a second server would have. */
  connect(): RedisClient
  /** Unique per run, so a shared Redis is safe to use. */
  readonly prefix: string
  stop(): Promise<void>
}

export const hasRedis: boolean =
  process.env.TEST_REDIS_URL !== undefined || Bun.which("redis-server") !== null

export async function startRedis(): Promise<TestRedis> {
  const clients: RedisClient[] = []
  let url = process.env.TEST_REDIS_URL
  let server: Bun.Subprocess | null = null
  if (url === undefined) {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    const port = probe.port
    probe.stop(true)
    server = Bun.spawn(
      [
        "redis-server",
        "--port",
        `${port}`,
        "--bind",
        "127.0.0.1",
        "--save",
        "",
        "--appendonly",
        "no",
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    url = `redis://127.0.0.1:${port}`
  }
  for (let attempt = 0; ; attempt++) {
    const client = new RedisClient(url, { autoReconnect: false, connectionTimeout: 1000 })
    try {
      await client.send("PING", [])
      client.close()
      break
    } catch (error) {
      client.close()
      if (attempt === 100) throw error
      await Bun.sleep(50)
    }
  }
  return {
    prefix: `test:${crypto.randomUUID()}:`,
    connect() {
      const client = new RedisClient(url)
      clients.push(client)
      return client
    },
    async stop() {
      for (const client of clients) client.close()
      server?.kill()
      await server?.exited
    },
  }
}
