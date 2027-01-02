import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { includeRolloutApps } from "./rollout-affected-apps"

const scriptPath = resolve(import.meta.dirname, "rollout-affected-apps.ts")

const runCli = (apps: string, stdin: string) =>
  Bun.spawnSync([process.execPath, scriptPath, apps], {
    stdin: Buffer.from(stdin),
  })

test.each([
  "scripts/cms-rollout.ts",
  "scripts/cms-rollout-data.ts",
  "scripts/cms-rollout-backup.ts",
  "scripts/deploy.ts",
  "scripts/seed-content.ts",
  "scripts/utils/schemas.ts",
])("a change to %s enqueues both CMS sites", file => {
  expect(includeRolloutApps(["vandallabs"], [file])).toEqual([
    "vandallabs",
    "brunabraz",
    "pedrohenridesign",
  ])
})

test("unrelated scripts and rollout test files add no sites", () => {
  const apps = ["vandallabs"]
  const files = [
    "scripts/cms-rollout.test.ts",
    "scripts/cms-rollout-data.test.ts",
    "scripts/cms-rollout-backup.test.ts",
    "scripts/ci/access-proxy.ts",
    "scripts/cms-rollout.ts.bak",
    "scripts/deploy.test.ts",
    "scripts/seed-extensions.ts",
    "scripts/utils/cloudflare.ts",
  ]

  expect(includeRolloutApps(apps, files)).toBe(apps)
})

test("keeps unrelated and container apps in their existing order", () => {
  expect(
    includeRolloutApps(["images", "vandallabs"], ["scripts/cms-rollout.ts"])
  ).toEqual(["images", "vandallabs", "brunabraz", "pedrohenridesign"])
})

test("a Dockerfile-only change enqueues the image service", () => {
  expect(includeRolloutApps([], ["docker/images.Dockerfile"])).toEqual([
    "images",
  ])
  expect(includeRolloutApps(["images"], ["docker/images.Dockerfile"])).toEqual([
    "images",
  ])
})

test("does not duplicate CMS sites that are already affected", () => {
  expect(
    includeRolloutApps(
      ["pedrohenridesign", "vandallabs", "brunabraz"],
      ["scripts/cms-rollout-data.ts"]
    )
  ).toEqual(["pedrohenridesign", "vandallabs", "brunabraz"])
})

test("a site migration change keeps only its owning site", () => {
  const apps = ["brunabraz"]

  expect(
    includeRolloutApps(apps, [
      "websites/brunabraz/seed/migrations/0002-test.ts",
    ])
  ).toEqual(["brunabraz"])
})

test("CLI prints the affected apps for Moon changed files", () => {
  const result = runCli(
    '["images","vandallabs"]',
    '{"files":["scripts/cms-rollout-data.ts"]}'
  )

  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual([
    "images",
    "vandallabs",
    "brunabraz",
    "pedrohenridesign",
  ])
})

test.each([
  ['{"apps":["vandallabs"]}', '{"files":[]}'],
  ["not json", '{"files":[]}'],
  ['["vandallabs",1]', '{"files":[]}'],
  ['["vandallabs"]', '{"files":"scripts/cms-rollout.ts"}'],
  ['["vandallabs"]', '{"files":[1]}'],
  ['["vandallabs"]', "not json"],
  ['["vandallabs"]', ""],
])("CLI fails closed on malformed input %s / %s", (apps, stdin) => {
  expect(runCli(apps, stdin).exitCode).not.toBe(0)
})
