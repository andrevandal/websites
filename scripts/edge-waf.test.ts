import { describe, expect, test } from "bun:test"
import { SITES, buildRules } from "./edge-waf-rules"
import type { LiveRule } from "./edge-waf-rules"
import { run } from "./edge-waf"

type Zone = {
  rules: LiveRule[] | undefined
  fightMode: boolean
  ignoreWrites?: boolean
}

// In-memory Cloudflare: only the transport is replaced, run() does the real work.
const fakeCloudflare = (zone: Zone) => {
  const calls: string[] = []
  const lines: string[] = []
  const api = async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET"

    calls.push(`${method} ${path}`)
    if (path.startsWith("/zones?name=")) {
      const name = decodeURIComponent(path.split("=")[1]!)

      return { result: name === "brunabraz.com.br" ? [{ id: "z1", name }] : [] }
    }
    if (path.endsWith("/entrypoint")) {
      if (method === "PUT" && !zone.ignoreWrites) {
        zone.rules = (
          JSON.parse(init!.body as string) as { rules: LiveRule[] }
        ).rules.map(r => Object.assign(r, { version: "2" }))
      }
      if (zone.rules === undefined)
        throw Object.assign(new Error("no entrypoint"), { status: 404 })

      return { result: { rules: zone.rules } }
    }
    if (method === "PUT" && !zone.ignoreWrites) {
      zone.fightMode = (
        JSON.parse(init!.body as string) as { fight_mode: boolean }
      ).fight_mode
    }

    return { result: { fight_mode: zone.fightMode, enable_js: false } }
  }

  return {
    calls,
    lines,
    deps: { api: api as never, log: (line: string) => void lines.push(line) },
    writes: () => calls.filter(c => c.startsWith("PUT")),
  }
}

const liveRules = (): LiveRule[] =>
  buildRules(SITES["brunabraz"]!).map((r, i) =>
    Object.assign(r, { id: `id${i}`, version: "1" })
  )

const sites = ["brunabraz"]

describe("edge-waf run", () => {
  test("zone already in the desired state: no drift, no writes, even with --apply", async () => {
    const cf = fakeCloudflare({ rules: liveRules(), fightMode: true })

    expect(await run({ sites, check: true }, cf.deps)).toBe(0)
    expect(await run({ sites, apply: true }, cf.deps)).toBe(0)
    expect(cf.writes()).toEqual([])
    expect(cf.lines.join("\n")).toContain("= unchanged waf-dotfile-probes")
  })

  test("dry-run is the default: reports drift, writes nothing", async () => {
    const zone: Zone = { rules: [], fightMode: false }
    const cf = fakeCloudflare(zone)

    expect(await run({ sites }, cf.deps)).toBe(0)
    expect(cf.writes()).toEqual([])
    expect(zone.fightMode).toBe(false)
    expect(cf.lines.join("\n")).toContain("fight_mode false -> true")
  })

  test("--check exits 1 on drift and never writes, even with --apply", async () => {
    const cf = fakeCloudflare({ rules: liveRules().slice(1), fightMode: true })

    expect(await run({ sites, check: true, apply: true }, cf.deps)).toBe(1)
    expect(cf.writes()).toEqual([])
  })

  test("missing entrypoint (404) is an empty rule set; --apply creates everything", async () => {
    const zone: Zone = { rules: undefined, fightMode: false }
    const cf = fakeCloudflare(zone)

    expect(await run({ sites, apply: true }, cf.deps)).toBe(0)
    expect(zone.rules?.map(r => r.ref)).toEqual(
      buildRules(SITES["brunabraz"]!).map(r => r.ref)
    )
    expect(zone.fightMode).toBe(true)
  })

  test("--apply PUTs managed plus preserved unmanaged rules, without read-only fields", async () => {
    const human: LiveRule = {
      id: "h1",
      ref: "human",
      action: "skip",
      expression: "true",
      enabled: true,
      version: "9",
      last_updated: "2026-01-01",
    }
    const stale = liveRules()

    stale[2]!.expression = "false"
    const zone: Zone = { rules: [human, ...stale], fightMode: true }
    const cf = fakeCloudflare(zone)

    expect(await run({ sites, apply: true }, cf.deps)).toBe(0)
    expect(cf.writes()).toEqual([
      "PUT /zones/z1/rulesets/phases/http_request_firewall_custom/entrypoint",
    ])
    expect(zone.rules?.map(r => r.ref)).toEqual([
      "human",
      "waf-dotfile-probes",
      "waf-secret-extensions",
      "waf-infra-probes",
    ])
    expect(zone.rules?.[0]).toMatchObject({
      id: "h1",
      action: "skip",
      expression: "true",
    })
    expect(zone.rules?.[3]?.expression).toBe(
      buildRules(SITES["brunabraz"]!)[2]!.expression
    )
  })

  test("--apply fails when the re-read state still differs", async () => {
    const cf = fakeCloudflare({
      rules: [],
      fightMode: false,
      ignoreWrites: true,
    })

    await expect(run({ sites, apply: true }, cf.deps)).rejects.toThrow(
      "still differs"
    )
  })

  test("cap overflow errors before any write", async () => {
    const extra: LiveRule[] = Array.from({ length: 3 }, (_, i) => ({
      id: `u${i}`,
      ref: `h${i}`,
    }))
    const cf = fakeCloudflare({ rules: extra, fightMode: false })

    await expect(run({ sites, apply: true }, cf.deps)).rejects.toThrow("cap")
    expect(cf.writes()).toEqual([])
  })

  test("unknown zone is an error", async () => {
    const cf = fakeCloudflare({ rules: [], fightMode: true })

    await expect(
      run({ sites: ["pedrohenridesign"], check: true }, cf.deps)
    ).rejects.toThrow("pedrohenridesign.com.br not found")
  })

  test("--validate is offline", async () => {
    const cf = fakeCloudflare({ rules: [], fightMode: false })

    expect(
      await run({ sites: Object.keys(SITES), validate: true }, cf.deps)
    ).toBe(0)
    expect(cf.calls).toEqual([])
    expect(cf.lines).toHaveLength(Object.keys(SITES).length)
  })
})
