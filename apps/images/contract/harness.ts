// oxlint-disable import/no-nodejs-modules
// Docker, HTTP and image helpers shared by the black-box suite and the bench.
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import sharp from "sharp"

const RUN_ID = `imgc-${process.pid}-${Date.now().toString(36)}`
// Docker gateway and bridge ranges: what the server sees as its peer.
const PRIVATE_CIDRS = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
const START_TIMEOUT_MS = 30_000

const containers = new Set<string>()
const volumes = new Set<string>()
const networks = new Set<string>()
const dirs = new Set<string>()

const docker = async (...args: string[]): Promise<string> => {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`docker ${args.join(" ")}: ${err.trim()}`)
  return out.trim()
}

const poll = async <T>(
  what: string,
  attempt: () => Promise<T | undefined>,
  { timeoutMs = 15_000, intervalMs = 100 } = {}
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const result = await attempt()
      if (result !== undefined) return result
    } catch (error) {
      lastError = error
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${what}`, { cause: lastError })
}

type RunOptions = {
  image: string
  env?: Record<string, string>
  /** `-v` specs: `name-or-host-path:/container/path[:ro]`. */
  mounts?: string[]
  network?: string
  /** Container port to publish on a random loopback port. */
  port?: number
  args?: string[]
  /** `docker run` flags such as `--cpus` and `--memory`. */
  limits?: string[]
}

type Container = { name: string; base: string; hostPort: number }

let sequence = 0
const uniqueName = (label: string): string => {
  sequence += 1
  return `${RUN_ID}-${label}-${sequence}`
}

const runContainer = async (
  label: string,
  {
    image,
    env = {},
    mounts = [],
    network,
    port = 3000,
    args = [],
    limits = [],
  }: RunOptions
): Promise<Container> => {
  const name = uniqueName(label)
  containers.add(name)
  await docker(
    "run",
    "-d",
    "--name",
    name,
    "--add-host",
    "host.docker.internal:host-gateway",
    // Reaches the same origin server under a name no allowlist contains.
    "--add-host",
    "disallowed.internal:host-gateway",
    "-p",
    `127.0.0.1::${port}`,
    ...(network ? ["--network", network] : []),
    ...limits,
    ...mounts.flatMap(mount => ["-v", mount]),
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image,
    ...args
  )
  const published = await docker("port", name, `${port}/tcp`)
  const hostPort = Number(published.split("\n")[0]?.split(":").pop())
  return { name, hostPort, base: `http://127.0.0.1:${hostPort}` }
}

/** Starts an images container and waits for `/healthy`. */
const startApp = async (
  label: string,
  options: RunOptions
): Promise<Container> => {
  const app = await runContainer(label, options)
  try {
    await poll(
      `${app.name} /healthy`,
      async () => {
        const res = await fetch(`${app.base}/healthy`)
        return res.ok ? true : undefined
      },
      { timeoutMs: START_TIMEOUT_MS }
    )
  } catch (error) {
    const logs = await docker("logs", "--tail", "50", app.name)
    throw new Error(`${options.image} never became healthy:\n${logs}`, {
      cause: error,
    })
  }
  return app
}

const removeContainer = async (name: string): Promise<void> => {
  await docker("rm", "-f", "-v", name)
  containers.delete(name)
}

const createVolume = async (label: string): Promise<string> => {
  const name = uniqueName(label)
  volumes.add(name)
  await docker("volume", "create", name)
  return name
}

const createNetwork = async (label: string): Promise<string> => {
  const name = uniqueName(label)
  networks.add(name)
  await docker("network", "create", name)
  return name
}

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "images-contract-"))
  dirs.add(dir)
  return dir
}

/** Removes everything this process created. Safe to call more than once. */
const cleanup = async (): Promise<void> => {
  await Promise.all([...containers].map(name => removeContainer(name)))
  await Promise.all(
    [...volumes].map(name => docker("volume", "rm", "-f", name))
  )
  await Promise.all([...networks].map(name => docker("network", "rm", name)))
  await Promise.all(
    [...dirs].map(dir => rm(dir, { recursive: true, force: true }))
  )
  volumes.clear()
  networks.clear()
  dirs.clear()
}

// ---------------------------------------------------------------------------
// Fixtures: generated here, so nothing binary is committed.

const QUADRANTS = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  white: [255, 255, 255],
} as const

type Color = keyof typeof QUADRANTS

/** Red top-left, green top-right, blue bottom-left, white bottom-right. */
const quadrants = (width: number, height: number) => {
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const row: Color[] = y < height / 2 ? ["red", "green"] : ["blue", "white"]
      raw.set(QUADRANTS[row[x < width / 2 ? 0 : 1]!], (y * width + x) * 3)
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
}

/** Smooth gradients plus seeded noise, so quality settings change the size. */
const detail = (width: number, height: number, noise: number) => {
  const raw = Buffer.alloc(width * height * 3)
  let seed = 1
  for (let i = 0; i < raw.length; i += 3) {
    const x = (i / 3) % width
    const y = Math.floor(i / 3 / width)
    seed = (seed * 48_271) % 2_147_483_647
    const jitter = (seed % (noise * 2 + 1)) - noise
    raw[i] = Math.max(0, Math.min(255, (x / width) * 255 + jitter))
    raw[i + 1] = Math.max(0, Math.min(255, (y / height) * 255 + jitter))
    raw[i + 2] = Math.max(
      0,
      Math.min(255, 128 + 100 * Math.sin((x + y) / 40) + jitter)
    )
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
}

const solid = (background: string) =>
  sharp({
    create: { width: 60, height: 40, channels: 3, background },
  })
    .png()
    .toBuffer()

/** 60 frames: a ring that moves for 40 of them, then rests. */
const movingRing = async (): Promise<Buffer> => {
  const frames = Array.from({ length: 60 }, (_, i) => {
    const x = 80 + 6 * Math.min(i, 40)
    return Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300">
        <rect width="400" height="300" fill="#e9eff2"/>
        <circle cx="${x}" cy="150" r="60" fill="none" stroke="#7a3b10" stroke-width="9"/>
      </svg>`
    )
  })
  return sharp(frames, { join: { animated: true } })
    .gif({ delay: frames.map(() => 50), loop: 0 })
    .toBuffer()
}

/** 1600x900 with 181 frames, as real portfolio GIFs have: 260 million pixels. */
const longGif = async (): Promise<Buffer> => {
  const one = await sharp({
    create: { width: 1600, height: 900, channels: 3, background: "#f00" },
  })
    .gif()
    .toBuffer()
  // The header and its colour table, then the one frame, repeated.
  const flags = one[10] ?? 0
  const start = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
  const frame = one.subarray(start, -1)
  return Buffer.concat([
    one.subarray(0, start),
    ...Array.from({ length: 181 }, () => frame),
    Buffer.from([0x3b]),
  ])
}

/**
 * 256x16, column x has grey level x. Written by hand because sharp's own GIF
 * encoder already merges levels. LZW is uncompressed: 9-bit codes, with a
 * clear (256) often enough that the code size never grows.
 */
const greyRamp = (): Buffer => {
  const codes: number[] = []
  for (let i = 0; i < 256 * 16; i += 1) {
    if (i % 250 === 0) codes.push(256)
    codes.push(i % 256)
  }
  codes.push(257)
  const data: number[] = []
  let bits = 0
  let count = 0
  for (const code of codes) {
    bits |= code << count
    count += 9
    while (count >= 8) {
      data.push(bits & 255)
      bits >>= 8
      count -= 8
    }
  }
  if (count > 0) data.push(bits)
  const blocks: number[] = []
  for (let at = 0; at < data.length; at += 255) {
    const block = data.slice(at, at + 255)
    blocks.push(block.length, ...block)
  }
  const palette = Array.from({ length: 256 }, (_, v) => [v, v, v]).flat()
  return Buffer.from([
    ...Buffer.from("GIF89a"),
    // 256x16, a global table of 256 colours.
    ...[0, 1, 16, 0, 0xf7, 0, 0],
    ...palette,
    // One full-canvas image, minimum code size 8.
    ...[0x2c, 0, 0, 0, 0, 0, 1, 16, 0, 0, 8],
    ...blocks,
    ...[0, 0x3b],
  ])
}

const writeFixtures = async (dir: string): Promise<void> => {
  const frames = await Promise.all(["#f00", "#0f0", "#00f"].map(solid))
  const jpeg = () => quadrants(400, 200).jpeg({ quality: 95 })
  await Promise.all([
    jpeg().toFile(path.join(dir, "photo.jpg")),
    jpeg().toFile(path.join(dir, "mutable.jpg")),
    jpeg().toFile(path.join(dir, ".env.png")),
    quadrants(400, 200).png().toFile(path.join(dir, "photo.png")),
    // Stored 400x200, displayed 200x400 once orientation 6 is applied.
    jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(path.join(dir, "rotated.jpg")),
    detail(400, 300, 24)
      .jpeg({ quality: 95 })
      .toFile(path.join(dir, "detail.jpg")),
    sharp(frames, { join: { animated: true } })
      .gif({ delay: [100, 100, 100], loop: 0 })
      .toFile(path.join(dir, "anim.gif")),
    sharp(frames, { join: { animated: true } })
      .webp({ delay: [100, 100, 100], loop: 0 })
      .toFile(path.join(dir, "anim.webp")),
    // The same GIF, under a name that does not say what it is.
    sharp(frames, { join: { animated: true } })
      .gif({ delay: [100, 100, 100], loop: 0 })
      .toBuffer()
      .then(gif => Bun.write(path.join(dir, "anim-gif"), gif)),
    quadrants(60, 40).gif().toFile(path.join(dir, "still.gif")),
    Bun.write(path.join(dir, "grey.gif"), greyRamp()),
    Bun.write(path.join(dir, "ring.gif"), await movingRing()),
    Bun.write(path.join(dir, "long.gif"), await longGif()),
    Bun.write(path.join(dir, "broken.jpg"), "this is not a jpeg"),
  ])
}

// ---------------------------------------------------------------------------
// Origin server for HTTP sources.

type Origin = {
  /** `http://host.docker.internal:<port>`, as seen from a container. */
  url: string
  port: number
  hits: (pathname: string) => string[]
  stop: () => void
}

/**
 * Serves `dir` by basename. `/slow/*` answers after one second, `/hang/*`
 * never (until the client leaves), `/missing/*` with 404, `/redirect/*?to=`
 * with a 302 to `to`. Every request is recorded as `pathname + search`.
 */
const startOrigin = (dir: string): Origin => {
  const seen: { pathname: string; target: string }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    async fetch(request) {
      const url = new URL(request.url)
      seen.push({ pathname: url.pathname, target: url.pathname + url.search })
      if (url.pathname.startsWith("/missing/"))
        return new Response("nope", { status: 404 })
      if (url.pathname.startsWith("/redirect/"))
        return Response.redirect(url.searchParams.get("to")!, 302)
      // A real delay: the client is a container, whose clock cannot be faked.
      if (url.pathname.startsWith("/slow/")) await Bun.sleep(1000)
      if (url.pathname.startsWith("/hang/") && !request.signal.aborted)
        await once(request.signal, "abort")
      const file = Bun.file(path.join(dir, path.basename(url.pathname)))
      return (await file.exists())
        ? new Response(file)
        : new Response("nope", { status: 404 })
    },
  })
  const port = server.port ?? 0
  return {
    port,
    url: `http://host.docker.internal:${port}`,
    hits: pathname =>
      seen.filter(hit => hit.pathname === pathname).map(hit => hit.target),
    stop: () => {
      void server.stop(true)
    },
  }
}

// ---------------------------------------------------------------------------
// Raw HTTP/1.1 over one socket: `fetch` normalizes `..` and `%2e`, adds an
// Accept header, and hides which connection carried a request.

type RawResponse = {
  status: number
  headers: Record<string, string>
  body: Buffer
}

type RawRequest = {
  method?: string
  target: string
  headers?: Record<string, string>
  body?: string
}

const parseResponse = (
  buffer: Buffer,
  method: string
): { response: RawResponse; length: number } | undefined => {
  const headEnd = buffer.indexOf("\r\n\r\n")
  if (headEnd === -1) return undefined
  const [statusLine = "", ...lines] = buffer
    .subarray(0, headEnd)
    .toString("latin1")
    .split("\r\n")
  const status = Number(statusLine.split(" ")[1])
  const headers = Object.fromEntries(
    lines.map(line => {
      const colon = line.indexOf(":")
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]
    })
  )
  let offset = headEnd + 4
  const done = (body: Buffer) => ({
    response: { status, headers, body },
    length: offset,
  })
  if (method === "HEAD" || status === 304 || status === 204)
    return done(Buffer.alloc(0))

  if (headers["transfer-encoding"] === "chunked") {
    const chunks: Buffer[] = []
    for (;;) {
      const lineEnd = buffer.indexOf("\r\n", offset)
      if (lineEnd === -1) return undefined
      const size = parseInt(buffer.subarray(offset, lineEnd).toString(), 16)
      const end = lineEnd + 2 + size + 2
      if (buffer.length < end) return undefined
      chunks.push(buffer.subarray(lineEnd + 2, end - 2))
      offset = end
      if (size === 0) return done(Buffer.concat(chunks))
    }
  }

  const size = Number(headers["content-length"] ?? 0)
  if (buffer.length < offset + size) return undefined
  const body = buffer.subarray(offset, offset + size)
  offset += size
  return done(body)
}

const openConnection = async (app: Container) => {
  const socket = net.connect(app.hostPort, "127.0.0.1")
  let buffer: Buffer = Buffer.alloc(0)
  let changed = Promise.withResolvers<void>()
  let closed = false
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    changed.resolve()
  })
  socket.on("close", () => {
    closed = true
    changed.resolve()
  })
  const connected = Promise.withResolvers<void>()
  socket.once("connect", () => connected.resolve())
  socket.on("error", error => {
    closed = true
    connected.reject(error)
    changed.resolve()
  })
  await connected.promise
  const ended = Promise.withResolvers<void>()
  socket.once("close", () => ended.resolve())

  const send = async ({
    method = "GET",
    target,
    headers = {},
    body = "",
  }: RawRequest): Promise<RawResponse> => {
    const all = {
      host: "127.0.0.1",
      ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}),
      ...headers,
    }
    const head = Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`)
    socket.write(`${method} ${target} HTTP/1.1\r\n${head.join("")}\r\n${body}`)
    for (;;) {
      const parsed = parseResponse(buffer, method)
      if (parsed) {
        buffer = buffer.subarray(parsed.length)
        return parsed.response
      }
      if (closed) throw new Error(`connection closed on ${method} ${target}`)
      // oxlint-disable-next-line eslint/no-await-in-loop
      await changed.promise
      changed = Promise.withResolvers<void>()
    }
  }

  /** `closed` settles when either side has closed the connection. */
  return { send, closed: ended.promise, close: () => socket.destroy() }
}

const rawRequest = async (
  app: Container,
  request: RawRequest
): Promise<RawResponse> => {
  const connection = await openConnection(app)
  try {
    return await connection.send(request)
  } finally {
    connection.close()
  }
}

/**
 * Asks for `target`, reads nothing for `stallMs`, then reads to the end.
 * Resolves to the number of bytes received, headers included.
 */
const stalledDownload = async (
  app: Container,
  target: string,
  stallMs: number
): Promise<number> => {
  const socket = net.connect(app.hostPort, "127.0.0.1")
  const closed = Promise.withResolvers<void>()
  let received = 0
  socket.on("data", (chunk: Buffer) => (received += chunk.length))
  // A reset is one way the server may drop the client.
  socket.on("error", () => {})
  socket.once("close", () => closed.resolve())
  socket.write(`GET ${target} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`)
  socket.pause()
  // A real delay: the clock that times the stall out is the container's.
  await Bun.sleep(stallMs)
  socket.resume()
  await closed.promise
  return received
}

// ---------------------------------------------------------------------------
// Output inspection.

const inspect = async (bytes: ArrayBuffer | Uint8Array) => {
  const input = Buffer.from(bytes as ArrayBuffer)
  const meta = await sharp(input, { animated: true }).metadata()
  const { data, info } = await sharp(input)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true })
  const pixel = (x: number, y: number): number[] => {
    const at = (y * info.width + x) * info.channels
    return [...data.subarray(at, at + 3)]
  }
  const nearest = (rgb: number[]): Color => {
    const distance = (color: Color) =>
      QUADRANTS[color].reduce<number>(
        (sum, c, i) => sum + Math.abs(c - rgb[i]!),
        0
      )
    return (Object.keys(QUADRANTS) as Color[]).reduce((best, color) =>
      distance(color) < distance(best) ? color : best
    )
  }
  const { width, height } = info
  return {
    format: meta.format,
    compression: meta.compression,
    width,
    height,
    frames: meta.pages ?? 1,
    pixel,
    /** Quadrant colors as [top-left, top-right, bottom-left, bottom-right]. */
    corners: (): Color[] =>
      [
        [2, 2],
        [width - 3, 2],
        [2, height - 3],
        [width - 3, height - 3],
      ].map(([x, y]) => nearest(pixel(x!, y!))),
  }
}

export {
  PRIVATE_CIDRS,
  cleanup,
  createNetwork,
  createVolume,
  detail,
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
}
export type { Container, Origin, RunOptions }
