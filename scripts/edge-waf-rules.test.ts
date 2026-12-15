import { describe, expect, test } from "bun:test"
import {
  MAX_EXPRESSION_LENGTH,
  MAX_RULES,
  SITES,
  buildRules,
  planBot,
  planRules,
  ruleSpecs,
  validateRules,
  wouldMatch,
} from "./edge-waf-rules"
import type { LiveRule } from "./edge-waf-rules"

const site = SITES["brunabraz"]!
const rules = buildRules(site)
const specs = ruleSpecs(site)
const byRef = (ref: string) => rules.find(r => r.ref === ref)!

// The three rules applied by hand on the live brunabraz.com.br zone, verbatim.
const LIVE_EXPRESSIONS = {
  "waf-dotfile-probes":
    '(http.request.uri.path contains "/." and not starts_with(http.request.uri.path, "/.well-known/"))',
  "waf-secret-extensions":
    '(http.request.uri.path.extension in {"php" "asp" "aspx" "jsp" "cgi" "sql" "bak" "old" "tfvars" "pem" "key" "json" "yml" "yaml" "ini" "conf" "cfg" "log" "zip" "tar" "gz" "tgz"} and not starts_with(http.request.uri.path, "/_emdash/") and not starts_with(http.request.uri.path, "/_astro/"))',
  "waf-infra-probes":
    '(starts_with(http.request.uri.path, "//") or starts_with(http.request.uri.path, "/actuator") or starts_with(http.request.uri.path, "/server-status") or starts_with(http.request.uri.path, "/server-info") or starts_with(http.request.uri.path, "/server/info") or starts_with(http.request.uri.path, "/telescope") or starts_with(http.request.uri.path, "/_profiler") or starts_with(http.request.uri.path, "/_debugbar") or starts_with(http.request.uri.path, "/debug") or starts_with(http.request.uri.path, "/frontend/web/debug") or starts_with(http.request.uri.path, "/horizon") or starts_with(http.request.uri.path, "/graphql") or starts_with(http.request.uri.path, "/api/gql") or starts_with(http.request.uri.path, "/api/graphql") or starts_with(http.request.uri.path, "/wp-") or starts_with(http.request.uri.path, "/wordpress") or starts_with(http.request.uri.path, "/xmlrpc") or starts_with(http.request.uri.path, "/phpmyadmin") or starts_with(http.request.uri.path, "/cgi-bin") or starts_with(http.request.uri.path, "/@vite") or starts_with(http.request.uri.path, "/v2/keys") or starts_with(http.request.uri.path, "/configprops") or starts_with(http.request.uri.path, "/service-discovery") or http.request.uri.path in {"/env" "/status" "/metrics" "/backup" "/configs" "/_config" "/Dockerfile" "/Pipfile" "/Rakefile" "/Rexfile" "/DEADJOE" "/id_rsa"})',
}

const matching = (path: string) =>
  specs.filter(spec => wouldMatch(spec, path)).map(spec => spec.ref)

describe("generated rules", () => {
  test("reproduce the rules live on brunabraz.com.br exactly", () => {
    expect(rules.map(r => [r.ref, r.action, r.enabled])).toEqual([
      ["waf-dotfile-probes", "block", true],
      ["waf-secret-extensions", "block", true],
      ["waf-infra-probes", "managed_challenge", true],
    ])

    for (const [ref, expression] of Object.entries(LIVE_EXPRESSIONS))
      expect(byRef(ref).expression).toBe(expression)

    expect(byRef("waf-infra-probes").expression).toHaveLength(1347)
  })

  test("every configured site passes the Free-plan limits", () => {
    for (const { zone } of Object.values(SITES)) expect(zone).toContain(".")
    for (const s of Object.values(SITES)) {
      const generated = buildRules(s)

      validateRules(generated)

      expect(generated.length).toBeLessThanOrEqual(MAX_RULES)

      for (const { expression } of generated) {
        expect(expression.length).toBeLessThanOrEqual(MAX_EXPRESSION_LENGTH)
        expect(expression).not.toMatch(/\bmatches\b|~/)
      }
    }
  })

  test("validateRules rejects regex, oversized, unmanaged-ref and too many rules", () => {
    const ok = rules[0]!

    expect(() =>
      validateRules([
        { ...ok, expression: 'http.request.uri.path matches "^/x"' },
      ])
    ).toThrow("regex")
    expect(() =>
      validateRules([
        { ...ok, expression: "x".repeat(MAX_EXPRESSION_LENGTH + 1) },
      ])
    ).toThrow("max")
    expect(() => validateRules([{ ...ok, ref: "custom-rule" }])).toThrow("waf-")
    expect(() =>
      validateRules(Array.from({ length: MAX_RULES + 1 }, () => ok))
    ).toThrow("cap")
  })
})

describe("matcher built from the same data", () => {
  test.each([
    "/",
    "/blog",
    "/blog/some-post",
    "/blog/categoria/x",
    "/parciais/posts",
    "/sitemap.xml",
    "/sitemap-posts.xml",
    "/robots.txt",
    "/.well-known/security.txt",
    "/favicon.ico",
    "/_emdash/admin/login",
    "/_emdash/api/content/posts/01ABC",
    "/_astro/app.abc123.js",
    "/_image",
    "/sobre",
  ])("legit path %s matches no rule", path => {
    expect(matching(path)).toEqual([])
  })

  test.each([
    ["/.env", "waf-dotfile-probes"],
    ["/api/.env", "waf-dotfile-probes"],
    ["/.git/config", "waf-dotfile-probes"],
    ["/.DS_Store", "waf-dotfile-probes"],
    ["/credentials.json", "waf-secret-extensions"],
    ["/config.json", "waf-secret-extensions"],
    ["/info.php", "waf-secret-extensions"],
    ["/db.sql", "waf-secret-extensions"],
    ["/BACKUP.ZIP", "waf-secret-extensions"],
    ["/actuator/env", "waf-infra-probes"],
    ["/server-status", "waf-infra-probes"],
    ["/graphql", "waf-infra-probes"],
    ["/wp-login.php", "waf-infra-probes"],
    ["//env", "waf-infra-probes"],
    ["/id_rsa", "waf-infra-probes"],
    ["/telescope/requests", "waf-infra-probes"],
    ["/@vite/env", "waf-infra-probes"],
  ])("probe path %s matches %s", (path, ref) => {
    expect(matching(path)).toContain(ref)
  })

  test("allow prefixes only exempt the extension rule", () => {
    expect(matching("/_emdash/export.json")).toEqual([])
    expect(matching("/_astro/chunk.json")).toEqual([])
    expect(matching("/_emdash/.env")).toEqual(["waf-dotfile-probes"])
  })

  test("extension is the last segment's, lowercased; a lone dotfile has none", () => {
    expect(matching("/archive.tar.gz")).toEqual(["waf-secret-extensions"])
    expect(matching("/blog.php/post")).toEqual([])
    expect(matching("/notes.txt")).toEqual([])
  })
})

describe("planRules", () => {
  const live = (): LiveRule[] =>
    rules.map((r, i) => ({ ...r, id: `id${i}`, version: "1" }))

  test("desired equals live: no changes", () => {
    const plan = planRules(rules, live())

    expect(plan.drift).toBe(false)
    expect(plan.changes.map(c => c.op)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ])
  })

  test("changed expression is an update, keeping the rule id and position", () => {
    const stale = live()

    stale[1]!.expression = "false"
    const plan = planRules(rules, stale)

    expect(plan.changes[1]).toEqual({
      ref: "waf-secret-extensions",
      op: "update",
      fields: ["expression"],
    })
    expect(plan.merged[1]).toMatchObject({
      id: "id1",
      expression: rules[1]!.expression,
    })
  })

  test("disabled live rule is re-enabled", () => {
    const stale = live()

    stale[0]!.enabled = false

    expect(planRules(rules, stale).changes[0]).toMatchObject({
      op: "update",
      fields: ["enabled"],
    })
  })

  test("missing rule is created", () => {
    const plan = planRules(rules, live().slice(0, 2))

    expect(plan.changes.at(-1)).toEqual({
      ref: "waf-infra-probes",
      op: "create",
    })
    expect(plan.merged).toHaveLength(3)
  })

  test("managed live rule absent from desired is deleted", () => {
    const orphan: LiveRule = { ...rules[0]!, ref: "waf-old", id: "x" }
    const plan = planRules(rules, [...live(), orphan])

    expect(plan.changes.at(-1)).toEqual({ ref: "waf-old", op: "delete" })
    expect(plan.merged.map(r => r.ref)).not.toContain("waf-old")
  })

  test("unmanaged rules survive untouched and keep their order", () => {
    const first: LiveRule = {
      id: "u1",
      ref: "human-1",
      action: "skip",
      expression: "a",
    }
    const last: LiveRule = { id: "u2", action: "block", expression: "b" }
    const plan = planRules(rules, [first, live()[0]!, last])

    expect(plan.merged[0]).toBe(first)
    expect(plan.merged.map(r => r.ref ?? r.id)).toEqual([
      "human-1",
      "waf-dotfile-probes",
      "u2",
      "waf-secret-extensions",
      "waf-infra-probes",
    ])
    expect(plan.merged).toContain(last)
    expect(plan.changes.some(c => c.ref === "human-1")).toBe(false)
  })

  test("exceeding the 5-rule cap is an error", () => {
    const extra: LiveRule[] = Array.from({ length: 3 }, (_, i) => ({
      id: `u${i}`,
      ref: `human-${i}`,
    }))

    expect(() => planRules(rules, extra)).toThrow("cap")
  })
})

describe("planBot", () => {
  test("fight_mode off or unknown is drift; on is not", () => {
    expect(planBot(false)).toMatchObject({
      before: false,
      after: true,
      drift: true,
    })
    expect(planBot(undefined).drift).toBe(true)
    expect(planBot(true).drift).toBe(false)
  })
})
