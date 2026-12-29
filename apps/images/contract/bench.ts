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
  .strict()
  .parseAsync()

try {
  const result = await bench(String(argv["image"]), argv.seconds)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} finally {
  await cleanup()
}
