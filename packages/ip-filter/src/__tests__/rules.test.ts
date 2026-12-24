import { describe, expect, test } from "bun:test"
import { Hyper, middlewareTag, ok, setClientIp } from "@hyper/core"
import { type IpFilterConfig, compileIpMatcher, ipFilter, ipFilterPlugin } from "../index.ts"

describe("rules", () => {
  test.each([
    "10.0.0.0/",
    "10.0.0.0/ ",
    "10.0.0.0/8 x",
    "10.0.0.0/1e1",
    "10.0.0.0/0x8",
    "10.0.0.0/-1",
    "10.0.0.0/33",
    "::1/129",
    "::1/",
    "::ffff:10.0.0.0/8",
    "10.0.0",
    "10.0.0.256",
    "",
    "/8",
    "1::2::3",
    "example.com",
  ])("refuses %p instead of guessing", (rule) => {
    expect(() => compileIpMatcher([rule])).toThrow(/ip-filter/)
  })

  test.each([
    ["10.0.0.0/8", "10.255.255.255", true],
    ["10.0.0.0/8", "11.0.0.0", false],
    ["10.1.2.3/8", "10.9.9.9", true],
    ["192.168.1.7", "192.168.1.7", true],
    ["192.168.1.7", "192.168.1.8", false],
    ["0.0.0.0/0", "8.8.8.8", true],
    ["0.0.0.0/0", "2001:db8::1", false],
    ["128.0.0.0/1", "255.255.255.255", true],
    ["128.0.0.0/1", "127.255.255.255", false],
    ["2001:db8::/32", "2001:db8:ffff::1", true],
    ["2001:db8::/32", "2001:db9::1", false],
    ["::1", "0:0:0:0:0:0:0:1", true],
    ["10.0.0.0/8", "::ffff:10.1.1.1", true],
    ["::ffff:10.0.0.0/104", "10.200.0.1", true],
    ["::ffff:10.0.0.0/104", "11.0.0.1", false],
    ["*", "anything", true],
    ["10.0.0.0/8", "not an ip", false],
  ])("%p with %p: %p", (rule, ip, expected) => {
    expect(compileIpMatcher([rule]).match(ip)).toBe(expected)
  })
})

describe("filtering", () => {
  const status = async (config: IpFilterConfig, ip: string | null, plugin = false) => {
    const app = new Hyper()
      .use((plugin ? ipFilterPlugin(config) : ipFilter(config)) as never)
      .get("/", () => ok({})) as unknown as Hyper
    const req = new Request("http://local/")
    if (ip !== null) setClientIp(req, ip)
    return (await app.fetch(req)).status
  }

  test("deny wins over allow, for the middleware and the plugin", async () => {
    const config = { allow: ["10.0.0.0/8"], deny: ["10.0.0.66"] }
    for (const plugin of [false, true]) {
      expect(await status(config, "10.0.0.1", plugin)).toBe(200)
      expect(await status(config, "10.0.0.66", plugin)).toBe(403)
      expect(await status(config, "11.0.0.1", plugin)).toBe(403)
    }
  })

  test("an unknown address is refused by an allowlist, and an empty one allows nobody", async () => {
    expect(await status({ allow: ["10.0.0.0/8"] }, null)).toBe(403)
    expect(await status({ allow: [] }, "10.0.0.1")).toBe(403)
  })

  test("deny list fails closed on unknown IP unless allowUnknownIp is true, and tags middleware", async () => {
    expect(await status({ deny: ["10.0.0.66"] }, null)).toBe(403)
    expect(await status({ deny: ["10.0.0.66"] }, null, true)).toBe(403)
    expect(await status({ deny: ["10.0.0.66"], allowUnknownIp: true }, null)).toBe(200)
    expect(await status({ deny: ["10.0.0.66"], allowUnknownIp: true }, "10.0.0.66")).toBe(403)
    // allow list still rejects unknown IPs even with allowUnknownIp: true.
    expect(await status({ allow: ["10.0.0.0/8"], allowUnknownIp: true }, null)).toBe(403)
    expect(middlewareTag(ipFilter({ deny: ["10.0.0.1"] }))).toBe("@hyper/ip-filter")
  })
})
