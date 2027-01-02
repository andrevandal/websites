// oxlint-disable import/no-nodejs-modules, eslint/no-await-in-loop
// Measures an images service container and prints one JSON object.
//
//   bun apps/images/contract/bench.ts images-v1
import path from "node:path"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import {
  cleanup,
  detail,
  docker,
  inspect,
  makeTempDir,
  poll,
  removeContainer,
  startApp,
} from "./harness"
import type { Container } from "./harness"

const COLD_STARTS = 3
const TRANSFORM_QUALITIES = [78, 79, 80]
// v1 turns f_avif into webp; other qualities keep it off the webp cache keys.
const AVIF_QUALITIES = [81, 82, 83]

const median = (values: number[]): number =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

const round = (value: number): number => Math.round(value * 100) / 100

const UNITS: Record<string, number> = {
  B: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
}

/** Follows `docker stats` and keeps the last and highest memory sample. */
const watchMemory = (name: string) => {
  const proc = Bun.spawn(
    ["docker", "stats", "--format", "{{.MemUsage}}", name],
    { stdout: "pipe", stderr: "ignore" }
  )
  const memory = { current: 0, peak: 0 }
  const done = (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout) {
      for (const match of decoder
        .decode(chunk)
        .matchAll(/(?<amount>[\d.]+)(?<unit>[KMG]?i?B) \//g)) {
        const { amount, unit } = match.groups!
        memory.current = Math.round(Number(amount) * UNITS[unit!]!)
        memory.peak = Math.max(memory.peak, memory.current)
      }
    }
  })()
  return {
    memory,
    stop: async () => {
      proc.kill()
      await done
    },
  }
}

/** Time from the first (missing) request until the transform is served. */
const transformOnce = async (app: Container, target: string) => {
  const started = performance.now()
  const res = await poll(
    `a transform of ${target}`,
    async () => {
      const got = await fetch(`${app.base}${target}`, {
        redirect: "manual",
        headers: { accept: "image/*" },
      })
      const bytes = await got.arrayBuffer()
      return got.status === 200 &&
        got.headers.get("cache-control") !== "no-store"
        ? bytes
        : undefined
    },
    { intervalMs: 5, timeoutMs: 120_000 }
  )
  return { ms: performance.now() - started, bytes: res }
}

/** Closed loop: `concurrency` clients each send one request at a time. */
const load = async (url: string, concurrency: number, seconds: number) => {
  const latencies: number[] = []
  const started = performance.now()
  const deadline = started + seconds * 1000
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const sent = performance.now()
        const res = await fetch(url)
        await res.arrayBuffer()
        if (res.status !== 200) throw new Error(`${res.status} from ${url}`)
        latencies.push(performance.now() - sent)
      }
    })
  )
  const elapsed = (performance.now() - started) / 1000
  latencies.sort((a, b) => a - b)
  const percentile = (p: number) =>
    round(latencies[Math.floor((latencies.length - 1) * p)]!)
  return {
    requests: latencies.length,
    rps: Math.round(latencies.length / elapsed),
    p50Ms: percentile(0.5),
    p99Ms: percentile(0.99),
  }
}

const bench = async (image: string, seconds: number) => {
  const sizeBytes = Number(
    await docker("image", "inspect", "--format", "{{.Size}}", image)
  )
  const dir = await makeTempDir()
  await detail(1600, 1067, 4)
    .jpeg({ quality: 80 })
    .toFile(path.join(dir, "photo.jpg"))
  const options = {
    image,
    mounts: [`${dir}:/data/images:ro`],
    env: { RATE_LIMIT_MAX: "1000000000", CONSOLA_LEVEL: "1" },
  }

  const coldStarts: number[] = []
  for (let i = 0; i < COLD_STARTS; i += 1) {
    const started = performance.now()
    const app = await startApp("cold", options)
    coldStarts.push(performance.now() - started)
    await removeContainer(app.name)
  }

  const app = await startApp("bench", options)
  const stats = watchMemory(app.name)
  // Let an idle process settle and docker report at least two samples.
  await Bun.sleep(3000)
  const rssIdleBytes = stats.memory.current

  const transformMs: Record<
    string,
    { ms: number; format: string; bytes: number }
  > = {}
  for (const format of ["webp", "jpeg", "png", "avif"]) {
    const samples: number[] = []
    let output = new ArrayBuffer(0)
    for (const quality of format === "avif"
      ? AVIF_QUALITIES
      : TRANSFORM_QUALITIES) {
      const sample = await transformOnce(
        app,
        `/w_800,f_${format},q_${quality}/photo.jpg`
      )
      samples.push(sample.ms)
      output = sample.bytes
    }
    const meta = await inspect(output)
    transformMs[format] = {
      ms: round(median(samples)),
      format: meta.compression === "av1" ? "avif" : meta.format,
      bytes: output.byteLength,
    }
  }

  const hit = `${app.base}/w_800,f_webp,q_80/photo.jpg`
  const c1 = await load(hit, 1, seconds)
  const c50 = await load(hit, 50, seconds)
  await Bun.sleep(1500)
  await stats.stop()

  return {
    image,
    sizeBytes,
    coldStartMs: Math.round(median(coldStarts)),
    rssIdleBytes,
    rssPeakBytes: stats.memory.peak,
    hit: { c1, c50 },
    transformMs,
  }
}

/** Sources far larger than any output, plus one small photo. All generated here. */
const heavyFixtures = async (dir: string): Promise<void> => {
  // One at a time: the raw pixels of a 48 MP fixture alone are 144 MB.
  await detail(6000, 4000, 6)
    .jpeg({ quality: 85 })
    .toFile(path.join(dir, "24mp.jpg"))
  await detail(8000, 6000, 6)
    .jpeg({ quality: 85 })
    .toFile(path.join(dir, "48mp.jpg"))
  await detail(6000, 4000, 2).png().toFile(path.join(dir, "24mp.png"))
  await detail(4000, 3000, 6)
    .jpeg({ quality: 85 })
    .toFile(path.join(dir, "12mp.jpg"))
  await detail(800, 533, 6)
    .jpeg({ quality: 85 })
    .toFile(path.join(dir, "small.jpg"))
}

// Every target is a distinct cache key, so each is one transform.
const BIG_JOBS = Array.from({ length: 4 }, (_, i) => [
  `/w_${800 + i},f_webp/24mp.jpg`,
  `/w_${1600 + i},f_jpeg/48mp.jpg`,
  `/w_${1200 + i},f_webp/24mp.png`,
  `/w_${2400 + i},f_jpeg/24mp.jpg`,
  `/w_${800 + i},f_webp/48mp.jpg`,
])
  .flat()
  .concat("/f_avif/12mp.jpg", "/f_avif,q_60/12mp.jpg")
const SMALL_JOBS = Array.from(
  { length: 60 },
  (_, i) => `/w_${200 + i},f_webp/small.jpg`
)
const SMALL_EVERY_MS = 60
const HEAVY_TIMEOUT_MS = 180_000

/**
 * Time from the first request until the transform is served; undefined when it never is.
 * HEAD, so that polling a miss does not download the raw source each time.
 */
const served = async (
  app: Container,
  target: string,
  gaveUp: () => boolean
): Promise<number | undefined> => {
  const started = performance.now()
  while (!gaveUp() && performance.now() - started < HEAVY_TIMEOUT_MS) {
    try {
      const got = await fetch(`${app.base}${target}`, {
        method: "HEAD",
        redirect: "manual",
      })
      if (got.status === 200 && got.headers.get("cache-control") !== "no-store")
        return performance.now() - started
    } catch {
      // A dead container is noticed by the caller.
    }
    await Bun.sleep(25)
  }
  return undefined
}

const percentileOf = (values: number[], p: number): number | null => {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted.length === 0
    ? null
    : Math.round(sorted[Math.floor((sorted.length - 1) * p)]!)
}

/** Many large transforms at once, small ones arriving among them, and cache hits throughout. */
const heavy = async (
  image: string,
  {
    concurrency,
    cpus,
    memory,
  }: Record<"concurrency" | "cpus" | "memory", string>
) => {
  const dir = await makeTempDir()
  await heavyFixtures(dir)
  const app = await startApp("heavy", {
    image,
    mounts: [`${dir}:/data/images:ro`],
    limits: [
      ...(cpus ? [`--cpus=${cpus}`] : []),
      ...(memory ? [`--memory=${memory}`, `--memory-swap=${memory}`] : []),
    ],
    env: {
      RATE_LIMIT_MAX: "1000000000",
      CONSOLA_LEVEL: "1",
      ...(concurrency ? { MAX_CONCURRENT: concurrency } : {}),
    },
  })
  const hit = "/w_100,f_webp/small.jpg"
  await transformOnce(app, hit)

  let dead = false
  const finished = new AbortController()
  const hits: number[] = []
  const probing = (async () => {
    while (!finished.signal.aborted) {
      const sent = performance.now()
      try {
        const res = await fetch(`${app.base}${hit}`)
        await res.arrayBuffer()
        hits.push(performance.now() - sent)
      } catch {
        const state = await docker(
          "inspect",
          "--format",
          "{{.State.Running}}",
          app.name
        )
        dead ||= state !== "true"
      }
      await Bun.sleep(50)
    }
  })()

  const started = performance.now()
  const big = BIG_JOBS.map(target => served(app, target, () => dead))
  const small = SMALL_JOBS.map(async (target, i) => {
    await Bun.sleep(500 + i * SMALL_EVERY_MS)
    return served(app, target, () => dead)
  })
  const bigMs = await Promise.all(big)
  const smallMs = await Promise.all(small)
  const totalMs = Math.round(performance.now() - started)
  finished.abort()
  await probing

  const oomKilled = await docker(
    "inspect",
    "--format",
    "{{.State.OOMKilled}}",
    app.name
  )
  // cgroup v2 keeps the high-water mark, which sampling `docker stats` would miss.
  const peak = dead
    ? undefined
    : await docker("exec", app.name, "cat", "/sys/fs/cgroup/memory.peak")
  const ok = (values: (number | undefined)[]) =>
    values.filter(v => v !== undefined)

  return {
    image,
    concurrency: concurrency || "default",
    cpus,
    memory: memory || "unlimited",
    survived: !dead,
    oomKilled: oomKilled === "true",
    completed: `${ok(bigMs).length + ok(smallMs).length}/${big.length + small.length}`,
    totalMs,
    bigP50Ms: percentileOf(ok(bigMs), 0.5),
    bigMaxMs: percentileOf(ok(bigMs), 1),
    smallP50Ms: percentileOf(ok(smallMs), 0.5),
    smallP95Ms: percentileOf(ok(smallMs), 0.95),
    hitP95Ms: percentileOf(hits, 0.95),
    peakMemoryMiB: peak ? Math.round(Number(peak) / 1024 ** 2) : null,
  }
}

const argv = await yargs(hideBin(process.argv))
  .usage("$0 <image>")
  .command("$0 <image>", "Benchmark an images service container", command =>
    command.positional("image", { type: "string", demandOption: true })
  )
  .option("seconds", {
    type: "number",
    default: 5,
    describe: "Duration of each load measurement",
  })
  .option("heavy", {
    type: "boolean",
    default: false,
    describe:
      "Many large transforms at once instead of the one-by-one measures",
  })
  .option("concurrency", {
    type: "string",
    default: "",
    describe: "MAX_CONCURRENT for --heavy",
  })
  .option("cpus", {
    type: "string",
    default: "4",
    describe: "CPU limit for --heavy",
  })
  .option("memory", {
    type: "string",
    default: "",
    describe: "Memory limit for --heavy",
  })
  .strict()
  .parseAsync()

try {
  const image = String(argv["image"])
  const result = argv.heavy
    ? await heavy(image, argv)
    : await bench(image, argv.seconds)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} finally {
  await cleanup()
}
