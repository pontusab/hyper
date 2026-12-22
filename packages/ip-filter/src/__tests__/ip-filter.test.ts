import { describe, expect, test } from "bun:test"
import { Hyper, ok, setClientIp } from "@hyper/core"
import { compileIpMatcher, ipFilter, ipFilterPlugin } from "../index.ts"

describe("@hyper/ip-filter", () => {
  test("compiles IPv4, IPv6, and IPv4-mapped IPv6 CIDRs accurately", () => {
    const m = compileIpMatcher(["10.0.0.0/8", "192.168.1.42", "::1", "2001:db8::/32"])
    expect(m.match("10.255.0.1")).toBe(true)
    expect(m.match("::ffff:10.1.2.3")).toBe(true)
    expect(m.match("192.168.1.42")).toBe(true)
    expect(m.match("192.168.1.43")).toBe(false)
    expect(m.match("::1")).toBe(true)
    expect(m.match("2001:db8:abcd::1")).toBe(true)
    expect(m.match("2001:db9::1")).toBe(false)
  })

  test("plugin enforces deny-before-allow and trustedProxies safely", async () => {
    const app = new Hyper()
      .use(
        ipFilterPlugin({
          allow: ["10.0.0.0/8"],
          deny: ["10.0.0.99"],
          trustedProxies: 1,
        }),
      )
      .get("/secret", () => ok({ ok: true }))

    // Allowed via trusted right-most XFF hop
    const okRes = await app.fetch(
      new Request("http://local/secret", {
        headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.5" },
      }),
    )
    expect(okRes.status).toBe(200)

    // Denied overrides allow
    const deniedRes = await app.fetch(
      new Request("http://local/secret", {
        headers: { "x-forwarded-for": "10.0.0.99" },
      }),
    )
    expect(deniedRes.status).toBe(403)

    // Spoofed left-most entry is ignored when right-most hop is untrusted
    const spoofed = await app.fetch(
      new Request("http://local/secret", {
        headers: { "x-forwarded-for": "10.0.0.5, 203.0.113.10" },
      }),
    )
    expect(spoofed.status).toBe(403)
  })

  test("middleware ignores X-Forwarded-For when trustedProxies is 0 (default)", async () => {
    const app = new Hyper()
      .use(ipFilter({ allow: ["127.0.0.1"] }))
      .get("/local", () => ok({ ok: true }))

    const spoof = await app.fetch(
      new Request("http://local/local", {
        headers: { "x-forwarded-for": "127.0.0.1" },
      }),
    )
    expect(spoof.status).toBe(403)

    const realIp = new Request("http://local/local", { headers: { "x-real-ip": "127.0.0.1" } })
    expect((await app.fetch(realIp)).status).toBe(403)

    const valid = new Request("http://local/local")
    setClientIp(valid, "127.0.0.1")
    expect((await app.fetch(valid)).status).toBe(200)
  })

  test("throws at boot on invalid CIDR syntax", () => {
    expect(() => compileIpMatcher(["999.0.0.1"])).toThrow(/invalid IP/)
    expect(() => compileIpMatcher(["10.0.0.0/33"])).toThrow(/invalid IPv4 CIDR/)
  })
})
