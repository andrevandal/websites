// oxlint-disable import/no-nodejs-modules, eslint/no-await-in-loop
// Black-box contract of the images service, run against a container image.
//
//   IMAGES_IMAGE=images-v1 IMAGES_CONTRACT=v1 bun test contract
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test"
import path from "node:path"
import sharp from "sharp"
import {
  PRIVATE_CIDRS,
  cleanup,
  createNetwork,
  createVolume,
  docker,
  inspect,
  makeTempDir,
  openConnection,
  poll,
  rawRequest,
  removeContainer,
  runContainer,
  stalledDownload,
  startApp,
  startOrigin,
  writeFixtures,
} from "./harness"
import type { Container, Origin } from "./harness"

const IMAGE = process.env["IMAGES_IMAGE"] ?? "images-app:local"
const VERSION = process.env["IMAGES_CONTRACT"] === "v1" ? "v1" : "v2"

// Every place where the two versions are allowed to differ. v1 cannot encode
// AVIF on Linux, v2 can. v1 answered 200 to a malformed escape. v1 did not
// bound the requests waiting on an origin.
const expected = {
  v1: {
    waitingLimit: undefined,
    explicitAvif: "webp",
    acceptAvifAndWebp: "webp",
    acceptAnything: "webp",
    acceptOnlyAvif: "jpeg",
    malformedEscape: { status: 200, body: `{"error":"URI error"}` },
  },
  v2: {
    waitingLimit: 64,
    explicitAvif: "avif",
    acceptAvifAndWebp: "avif",
    acceptAnything: "webp",
    acceptOnlyAvif: "avif",
    malformedEscape: { status: 400, body: "Bad Request\n" },
  },
}[VERSION]

const NOT_FOUND_SOURCE = { status: 404, error: "not found" }
const NOT_FOUND_ROUTE = { status: 404, error: "Not Found" }
const FORBIDDEN = { status: 403, error: "Forbidden" }

// Pinned: a new release must not turn CI red by itself.
const SEAWEEDFS = "chrislusf/seaweedfs:4.59"

setDefaultTimeout(90_000)

let dir: string
let origin: Origin

beforeAll(async () => {
  await docker("image", "inspect", "--format", "{{.Id}}", IMAGE)
  dir = await makeTempDir()
  await writeFixtures(dir)
  origin = startOrigin(dir)
})

afterAll(async () => {
  origin?.stop()
  await cleanup()
})

const appOptions = (env: Record<string, string> = {}) => ({
  image: IMAGE,
  mounts: [`${dir}:/data/images:ro`],
  env: {
    HTTP_DOMAINS: "host.docker.internal",
    AVIF_ENABLED: "false",
    RATE_LIMIT_MAX: "1000000",
    ...env,
  },
})

const get = (app: Container, target: string, init: RequestInit = {}) =>
  fetch(`${app.base}${target}`, { redirect: "manual", ...init })

/** Repeats a request until the background transform answers it. */
const cached = (app: Container, target: string, init: RequestInit = {}) =>
  poll(
    `a cached transform of ${target}`,
    async () => {
      const res = await get(app, target, init)
      if (res.status === 200 && res.headers.get("cache-control") !== "no-store")
        return res
      await res.arrayBuffer()
      return undefined
    },
    { intervalMs: 50 }
  )

const transformed = async (
  app: Container,
  target: string,
  init: RequestInit = {}
) => {
  const res = await cached(app, target, init)
  const bytes = await res.arrayBuffer()
  return {
    type: res.headers.get("content-type"),
    headers: res.headers,
    bytes,
    image: await inspect(bytes),
  }
}

const forwardedFor = (ip: string) => ({ headers: { "x-forwarded-for": ip } })

const strike = async (
  app: Container,
  ip: string | undefined,
  times: number
) => {
  for (let i = 0; i < times; i += 1) {
    const res = await get(app, "/.env", ip ? forwardedFor(ip) : {})

    expect(res.status).toBe(404)
  }
}

const encoded = (source: string) => encodeURIComponent(source)

// ---------------------------------------------------------------------------

describe("default configuration", () => {
  let app: Container

  beforeAll(async () => {
    app = await startApp(
      "main",
      appOptions({
        HTTP_MAX_AGE: "55",
        FS_MAX_AGE: "77",
        BAN_STRIKE_THRESHOLD: "1000",
      })
    )
  })

  describe("fixed routes", () => {
    test("GET / serves the HTML home page", async () => {
      const res = await get(app, "/")

      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toStartWith("text/html")

      const body = await res.text()

      expect(body).toContain("<title>websites Images</title>")
      expect(body).toContain("<h1>Hello world!</h1>")
    })

    test("GET /healthy reports ok", async () => {
      const res = await get(app, "/healthy")

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: "ok" })
    })

    test("GET /healthy/deep skips the image check without a URL", async () => {
      const res = await get(app, "/healthy/deep")

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        status: "ok",
        checks: { proxy: "ok", image: "skipped" },
      })
    })

    test("GET /robots.txt disallows everything", async () => {
      const res = await get(app, "/robots.txt")

      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toStartWith("text/plain")
      expect(await res.text()).toBe("User-agent: *\nDisallow: /\n")
    })

    test("GET /favicon.ico serves the icon", async () => {
      const res = await get(app, "/favicon.ico")

      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toBe("image/x-icon")

      const file = Bun.file(path.join(import.meta.dir, "../public/favicon.ico"))

      expect(await res.bytes()).toEqual(await file.bytes())
    })

    test.each([
      ["/nothing", 400, "Missing modifiers or source segment"],
      ["/w_10", 400, "Missing modifiers or source segment"],
      ["//photo.jpg", 400, "Missing modifiers or source segment"],
      ["/_/", 400, "Missing source segment"],
      ["/unknown/path", 404, "not found"],
      ["/.well-known/appspecific/x.json", 404, "not found"],
      ["/_/photo.jpg/extra", 404, "not found"],
    ])("GET %s answers %i", async (target, status, error) => {
      const res = await rawRequest(app, { target })

      expect(res.status).toBe(status)
      expect(res.headers["content-type"]).toStartWith("application/json")
      expect(JSON.parse(res.body.toString())).toEqual({ status, error })
    })

    test.each(["POST", "PUT", "DELETE", "OPTIONS"])(
      "%s is not routed",
      async method => {
        for (const target of ["/", "/healthy", "/w_10/photo.jpg"]) {
          const res = await get(app, target, { method })

          expect(res.status).toBe(404)
          expect(await res.json()).toEqual(NOT_FOUND_ROUTE)
        }
      }
    )

    test("HEAD answers like GET without a body", async () => {
      const health = await rawRequest(app, {
        method: "HEAD",
        target: "/healthy",
      })

      expect(health.status).toBe(200)

      const target = "/w_90,f_png/photo.jpg"
      const hit = await cached(app, target)
      const head = await get(app, target, { method: "HEAD" })

      expect(head.status).toBe(200)
      expect(head.headers.get("content-type")).toBe("image/png")
      expect(head.headers.get("etag")).toBe(hit.headers.get("etag"))
      expect((await head.arrayBuffer()).byteLength).toBe(0)

      const source = `${origin.url}/head/photo.jpg`
      const miss = await get(app, `/w_90/${encoded(source)}`, {
        method: "HEAD",
      })

      expect(miss.status).toBe(307)
      expect(miss.headers.get("location")).toBe(source)
    })

    test("serves several requests on one connection", async () => {
      await cached(app, "/w_91,f_png/photo.jpg")
      const connection = await openConnection(app)
      try {
        const requests = [
          [{ target: "/healthy" }, 200],
          [{ target: "/w_91,f_png/photo.jpg" }, 200],
          [{ method: "POST", target: "/_/photo.jpg", body: "x=1" }, 404],
          [{ target: "/_/nothing.jpg" }, 404],
          [{ method: "HEAD", target: "/w_91,f_png/photo.jpg" }, 200],
          [{ target: "/w_92,f_png/photo.jpg" }, 200],
          [{ target: "/favicon.ico" }, 200],
          [{ target: "/_/https%3A%2F%2Fdenied.test%2Fa.jpg" }, 400],
          [{ target: "/healthy" }, 200],
        ] as const
        for (const [request, status] of requests) {
          const res = await connection.send(request)

          expect([request.target, res.status]).toEqual([request.target, status])
        }
      } finally {
        connection.close()
      }
    })
  })

  describe("filesystem source", () => {
    test("streams the raw file first, then the cached transform", async () => {
      const target = "/w_92/photo.jpg"
      const miss = await get(app, target)

      expect(miss.status).toBe(200)
      expect(miss.headers.get("cache-control")).toBe("no-store")
      expect(miss.headers.get("content-type")).toBe("image/jpeg")
      expect(miss.headers.get("etag")).toBeNull()

      const raw = await Bun.file(path.join(dir, "photo.jpg")).bytes()

      expect(await miss.bytes()).toEqual(raw)

      const hit = await transformed(app, target)

      expect(hit.type).toBe("image/webp")
      expect(hit.image).toMatchObject({ format: "webp", width: 92 })
      expect(hit.headers.get("cache-control")).toBe(
        "public, max-age=77, s-maxage=77"
      )
      expect(hit.headers.get("etag")).toMatch(/^".+"$/)
      expect(Date.parse(hit.headers.get("last-modified")!)).not.toBeNaN()

      const again = await get(app, target)

      expect(again.headers.get("etag")).toBe(hit.headers.get("etag"))
      expect(await again.arrayBuffer()).toEqual(hit.bytes)
    })

    test("re-transforms a changed file and forgets a deleted one", async () => {
      const file = path.join(dir, "mutable.jpg")
      const target = "/w_94,f_png/mutable.jpg"
      await cached(app, target)

      // Real delay: freshness compares file mtimes, and some stores keep only
      // whole seconds.
      await Bun.sleep(1100)
      const blue = await sharp({
        create: { width: 400, height: 200, channels: 3, background: "#00f" },
      })
        .png()
        .toBuffer()
      await Bun.write(file, blue)

      await poll("the new content", async () => {
        const { image } = await transformed(app, target)
        return image.width === 94 && image.corners()[0] === "blue"
          ? true
          : undefined
      })

      await Bun.file(file).delete()
      const gone = await get(app, target)

      expect(gone.status).toBe(404)
      expect(await gone.json()).toEqual(NOT_FOUND_SOURCE)
    })

    test("keeps serving the raw bytes of an undecodable file", async () => {
      const target = "/w_95/broken.jpg"
      await get(app, target)
      // Real delay: a failed background job leaves nothing to poll for.
      await Bun.sleep(500)
      const res = await get(app, target)

      expect(res.status).toBe(200)
      expect(res.headers.get("cache-control")).toBe("no-store")
      expect(await res.text()).toBe("this is not a jpeg")
    })

    test("serves an image whose name looks like a probe", async () => {
      const res = await get(app, "/_/.env.png")

      expect(res.status).toBe(200)
    })

    test("answers 30 parallel identical requests", async () => {
      const target = "/w_96,f_png/photo.jpg"
      const all = () =>
        Promise.all(
          Array.from({ length: 30 }, async () => {
            const res = await get(app, target)
            await res.arrayBuffer()
            return res.status
          })
        )

      expect(await all()).toEqual(Array(30).fill(200))

      await cached(app, target)

      expect(await all()).toEqual(Array(30).fill(200))
    })
  })

  describe("HTTP source", () => {
    const forms: [string, number, (base: string, source: string) => string][] =
      [
        [
          "percent-encoded by the Astro image service",
          110,
          (_base, src) => `/w_110/${encoded(src)}`,
        ],
        ["raw", 112, (_base, src) => `/w_112/${src}`],
        [
          "with a collapsed slash",
          114,
          (_base, src) => `/w_114/${src.replace("://", ":/")}`,
        ],
      ]

    test.each(forms)(
      "%s: redirects first, then serves the transform",
      async (_name, width, build) => {
        const source = `${origin.url}/form-${width}/photo.jpg`
        const target = build(app.base, source)

        const miss = await get(app, target)

        expect(miss.status).toBe(307)
        expect(miss.headers.get("location")).toBe(source)
        expect(miss.headers.get("cache-control")).toBe("no-store")

        const hit = await transformed(app, target)

        expect(hit.image).toMatchObject({ format: "webp", width })
        expect(hit.headers.get("cache-control")).toBe(
          "public, max-age=55, s-maxage=55"
        )
      }
    )

    test("repairs a collapsed https slash", async () => {
      const res = await rawRequest(app, {
        target: "/_/https:/host.docker.internal:1/a.jpg",
      })

      expect(res.status).toBe(307)
      expect(res.headers["location"]).toBe(
        "https://host.docker.internal:1/a.jpg"
      )
    })

    test("keeps the query string of an encoded source", async () => {
      const source = `${origin.url}/query/photo.jpg?v=1&a=2`
      const res = await get(app, `/w_104/${encoded(source)}`)

      expect(res.status).toBe(307)
      expect(res.headers.get("location")).toBe(source)

      await cached(app, `/w_104/${encoded(source)}`)

      expect(origin.hits("/query/photo.jpg")).toEqual([
        "/query/photo.jpg?v=1&a=2",
      ])
    })

    test("drops the query string of a raw source", async () => {
      const source = `${origin.url}/raw-query/photo.jpg`
      const res = await get(app, `/w_105/${source}?v=1`)

      expect(res.status).toBe(307)
      expect(res.headers.get("location")).toBe(source)
    })

    test("decodes the source exactly once", async () => {
      const source = `${origin.url}/a%20b/photo.jpg`
      const res = await get(app, `/w_106/${encoded(source)}`)

      expect(res.headers.get("location")).toBe(source)

      await cached(app, `/w_106/${encoded(source)}`)

      expect(origin.hits("/a%20b/photo.jpg")).toHaveLength(1)
    })

    test.each(["/missing/photo.jpg", "/undecodable/broken.jpg"])(
      "keeps redirecting when %s cannot be transformed",
      async pathname => {
        const target = `/w_107/${encoded(origin.url + pathname)}`
        await get(app, target)
        await poll("the background fetch", async () =>
          origin.hits(pathname).length > 0 ? true : undefined
        )
        // Real delay: a failed background job leaves nothing to poll for.
        await Bun.sleep(300)
        const res = await get(app, target)

        expect(res.status).toBe(307)
        expect((await get(app, "/healthy")).status).toBe(200)
      }
    )

    test("fetches the source once for 30 parallel requests", async () => {
      const source = `${origin.url}/slow/photo.jpg`
      const target = `/w_108/${encoded(source)}`
      const all = () =>
        Promise.all(
          Array.from({ length: 30 }, async () => {
            const res = await get(app, target)
            const bytes = await res.arrayBuffer()
            return `${res.status} ${res.headers.get("etag")} ${bytes.byteLength}`
          })
        )

      expect(new Set(await all())).toEqual(new Set(["307 null 0"]))

      await cached(app, target)
      const hits = new Set(await all())

      expect(hits.size).toBe(1)
      expect([...hits][0]).toStartWith('200 "')
      expect(origin.hits("/slow/photo.jpg")).toHaveLength(1)
    })
  })

  describe("rejected sources", () => {
    test.each([
      ["http://evil.example/a.jpg", "domain not allowed: evil.example"],
      [
        "http://host.docker.internal@evil.example/a.jpg",
        "domain not allowed: evil.example",
      ],
      [
        "http://host.docker.internal.evil.example/a.jpg",
        "domain not allowed: host.docker.internal.evil.example",
      ],
      ["http://[bad", "invalid url: http://[bad"],
    ])("%s is a 400", async (source, error) => {
      const res = await get(app, `/w_10/${encoded(source)}`)

      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ status: 400, error })
    })

    test.each([
      "nofile.jpg",
      "ftp%3A%2F%2Fhost.docker.internal%2Fphoto.jpg",
      "HTTP%3A%2F%2Fhost.docker.internal%2Fphoto.jpg",
      "file%3A%2F%2F%2Fetc%2Fpasswd",
      "../../etc/passwd",
      "..%2F..%2Fetc%2Fpasswd",
      "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "%252e%252e%252fetc%252fpasswd",
      "..%5C..%5Cetc%5Cpasswd",
      "%2Fetc%2Fpasswd",
      "%2F%2F%2Fetc%2Fpasswd",
      "photo%2500.jpg",
      "photo.jpg%23x",
    ])("filesystem source %s is a 404", async source => {
      for (const target of [`/w_10/${source}`, `/_/${source}?placeholder`]) {
        const res = await rawRequest(app, { target })

        expect([target, res.status]).toEqual([target, 404])
        expect(res.body.toString()).not.toContain("root:")
      }
    })

    // v1 answers 500 here; a 404 would be just as safe.
    test("a NUL byte in a path is refused", async () => {
      const res = await rawRequest(app, { target: "/w_10/photo.jpg%00.png" })

      expect([404, 500]).toContain(res.status)
      expect((await get(app, "/healthy")).status).toBe(200)
    })

    test.each(["/_/%zz", "/_/%E0%A4%A", "/_/photo.jpg%"])(
      "malformed escape %s is refused",
      async target => {
        const res = await rawRequest(app, { target })

        expect(res.status).toBe(expected.malformedEscape.status)
        expect(res.body.toString()).toBe(expected.malformedEscape.body)
        expect((await get(app, "/healthy")).status).toBe(200)
      }
    )

    test.each([
      "/.env",
      "/.env.production",
      "/.git/config",
      "/_/.git/config",
      "/a/.aws/credentials",
      "/.ssh/id_rsa",
      "/wp-admin/install",
      "/wp-login.php",
      "/actuator/health",
      "/phpmyadmin/index",
      "/cgi-bin/x",
      "/a/config.json",
      "/x.php",
      "/_/http://host.docker.internal/.env",
    ])("probe %s is a 404 before source resolution", async target => {
      const res = await rawRequest(app, { target })

      expect(res.status).toBe(404)
      expect(JSON.parse(res.body.toString())).toEqual(NOT_FOUND_ROUTE)
    })

    test("accepts the raw characters browsers leave in URLs", async () => {
      const missing = await rawRequest(app, { target: "/_/no[1]|{2}^.jpg" })

      expect(missing.status).toBe(404)
      expect(JSON.parse(missing.body.toString())).toEqual(NOT_FOUND_SOURCE)

      const query = await rawRequest(app, { target: "/_/photo.jpg?x=a|b" })

      expect(query.status).toBe(200)
    })

    test("ignores forwarding headers from an untrusted peer", async () => {
      const remaining = async (headers: Record<string, string>) => {
        const res = await get(app, "/_/nofile.jpg", { headers })
        return Number(res.headers.get("ratelimit-remaining"))
      }
      const first = await remaining({ "x-forwarded-for": "203.0.113.1" })

      expect(
        await remaining({
          "x-forwarded-for": "203.0.113.2",
          "cf-connecting-ip": "203.0.113.3",
        })
      ).toBe(first - 1)
    })
  })

  describe("modifiers", () => {
    const upright = ["red", "green", "blue", "white"]
    const clockwise = ["blue", "red", "white", "green"]
    const counterClockwise = ["green", "white", "red", "blue"]
    const halfTurn = ["white", "blue", "green", "red"]

    test.each([
      ["w_100", 100, 50, upright],
      ["h_50", 100, 50, upright],
      ["w_100,h_100", 100, 50, upright],
      ["w_100,h_100,mode_max", 100, 50, upright],
      ["w_100,h_100,mode_crop", 100, 50, upright],
      ["w_100,h_100,mode_pad", 100, 50, upright],
      ["w_100,h_100,mode_stretch", 100, 100, upright],
      ["w_800", 400, 200, upright],
      ["h_400", 400, 200, upright],
      ["w_800,scale_down", 400, 200, upright],
      ["w_800,scale_canvas", 400, 200, upright],
      ["w_800,scale_both", 800, 400, upright],
      ["width:100,w:50", 100, 50, upright],
      ["W=100&unknown_1", 100, 50, upright],
      ["w_abc,h_,q_500,mode_nope,br_x", 400, 200, upright],
      ["w_0,h_-5", 400, 200, upright],
      ["w_99999999999999999999", 400, 200, upright],
      ["rotate_90", 200, 400, clockwise],
      ["rotate_-270", 200, 400, clockwise],
      ["rotate_-90", 200, 400, counterClockwise],
      ["rotate_270", 200, 400, counterClockwise],
      ["rotate_180", 400, 200, halfTurn],
      ["rotate_45", 400, 200, upright],
      ["rotate_360", 400, 200, upright],
      ["flip_none", 400, 200, upright],
      ["flip_x", 400, 200, ["blue", "white", "red", "green"]],
      ["flip_y", 400, 200, ["green", "red", "white", "blue"]],
      ["flip_xy", 400, 200, halfTurn],
      // The turn happens first: width and height describe the output.
      ["w_100,rotate_90", 100, 200, clockwise],
    ])("%s gives %ix%i", async (modifiers, width, height, corners) => {
      const { image } = await transformed(app, `/${modifiers},f_png/photo.jpg`)

      expect(image).toMatchObject({ format: "png", width, height })
      expect(image.corners() as string[]).toEqual(corners)
    })

    test.each([
      ["f_jpeg/photo.png", "jpeg"],
      ["f_jpg/photo.png", "jpeg"],
      ["f_png/photo.jpg", "png"],
      ["f_webp/photo.png", "webp"],
      ["f_avif/photo.png", "webp"],
      ["f_gif/photo.png", "webp"],
      ["f_gif/still.gif", "gif"],
      ["f_webp/still.gif", "webp"],
    ])("%s is encoded as %s", async (target, format) => {
      const { type, image, headers } = await transformed(app, `/${target}`)

      expect(type).toBe(`image/${format}`)
      expect(image.format).toBe(format as typeof image.format)
      expect(headers.get("vary")).toBeNull()
    })

    test("f_gif keeps the levels of a grey gradient", async () => {
      const { image } = await transformed(app, "/f_gif/grey.gif")

      expect(image).toMatchObject({ format: "gif", width: 256, height: 16 })

      const levels = new Set(
        Array.from({ length: 256 }, (_, x) => image.pixel(x, 8)[0])
      )

      expect(levels.size).toBeGreaterThanOrEqual(240)
    })

    test("brightness darkens", async () => {
      const { image } = await transformed(app, "/br_0.5,f_png/photo.jpg")
      const [r, g, b] = image.pixel(2, 2)

      expect(Math.abs(r! - 127)).toBeLessThan(8)
      expect(g! + b!).toBeLessThan(8)
    })

    test("saturation 0 gives greyscale", async () => {
      const { image } = await transformed(app, "/sat_0,f_png/photo.jpg")
      const [r, g, b] = image.pixel(2, 2)

      expect(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThan(4)
      expect(r).toBeGreaterThan(30)
    })

    test.each(["jpeg", "webp"])("quality changes the %s size", async format => {
      const size = async (quality: number) => {
        const target = `/f_${format},q_${quality}/detail.jpg`
        return (await transformed(app, target)).bytes.byteLength
      }

      expect(await size(10)).toBeLessThan((await size(95)) / 2)
    })

    test("compression changes the png size", async () => {
      const size = async (level: number) => {
        const target = `/f_png,compression_${level}/photo.jpg`
        return (await transformed(app, target)).bytes.byteLength
      }

      expect(await size(9)).toBeLessThan(await size(0))
    })

    test.each([
      ["_", 200, 400],
      ["w_100", 100, 200],
      ["h_100", 50, 100],
    ])("EXIF orientation is applied: %s", async (modifiers, width, height) => {
      const segment = modifiers === "_" ? "f_png" : `${modifiers},f_png`
      const { image } = await transformed(app, `/${segment}/rotated.jpg`)

      expect(image).toMatchObject({ width, height })
      expect(image.corners()).toEqual(["blue", "red", "white", "green"])
    })
  })

  describe("format=auto", () => {
    test.each([
      [undefined, "jpeg"],
      ["*/*", "webp"],
      ["image/*", "webp"],
      ["image/avif,image/webp,*/*", "webp"],
      ["image/png,image/webp", "png"],
      ["image/webp;q=0,image/png", "webp"],
      ["image/jpeg", "jpeg"],
      ["image/avif", "jpeg"],
      ["text/html", "jpeg"],
    ])("Accept %p gives %s", async (accept, format) => {
      // A raw request: `fetch` would add its own Accept header.
      const request = {
        target: "/w_120/photo.jpg",
        headers: accept === undefined ? undefined : { accept },
      }
      const res = await poll("the negotiated transform", async () => {
        const got = await rawRequest(app, request)

        expect(got.headers["vary"]).toBe("Accept")

        return got.headers["cache-control"] === "no-store" ? undefined : got
      })

      expect(res.headers["content-type"]).toBe(`image/${format}`)
      expect((await inspect(res.body)).format).toBe(
        format as "png" | "webp" | "jpeg"
      )
    })

    test("the passthrough segment negotiates and varies", async () => {
      const source = encoded(`${origin.url}/auto/photo.jpg`)
      const miss = await get(app, `/_/${source}`)

      expect(miss.headers.get("vary")).toBe("Accept")

      const hit = await transformed(app, `/_/${source}`)

      expect(hit.type).toBe("image/webp")
      expect(hit.headers.get("vary")).toBe("Accept")
      expect(hit.image).toMatchObject({ width: 400, height: 200 })
    })
  })

  describe("conditional requests", () => {
    test.each(["filesystem", "HTTP"])("%s source answers 304", async kind => {
      const source =
        kind === "HTTP"
          ? encoded(`${origin.url}/conditional/photo.jpg`)
          : "photo.jpg"
      const target = `/w_130/${source}`
      const hit = await cached(app, target)
      const etag = hit.headers.get("etag")!
      const modified = Date.parse(hit.headers.get("last-modified")!)
      const conditional = (headers: Record<string, string>, method = "GET") =>
        get(app, target, { headers, method })

      const validators: Record<string, string>[] = [
        { "if-none-match": etag },
        // Last-Modified is truncated to the second, so ask one second later.
        { "if-modified-since": new Date(modified + 1000).toUTCString() },
      ]
      for (const headers of validators) {
        for (const method of ["GET", "HEAD"]) {
          const res = await conditional(headers, method)

          expect(res.status).toBe(304)
          expect(res.headers.get("etag")).toBe(etag)
          expect(res.headers.get("cache-control")).toStartWith("public, ")
          expect((await res.arrayBuffer()).byteLength).toBe(0)
        }
      }
      const stale: Record<string, string>[] = [
        { "if-none-match": '"something-else"' },
        { "if-modified-since": new Date(modified - 60_000).toUTCString() },
        { "if-modified-since": "not a date" },
      ]
      for (const headers of stale) {
        const res = await conditional(headers)

        expect(res.status).toBe(200)
      }
    })
  })

  describe("placeholder", () => {
    test.each(["filesystem", "HTTP"])("of a %s source", async kind => {
      const source =
        kind === "HTTP" ? `${origin.url}/placeholder/photo.jpg` : "photo.png"
      const url = `/_/${encoded(source)}?placeholder`

      const first = await get(app, url)

      expect(first.status).toBe(200)
      expect(first.headers.get("content-type")).toBe("image/png")

      const bytes = await first.arrayBuffer()
      const image = await inspect(bytes)

      expect(image.format).toBe("png")
      expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(32)

      // Modifiers are ignored: one placeholder per source.
      const second = await get(
        app,
        `/w_5,f_jpeg/${encoded(source)}?placeholder`
      )

      expect(second.status).toBe(200)
      expect(second.headers.get("content-type")).toBe("image/png")
      expect(second.headers.get("cache-control")).toBe(
        kind === "HTTP"
          ? "public, max-age=55, s-maxage=55"
          : "public, max-age=77, s-maxage=77"
      )
      expect(await second.arrayBuffer()).toEqual(bytes)

      const third = await get(app, url, {
        headers: { "if-none-match": second.headers.get("etag")! },
      })

      expect(third.status).toBe(304)
    })
  })

  // v1 followed every redirect.
  test.skipIf(VERSION === "v1")(
    "a redirect to a host off the allowlist is not followed",
    async () => {
      const placeholderVia = (host: string, pathname: string) => {
        const to = `http://${host}:${origin.port}${pathname}`
        const source = `${origin.url}/redirect/photo.jpg?to=${encoded(to)}`
        return get(app, `/_/${encoded(source)}?placeholder`)
      }
      // The control: redirects themselves work.
      const followed = await placeholderVia(
        "host.docker.internal",
        "/followed/photo.jpg"
      )

      expect(followed.status).toBe(200)
      expect(origin.hits("/followed/photo.jpg")).toHaveLength(1)

      const refused = await placeholderVia(
        "disallowed.internal",
        "/refused/photo.jpg"
      )

      expect(origin.hits("/redirect/photo.jpg")).toHaveLength(2)
      expect(origin.hits("/refused/photo.jpg")).toEqual([])
      expect(refused.status).toBeGreaterThanOrEqual(400)
    }
  )

  describe("animated GIF", () => {
    test.each([
      ["f_webp", "*/*", "webp", 60],
      ["f_gif", "*/*", "gif", 60],
      ["w_30,f_webp", "*/*", "webp", 30],
      ["w_30,f_gif", "*/*", "gif", 30],
      ["f_jpeg", "*/*", "webp", 60],
      ["f_png", "*/*", "webp", 60],
      ["_", "image/webp", "webp", 60],
      ["_", "image/gif", "gif", 60],
      ["_", "image/png", "gif", 60],
    ])(
      "%s with Accept %s keeps 3 frames as %s",
      async (modifiers, accept, format, width) => {
        const { type, image } = await transformed(
          app,
          `/${modifiers}/anim.gif`,
          { headers: { accept } }
        )

        expect(type).toBe(`image/${format}`)
        expect(image).toMatchObject({
          format,
          frames: 3,
          width,
          height: (width * 2) / 3,
        })
        expect(image.corners()[0]).toBe("red")
      }
    )

    test("a resized GIF is small and keeps its duration", async () => {
      const { bytes } = await transformed(app, "/w_300,f_gif/ring.gif")
      const { delay = [] } = await sharp(bytes, { animated: true }).metadata()

      expect(delay.reduce((sum, ms) => sum + ms, 0)).toBe(3000)
      // The 19 frames at rest add nothing.
      expect(delay.length).toBeLessThanOrEqual(42)
      // 1.x gives 99 kB; frames stored without sharing colours give 123 kB.
      expect(bytes.byteLength).toBeLessThan(105_000)
    })

    test.each(["gif", "webp"])("a long GIF is resized to %s", async format => {
      const { type, image } = await transformed(
        app,
        `/w_160,f_${format}/long.gif`
      )

      expect(type).toBe(`image/${format}`)
      expect(image).toMatchObject({ width: 160, height: 90 })
      expect(image.corners()[0]).toBe("red")
    })
  })
})

// ---------------------------------------------------------------------------

describe("animated sources by content", () => {
  let app: Container
  const accept = "image/avif,image/webp,*/*"
  const animation = { format: "webp", frames: 3 }

  beforeAll(async () => {
    app = await startApp("animated", appOptions({ AVIF_ENABLED: "true" }))
  })

  test.each([
    ["f_webp", "anim.webp"],
    ["f_auto", "anim.webp"],
    ["f_webp", "anim-gif"],
    ["f_auto", "anim-gif"],
  ])("%s on %s keeps it animated", async (modifiers, file) => {
    const { type, headers, bytes, image } = await transformed(
      app,
      `/${modifiers},w_30/${file}`,
      { headers: { accept } }
    )

    expect(type).toBe("image/webp")
    expect(headers.get("vary")).toBe(modifiers === "f_auto" ? "Accept" : null)
    expect(image).toMatchObject({ ...animation, width: 30, height: 20 })
    expect(image.corners()[0]).toBe("red")

    const { delay } = await sharp(bytes, { animated: true }).metadata()

    expect(delay).toEqual([100, 100, 100])
  })

  test("f_png gives a still picture", async () => {
    const { image } = await transformed(app, "/f_png/anim.webp")

    expect(image).toMatchObject({ format: "png", frames: 1, width: 60 })
    expect(image.corners()[0]).toBe("red")
  })

  test("a switch to WebP holds after other formats were asked for", async () => {
    // `f_avif` and this `f_auto` share their cache key: its still must not
    // take the place of the animation.
    const still = async () => {
      const res = await cached(app, "/f_avif,w_45/anim.webp")

      expect(res.headers.get("content-type")).toBe("image/avif")
      expect(res.headers.get("vary")).toBeNull()

      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata()

      expect(meta).toMatchObject({ compression: "av1", width: 45 })
    }
    await still()

    const first = await transformed(app, "/w_45/anim.webp", {
      headers: { accept },
    })

    expect(first.image).toMatchObject(animation)

    await still()
    await transformed(app, "/w_45,f_png/anim.webp")

    // One request: the animation is there, not to be made again.
    const again = await get(app, "/w_45/anim.webp", { headers: { accept } })

    expect(again.status).toBe(200)
    expect(again.headers.get("content-type")).toBe("image/webp")
    expect(again.headers.get("cache-control")).not.toBe("no-store")
    expect(again.headers.get("vary")).toBe("Accept")
  })
})

// ---------------------------------------------------------------------------

describe("AVIF_ENABLED with a wildcard domain", () => {
  let app: Container

  beforeAll(async () => {
    app = await startApp(
      "avif",
      appOptions({ AVIF_ENABLED: "true", HTTP_DOMAINS: "*.docker.internal" })
    )
  })

  test.each([
    ["f_avif", "*/*", expected.explicitAvif, 400, 200],
    ["_", "image/avif,image/webp,*/*", expected.acceptAvifAndWebp, 400, 200],
    ["w_200", "*/*", expected.acceptAnything, 200, 100],
    ["w_202", "image/avif", expected.acceptOnlyAvif, 202, 101],
  ])("%s with Accept %s", async (modifiers, accept, format, width, height) => {
    const { type, image } = await transformed(app, `/${modifiers}/photo.jpg`, {
      headers: { accept },
    })

    expect(type).toBe(`image/${format}`)

    const encoding = image.compression === "av1" ? "avif" : image.format

    expect(encoding as string).toBe(format)
    // The pixels too: channel order, colour matrix and size.
    expect(image).toMatchObject({ width, height })
    expect(image.corners()).toEqual(["red", "green", "blue", "white"])
  })

  test("*.suffix allows subdomains but not the suffix itself", async () => {
    const allowed = `${origin.url}/wildcard/photo.jpg`

    expect((await get(app, `/_/${encoded(allowed)}`)).status).toBe(307)

    const apex = await get(app, `/_/${encoded("http://docker.internal/a.jpg")}`)

    expect(apex.status).toBe(400)
    expect(await apex.json()).toEqual({
      status: 400,
      error: "domain not allowed: docker.internal",
    })
  })
})

describe("deep health and HTTP_REDIRECT_UNALLOWED", () => {
  test("/healthy/deep is ok when the image decodes", async () => {
    const app = await startApp(
      "deep-ok",
      appOptions({ HEALTH_IMAGE_URL: `${origin.url}/health/photo.jpg` })
    )
    const res = await get(app, "/healthy/deep")

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      status: "ok",
      checks: { proxy: "ok", image: "ok" },
    })
    expect(origin.hits("/health/photo.jpg")).toHaveLength(1)

    await removeContainer(app.name)
  })

  test("failed image check degrades only /healthy/deep", async () => {
    const app = await startApp(
      "deep-failed",
      appOptions({
        HEALTH_IMAGE_URL: `${origin.url}/missing/health.jpg`,
        HTTP_REDIRECT_UNALLOWED: "true",
      })
    )
    const deep = await get(app, "/healthy/deep")

    expect(deep.status).toBe(503)
    expect(await deep.json()).toEqual({
      status: "degraded",
      checks: { proxy: "ok", image: "failed" },
    })
    expect((await get(app, "/healthy")).status).toBe(200)

    const source = "http://evil.example/a.jpg?x=1"
    const unallowed = await get(app, `/w_10/${encoded(source)}`)

    expect(unallowed.status).toBe(307)
    expect(unallowed.headers.get("location")).toBe(source)

    const invalid = await get(app, `/w_10/${encoded("http://[bad")}`)

    expect(invalid.status).toBe(400)

    await removeContainer(app.name)
  })
})

describe("bans", () => {
  const env = { BAN_STRIKE_THRESHOLD: "3", TRUSTED_PROXY_CIDRS: PRIVATE_CIDRS }
  let app: Container

  beforeAll(async () => {
    app = await startApp("ban", appOptions(env))
  })

  test("403 after the threshold, only for the striking client", async () => {
    const client = "203.0.113.10"
    await strike(app, client, 2)
    const before = await get(app, "/_/photo.jpg", forwardedFor(client))

    expect(before.status).toBe(200)

    await strike(app, client, 1)
    for (const target of ["/_/photo.jpg", "/nothing", "/.env"]) {
      const res = await get(app, target, forwardedFor(client))

      expect(res.status).toBe(403)
      expect(await res.json()).toEqual(FORBIDDEN)
    }
    for (const target of ["/", "/robots.txt", "/favicon.ico", "/healthy"]) {
      const res = await get(app, target, forwardedFor(client))

      expect([target, res.status]).toEqual([target, 200])
    }
    const other = await get(app, "/_/photo.jpg", forwardedFor("203.0.113.11"))

    expect(other.status).toBe(200)
    // A public address being banned does not degrade health.
    expect((await get(app, "/healthy")).status).toBe(200)
  })

  test("identifies the client by the last X-Forwarded-For hop", async () => {
    const client = "203.0.113.20"
    await strike(app, `198.51.100.1, ${client}`, 3)
    const spoofed = forwardedFor(`198.51.100.2, ${client}`)

    expect((await get(app, "/_/photo.jpg", spoofed)).status).toBe(403)

    const framed = forwardedFor(`${client}, 198.51.100.3`)

    expect((await get(app, "/_/photo.jpg", framed)).status).toBe(200)
  })

  test("a non-ASCII byte in X-Forwarded-For does not ban the proxy", async () => {
    // Its own container: getting this wrong bans the peer every test shares.
    const proxied = await startApp("non-ascii", appOptions(env))
    const client = "203.0.113.90"
    for (let i = 0; i < 3; i += 1) {
      // The client's own bytes, then the hop its proxy appended.
      const res = await rawRequest(proxied, {
        target: "/.env",
        headers: { "x-forwarded-for": `caf\u00e9, ${client}` },
      })

      expect(res.status).toBe(404)
    }

    expect((await get(proxied, "/healthy")).status).toBe(200)

    const banned = await get(proxied, "/_/photo.jpg", forwardedFor(client))

    expect(banned.status).toBe(403)

    await removeContainer(proxied.name)
  })

  test("never strikes /.well-known", async () => {
    const client = forwardedFor("203.0.113.30")
    for (let i = 0; i < 4; i += 1) {
      const res = await get(app, "/.well-known/x.json", client)

      expect(res.status).toBe(404)
    }

    expect((await get(app, "/_/photo.jpg", client)).status).toBe(200)
  })

  test("a banned private address turns health checks 503", async () => {
    const proxied = await startApp("proxy-ban", appOptions(env))
    await strike(proxied, undefined, 3)
    const health = await get(proxied, "/healthy")

    expect(health.status).toBe(503)
    expect(await health.json()).toEqual({
      status: "degraded",
      reason: "proxy-banned",
    })

    const deep = await get(proxied, "/healthy/deep")

    expect(deep.status).toBe(503)
    expect(await deep.json()).toEqual({
      status: "degraded",
      checks: { proxy: "banned", image: "skipped" },
    })

    await removeContainer(proxied.name)
  })

  test("bans and cached transforms survive a restart", async () => {
    const volumes = await Promise.all(
      ["cache", "kv", "queue"].map(async name => {
        const volume = await createVolume(name)
        return `${volume}:/data/${name}`
      })
    )
    const options = appOptions(env)
    options.mounts.push(...volumes)

    const first = await startApp("persist", options)
    const targets = [
      "/w_140/photo.jpg",
      `/w_140/${encoded(`${origin.url}/persist/photo.jpg`)}`,
    ]
    const etags = await Promise.all(
      targets.map(async target =>
        (await cached(first, target)).headers.get("etag")
      )
    )
    await strike(first, "203.0.113.40", 3)
    // No chance to save anything: both must be committed already.
    await docker("kill", first.name)
    await removeContainer(first.name)

    const second = await startApp("persist", options)
    const banned = await get(second, targets[0]!, forwardedFor("203.0.113.40"))

    expect(banned.status).toBe(403)

    for (const [i, target] of targets.entries()) {
      const res = await get(second, target)

      expect(res.status).toBe(200)
      expect(res.headers.get("etag")).toBe(etags[i]!)
    }

    expect(origin.hits("/persist/photo.jpg")).toHaveLength(1)

    await removeContainer(second.name)
  })
})

describe("under pressure", () => {
  // A starved client waits for the server's idle timeout to free a slot. A new
  // socket, because `fetch` would reuse a connection that already has one.
  const expectQuickHealth = async (app: Container) => {
    const startedAt = performance.now()

    expect((await rawRequest(app, { target: "/healthy" })).status).toBe(200)
    expect(performance.now() - startedAt).toBeLessThan(4000)
  }

  test("idle connections do not starve other clients", async () => {
    const app = await startApp("idle", appOptions())
    const idle = await Promise.all(
      Array.from({ length: 120 }, () => openConnection(app))
    )
    try {
      await expectQuickHealth(app)
    } finally {
      for (const connection of idle) connection.close()
      await removeContainer(app.name)
    }
  })

  test("closes a connection that sends no request", async () => {
    const app = await startApp("timeout", appOptions())
    // One that never asks, and one kept alive after its answer.
    const silent = await openConnection(app)
    const reused = await openConnection(app)
    try {
      expect((await reused.send({ target: "/healthy" })).status).toBe(200)

      const startedAt = performance.now()
      const closedAfter = await Promise.all(
        [silent, reused].map(connection =>
          Promise.race([
            connection.closed.then(() => performance.now() - startedAt),
            // A real deadline: the timeout under test runs in the container.
            Bun.sleep(20_000).then(() => Infinity),
          ])
        )
      )

      for (const ms of closedAfter) expect(ms).toBeWithin(4000, 20_000)
    } finally {
      silent.close()
      reused.close()
      await removeContainer(app.name)
    }
  })

  // The raw file of a miss is streamed, so a client that stops reading holds it
  // open. Far more than the socket buffers between here and the server hold.
  test("drops a client that stops reading its response", async () => {
    const size = 64 * 1024 * 1024
    await Bun.write(path.join(dir, "big.jpg"), new Uint8Array(size))
    const app = await startApp("stall", appOptions())

    expect(await stalledDownload(app, "/_/big.jpg", 35_000)).toBeLessThan(size)

    await removeContainer(app.name)
  })

  test("a hanging origin does not take other routes down", async () => {
    const app = await startApp("hang", appOptions({ RATE_LIMIT_MAX: "1000" }))
    // An explicit format, so that both clients below share one cache key.
    const cachedTarget = "/w_110,f_png/photo.jpg"
    await (await cached(app, cachedTarget)).arrayBuffer()

    const controller = new AbortController()
    const paths = Array.from({ length: 250 }, (_, i) => `/hang/${i}/photo.jpg`)
    const answered: [number, string | null][] = []
    const waiting = paths.map(async pathname => {
      const res = await get(
        app,
        `/_/${encoded(origin.url + pathname)}?placeholder`,
        { signal: controller.signal, headers: { connection: "close" } }
      )
      answered.push([res.status, res.headers.get("retry-after")])
    })
    const settled = Promise.allSettled(waiting)
    const reached = () =>
      paths.filter(pathname => origin.hits(pathname).length > 0).length
    const limit = expected.waitingLimit
    try {
      // Every request is either holding a place at the origin or was refused.
      await poll("requests stuck on the origin", async () =>
        (
          limit === undefined
            ? reached() >= 50
            : reached() + answered.length >= paths.length
        )
          ? true
          : undefined
      )
      if (limit !== undefined) {
        expect(reached()).toBe(limit)
        expect(answered).toEqual(
          Array.from({ length: paths.length - limit }, () => [503, "5"])
        )
      }
      await expectQuickHealth(app)

      const hit = await rawRequest(app, { target: cachedTarget })

      expect(hit.status).toBe(200)
      expect(hit.headers["cache-control"]).not.toBe("no-store")

      // The places are free again once their clients have left.
      controller.abort()
      await settled
      await poll("a placeholder after the hang", async () =>
        (await get(app, "/_/photo.png?placeholder")).status === 200
          ? true
          : undefined
      )
    } finally {
      controller.abort()
      await settled
      await removeContainer(app.name)
    }
  })
})

describe("rate limit", () => {
  let app: Container

  beforeAll(async () => {
    app = await startApp(
      "rate",
      appOptions({
        RATE_LIMIT_MAX: "5",
        RATE_LIMIT_WINDOW_MS: "60000",
        TRUSTED_PROXY_CIDRS: PRIVATE_CIDRS,
      })
    )
  })

  const exhaust = async (headers: Record<string, string>) => {
    for (let i = 0; i < 5; i += 1) {
      const res = await get(app, "/_/nofile.jpg", { headers })

      expect(res.status).toBe(404)
      expect(res.headers.get("ratelimit-policy")).toBe("5;w=60")
      expect(res.headers.get("ratelimit-limit")).toBe("5")
      expect(res.headers.get("ratelimit-remaining")).toBe(String(4 - i))
      expect(Number(res.headers.get("ratelimit-reset"))).toBeWithin(1, 61)
    }
  }

  const status = async (headers: Record<string, string>) =>
    (await get(app, "/_/photo.jpg", { headers })).status

  test("429 with headers and body past the limit", async () => {
    const headers = { "x-forwarded-for": "203.0.113.50" }
    await exhaust(headers)
    const res = await get(app, "/_/photo.jpg", { headers })

    expect(res.status).toBe(429)
    expect(res.headers.get("content-type")).toStartWith("text/plain")
    expect(res.headers.get("ratelimit-remaining")).toBe("0")
    expect(Number(res.headers.get("retry-after"))).toBeWithin(1, 61)
    expect(await res.text()).toBe("Too many requests, please try again later.")

    for (const target of ["/", "/robots.txt", "/favicon.ico", "/healthy"])
      expect((await get(app, target, { headers })).status).toBe(200)

    expect(await status({ "x-forwarded-for": "203.0.113.51" })).toBe(200)
  })

  test("counts the last of repeated X-Forwarded-For lines", async () => {
    const statuses: number[] = []
    for (let i = 0; i < 6; i += 1) {
      const res = await rawRequest(app, {
        target: "/_/nofile.jpg",
        headers: {
          // The client's own line, then the one its proxy appended.
          "x-forwarded-for": `198.51.100.${i}`,
          "X-Forwarded-For": "203.0.113.80",
        },
      })
      statuses.push(res.status)
    }

    expect(statuses).toEqual([404, 404, 404, 404, 404, 429])
  })

  // v1 had no SIGTERM handler.
  test.skipIf(VERSION === "v1")(
    "counts survive docker stop and a new container",
    async () => {
      const options = appOptions({ RATE_LIMIT_MAX: "5" })
      options.mounts.push(`${await createVolume("rate-kv")}:/data/kv`)
      const remaining = async (container: Container) =>
        (await get(container, "/_/nofile.jpg")).headers.get(
          "ratelimit-remaining"
        )

      const first = await startApp("rate-first", options)

      expect(await remaining(first)).toBe("4")
      expect(await remaining(first)).toBe("3")

      await docker("stop", "-t", "10", first.name)

      // Written by the log's own thread, which the exit waits for.
      expect(await docker("logs", first.name)).toContain(
        "Stopping: finishing open requests"
      )

      await removeContainer(first.name)

      const second = await startApp("rate-second", options)

      expect(await remaining(second)).toBe("2")

      await removeContainer(second.name)
    }
  )

  test("trusts CF-Connecting-IP only behind a Cloudflare hop", async () => {
    const viaCloudflare = (ip: string) => ({
      "x-forwarded-for": "104.16.0.1",
      "cf-connecting-ip": ip,
    })
    await exhaust(viaCloudflare("198.51.100.60"))

    expect(await status(viaCloudflare("198.51.100.60"))).toBe(429)
    expect(await status(viaCloudflare("198.51.100.61"))).toBe(200)

    const direct = (ip: string) => ({
      "x-forwarded-for": "203.0.113.62",
      "cf-connecting-ip": ip,
    })
    await exhaust(direct("198.51.100.63"))

    expect(await status(direct("198.51.100.64"))).toBe(429)
  })
})

describe("S3 cache", () => {
  const keys = { accessKey: "contract", secretKey: "contract-secret" }
  let network: string
  let storage: Container
  let bucket: Bun.S3Client

  const client = (secretAccessKey: string) =>
    new Bun.S3Client({
      endpoint: storage.base,
      accessKeyId: keys.accessKey,
      secretAccessKey,
      bucket: "images",
    })

  const objects = async () =>
    ((await bucket.list()).contents ?? []).map(object => object.key)

  beforeAll(async () => {
    network = await createNetwork("s3")
    // With an identity configured, SeaweedFS verifies every signature.
    const config = path.join(await makeTempDir(), "s3.json")
    await Bun.write(
      config,
      JSON.stringify({
        identities: [
          {
            name: "contract",
            credentials: [keys],
            actions: ["Admin", "Read", "Write", "List"],
          },
        ],
      })
    )
    storage = await runContainer("seaweed", {
      image: SEAWEEDFS,
      network,
      port: 8333,
      mounts: [`${config}:/etc/s3.json:ro`],
      args: ["server", "-s3", "-s3.config=/etc/s3.json"],
    })
    bucket = client(keys.secretKey)
    // The first signed write creates the bucket.
    await poll(
      "the bucket",
      async () => ((await bucket.write("setup", "-")) > 0 ? true : undefined),
      { timeoutMs: 45_000, intervalMs: 500 }
    )

    // Otherwise the tests below would pass whatever the service signs.
    await expect(client("wrong-secret").list()).rejects.toThrow("signature")
  })

  const start = async () => {
    const options = appOptions({
      HTTP_MAX_AGE: "55",
      S3_ENDPOINT: storage.name,
      S3_PORT: "8333",
      S3_USE_SSL: "false",
      S3_ACCESS_KEY: keys.accessKey,
      S3_SECRET_KEY: keys.secretKey,
      S3_BUCKET: "images",
    })
    options.mounts.push(`${await createVolume("s3-kv")}:/data/kv`)
    return startApp("s3-app", { ...options, network })
  }

  test("serves a transform after the KV volume is discarded", async () => {
    const target = `/w_150/${encoded(`${origin.url}/s3/photo.jpg`)}`

    const first = await start()
    const bytes = await (await cached(first, target)).arrayBuffer()
    // The answer may come from the KV layer while the upload is still running.
    await poll("the object in S3", async () =>
      (await objects()).some(key => key.includes("width_150.webp"))
        ? true
        : undefined
    )
    await removeContainer(first.name)

    const second = await start()
    const res = await get(second, target)

    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=55, s-maxage=55"
    )
    expect(await res.arrayBuffer()).toEqual(bytes)
    expect(origin.hits("/s3/photo.jpg")).toHaveLength(1)

    const again = await get(second, target, {
      headers: { "if-modified-since": res.headers.get("last-modified")! },
    })

    expect(again.status).toBe(304)

    await removeContainer(second.name)
  })

  // v1 had no SIGTERM handler.
  test.skipIf(VERSION === "v1")(
    "docker stop finishes open requests, jobs and uploads",
    async () => {
      const app = await start()
      const queued = "/slow/stop-job/photo.jpg"
      const open = "/slow/stop-open/photo.jpg"

      const miss = await get(app, `/w_160/${encoded(origin.url + queued)}`)

      expect(miss.status).toBe(307)

      const answer = async () => {
        const res = await get(
          app,
          `/_/${encoded(origin.url + open)}?placeholder`
        )
        return [res.status, (await res.bytes()).length > 0]
      }
      const pending = answer()
      // Both are now waiting on the origin, which takes a second to answer.
      await poll("both fetches", async () =>
        origin.hits(queued).length > 0 && origin.hits(open).length > 0
          ? true
          : undefined
      )
      await docker("stop", "-t", "10", app.name)

      expect(await pending).toEqual([200, true])
      expect(
        await docker("inspect", "--format", "{{.State.ExitCode}}", app.name)
      ).toBe("0")

      const stored = await objects()

      expect(stored.filter(key => key.includes("width_160.webp"))).toHaveLength(
        1
      )
      expect(stored.filter(key => key.includes("placeholder"))).toHaveLength(1)

      await removeContainer(app.name)
    }
  )
})
