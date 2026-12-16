import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { ensureStagingAccess } from "./access"

const TOKEN = "test-token-never-log"
const originalFetch = globalThis.fetch
const originalEnv = {
  account: process.env["CLOUDFLARE_ACCOUNT_ID"],
  token: process.env["CLOUDFLARE_API_TOKEN"],
}

beforeEach(() => {
  process.env["CLOUDFLARE_ACCOUNT_ID"] = "acct"
  process.env["CLOUDFLARE_API_TOKEN"] = TOKEN
})

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of [
    ["CLOUDFLARE_ACCOUNT_ID", originalEnv.account],
    ["CLOUDFLARE_API_TOKEN", originalEnv.token],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const app = {
  id: "app-1",
  aud: "read-only",
  name: "Protect staging websites",
  type: "self_hosted",
  session_duration: "24h",
  app_launcher_visible: false,
  allowed_idps: ["idp-1"],
  auto_redirect_to_identity: true,
  enable_binding_cookie: false,
  http_only_cookie_attribute: true,
  options_preflight_bypass: false,
  destinations: [
    { type: "public", uri: "beta.other.com.br" },
    { type: "preview_worker", worker_id: "tag-other" },
  ],
  policies: [
    { id: "pol-1", name: "Service Auth", precedence: 1 },
    { id: "pol-2", name: "Preview reviewers", precedence: 2 },
  ],
}

const withApi = async (
  options: {
    apps?: unknown[]
    pages?: unknown[][]
    denyAccess?: boolean
  },
  run: (
    calls: { method: string; path: string; body?: unknown }[]
  ) => Promise<void>
) => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url
    )
    const path = url.pathname.replace("/client/v4", "")
    const method = init?.method ?? "GET"
    calls.push({
      method,
      path,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })

    expect(new Headers(init?.headers).get("Authorization")).toBe(
      `Bearer ${TOKEN}`
    )

    if (path.includes("/access/apps") && options.denyAccess) {
      return Response.json(
        {
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        },
        { status: 403 }
      )
    }
    const ok = (result: unknown, result_info?: unknown) =>
      Response.json({ success: true, errors: [], result, result_info })
    if (path === "/accounts/acct/access/apps" && method === "GET") {
      if (options.pages) {
        const page = Number(url.searchParams.get("page"))

        return ok(options.pages[page - 1], {
          page,
          total_pages: options.pages.length,
        })
      }

      return ok(options.apps ?? [app], { page: 1, total_pages: 1 })
    }

    if (path === "/accounts/acct/workers/scripts") {
      return ok([
        { id: "other-staging", tag: "tag-other" },
        { id: "vandallabs-staging", tag: "tag-vandal" },
      ])
    }
    if (path === "/accounts/acct/access/apps/app-1" && method === "PUT")
      return ok(null)
    throw new Error(`Unexpected request: ${method} ${path}`)
  }) as typeof fetch
  await run(calls)
}

const stagingWorker = "vandallabs-staging"
const hostname = "beta.vandallabs.com.br"

describe("ensureStagingAccess", () => {
  test("changes nothing when both destinations exist", async () => {
    const complete = {
      ...app,
      destinations: [
        ...app.destinations,
        { type: "public", uri: hostname },
        { type: "preview_worker", worker_id: "tag-vandal" },
      ],
    }
    await withApi({ apps: [complete] }, async calls => {
      expect(await ensureStagingAccess({ stagingWorker, hostname })).toEqual({
        added: [],
      })
      expect(calls.some(call => call.method === "PUT")).toBe(false)
    })
  })

  const other = {
    id: "app-2",
    name: "brunabraz-staging - Cloudflare Workers",
    destinations: [
      { type: "preview_worker", worker_id: "tag-vandal" },
      { type: "public", uri: hostname },
    ],
  }

  test("accepts destinations held by another Access app without a PUT", async () => {
    await withApi({ apps: [app, other] }, async calls => {
      expect(await ensureStagingAccess({ stagingWorker, hostname })).toEqual({
        added: [],
      })
      expect(calls.some(call => call.method === "PUT")).toBe(false)
    })
  })

  test("adds only destinations no app holds", async () => {
    const partial = { ...other, destinations: [other.destinations[0]] }
    await withApi({ apps: [app, partial] }, async calls => {
      expect(await ensureStagingAccess({ stagingWorker, hostname })).toEqual({
        added: [{ type: "public", uri: hostname }],
      })
      expect(calls.filter(call => call.method === "PUT")).toHaveLength(1)
    })
  })

  test("finds a holder on a later page", async () => {
    await withApi({ pages: [[app], [other]] }, async calls => {
      expect(await ensureStagingAccess({ stagingWorker, hostname })).toEqual({
        added: [],
      })
      expect(calls.some(call => call.method === "PUT")).toBe(false)
    })
  })

  test("adds only the missing destination and keeps the rest", async () => {
    const hostOnly = {
      ...app,
      destinations: [
        ...app.destinations,
        { type: "preview_worker", worker_id: "tag-vandal" },
      ],
    }
    await withApi({ apps: [hostOnly] }, async calls => {
      const { added } = await ensureStagingAccess({ stagingWorker, hostname })

      expect(added).toEqual([{ type: "public", uri: hostname }])
      expect(calls.find(call => call.method === "PUT")?.body).toMatchObject({
        destinations: [
          ...hostOnly.destinations,
          { type: "public", uri: hostname },
        ],
      })
    })
  })

  test("PUT body keeps the app settings and policy ids, without read-only fields", async () => {
    await withApi({}, async calls => {
      await ensureStagingAccess({ stagingWorker, hostname })

      expect(calls.find(call => call.method === "PUT")?.body).toEqual({
        type: "self_hosted",
        name: "Protect staging websites",
        session_duration: "24h",
        app_launcher_visible: false,
        allowed_idps: ["idp-1"],
        auto_redirect_to_identity: true,
        enable_binding_cookie: false,
        http_only_cookie_attribute: true,
        options_preflight_bypass: false,
        destinations: [
          ...app.destinations,
          { type: "preview_worker", worker_id: "tag-vandal" },
          { type: "public", uri: hostname },
        ],
        policies: [{ id: "pol-1" }, { id: "pol-2" }],
      })
    })
  })

  test("skips the public destination for a site without a hostname", async () => {
    await withApi({}, async calls => {
      const { added } = await ensureStagingAccess({ stagingWorker })

      expect(added).toEqual([
        { type: "preview_worker", worker_id: "tag-vandal" },
      ])
      expect(calls.some(call => call.method === "PUT")).toBe(true)
    })
  })

  test("fails when the application is missing or ambiguous", async () => {
    await withApi({ apps: [{ ...app, name: "Other" }] }, async () => {
      await expect(
        ensureStagingAccess({ stagingWorker, hostname })
      ).rejects.toThrow(
        'Access application "Protect staging websites" not found'
      )
    })
    await withApi({ apps: [app, { ...app, id: "app-2" }] }, async () => {
      await expect(
        ensureStagingAccess({ stagingWorker, hostname })
      ).rejects.toThrow("2 Access applications are named")
    })
  })

  test("names the missing permission on a 403 without leaking the token", async () => {
    await withApi({ denyAccess: true }, async () => {
      const failure = (await ensureStagingAccess({
        stagingWorker,
        hostname,
      }).catch((thrown: unknown) => thrown)) as Error

      expect(failure.message).toContain("Access: Apps and Policies Edit")
      expect(failure.message).not.toContain(TOKEN)
    })
  })

  test("rejects a malformed hostname before calling Cloudflare", async () => {
    await withApi({}, async calls => {
      await expect(
        ensureStagingAccess({
          stagingWorker,
          hostname: "https://beta.x.com.br",
        })
      ).rejects.toThrow("is not a hostname")

      expect(calls).toEqual([])
    })
  })
})
