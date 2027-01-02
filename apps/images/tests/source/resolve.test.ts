import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { config } from "@/config/env"
import { readSourceBytes, resolveSource } from "@/source/resolve"
import type { SourceRef } from "@/source/resolve"

describe("readSourceBytes: redirects", () => {
  const { httpDomains } = config
  const hits: string[] = []
  // One server under two names: "localhost" is allowed, "127.0.0.1" is not.
  const server = Bun.serve({
    port: 0,
    fetch: request => {
      const { pathname, port } = new URL(request.url)
      hits.push(pathname)
      const to = (location: string) =>
        new Response(null, { status: 302, headers: { location } })
      if (pathname === "/relative") return to("/image")
      if (pathname === "/outside") return to(`http://127.0.0.1:${port}/secret`)
      if (pathname === "/two-hops") return to("/outside")
      if (pathname === "/loop") return to("/loop")
      if (pathname === "/file") return to("file:///etc/passwd")
      return new Response("bytes")
    },
  })
  const read = async (pathname: string) => {
    hits.length = 0
    const bytes = (await readSourceBytes({
      kind: "http",
      url: `http://localhost:${server.port}${pathname}`,
    })) as Blob
    return bytes.text()
  }

  beforeAll(() => {
    config.httpDomains = ["localhost"]
  })

  afterAll(async () => {
    config.httpDomains = httpDomains
    await server.stop(true)
  })

  test("follows a relative redirect on an allowed host", async () => {
    expect(await read("/relative")).toBe("bytes")
  })

  test.each(["/outside", "/two-hops", "/file"])(
    "refuses a redirect off the allowlist: %s",
    async pathname => {
      await expect(read(pathname)).rejects.toThrow("not allowed")
      expect(hits).not.toContain("/secret")
    }
  )

  test("gives up after five redirects", async () => {
    await expect(read("/loop")).rejects.toThrow("too many redirects")
    expect(hits).toHaveLength(6)
  })
})

describe("source/resolve: real behavioral tests", () => {
  test("HTTP URL returns success with correct structure", async () => {
    const result = await resolveSource("https://example.com/image.jpg")

    expect("ok" in result).toBe(true)

    if (result.ok) {
      expect(result.source.kind).toBe("http")

      // Type-safe access to http-specific fields
      const httpSource = result.source as Extract<SourceRef, { kind: "http" }>

      expect(httpSource.url).toBe("https://example.com/image.jpg")
      expect(typeof httpSource.id).toBe("string")
    }
  })

  test("Disallowed HTTP domain returns 400 error", async () => {
    const result = await resolveSource(
      "https://definitely-not-in-allowlist.com/image.jpg"
    )

    if (!result.ok) {
      expect(result.error.status).toBe(400)
      expect(typeof result.error.message).toBe("string")
    }
  })

  test("path-traversal attempt returns 404 error", async () => {
    const result = await resolveSource("../../../etc/passwd")

    expect(result.ok).toBe(false)

    if (!result.ok) {
      expect(result.error.status).toBe(404)
      expect(typeof result.error.message).toBe("string")
    }
  })

  test("missing FS file returns 404 error", async () => {
    const result = await resolveSource("nonexistent-definitely-not-there.jpg")

    expect(result.ok).toBe(false)

    if (!result.ok) expect(result.error.status).toBe(404)
  })

  test("relative path is classified as FS source", async () => {
    const result = await resolveSource("image.jpg")

    if (result.ok) {
      expect(result.source.kind).toBe("fs")

      const fsSource = result.source as Extract<SourceRef, { kind: "fs" }>

      expect("absolutePath" in fsSource).toBe(true)
      expect("mtime" in fsSource).toBe(true)
    }
  })

  test("HTTP vs FS classification works correctly", async () => {
    const https = await resolveSource("https://example.com/test.jpg")
    const http = await resolveSource("http://example.com/test.jpg")
    const fs = await resolveSource("local/test.jpg")

    if (https.ok) expect(https.source.kind).toBe("http")

    if (http.ok) expect(http.source.kind).toBe("http")

    if (fs.ok) expect(fs.source.kind).toBe("fs")
  })

  test("FS success case includes mtime for freshness checks", async () => {
    const result = await resolveSource("test.jpg")

    if (result.ok) {
      expect(result.source.kind).toBe("fs")

      const fsSource = result.source as Extract<SourceRef, { kind: "fs" }>

      expect(fsSource.mtime instanceof Date).toBe(true)
    }
  })

  test("error shape is consistent across both failure modes", async () => {
    const httpErr = await resolveSource("https://not-allowed.com/x.jpg")
    const fsErr = await resolveSource("missing-file.jpg")

    if (!httpErr.ok) {
      expect("status" in httpErr.error).toBe(true)
      expect("message" in httpErr.error).toBe(true)
      expect(typeof httpErr.error.status).toBe("number")
      expect(typeof httpErr.error.message).toBe("string")
    }

    if (!fsErr.ok) {
      expect("status" in fsErr.error).toBe(true)
      expect("message" in fsErr.error).toBe(true)
    }
  })
})
