import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execa } from "execa"

type Step = {
  id?: string
  run?: string
  uses?: string
  with?: Record<string, string>
}
type Workflow = {
  jobs: Record<
    string,
    { steps?: Step[]; strategy?: { matrix: { include: string } } }
  >
}

const workflow = Bun.YAML.parse(
  await readFile(
    join(import.meta.dir, "..", ".github/workflows/release.yml"),
    "utf8"
  )
) as Workflow

const SHA_A = "a".repeat(40) // the commit whose push triggered the run
const SHA_B = "b".repeat(40) // the commit release-please actually tagged
const SHA_C = "c".repeat(40)

// Runs release.yml's real "Compute released websites" step against the given
// release-please step outputs; resolves to the `released` job output.
const plan = async (outputs: Record<string, string>) => {
  const step = Object.values(workflow.jobs)
    .flatMap(job => job.steps ?? [])
    .find(candidate => candidate.id === "websites")
  const dir = await mkdtemp(join(tmpdir(), "release-workflow-"))
  try {
    const output = join(dir, "github-output")
    await writeFile(output, "")
    await execa("bash", ["-e", "-o", "pipefail", "-c", step?.run ?? ""], {
      env: { GITHUB_OUTPUT: output, RELEASE_OUTPUTS: JSON.stringify(outputs) },
    })
    const released = (await readFile(output, "utf8")).match(
      /^released=(?<json>.*)$/m
    )
    return JSON.parse(released?.groups?.["json"] ?? "null") as {
      target: string
      sha: string
    }[]
  } finally {
    await rm(dir, { recursive: true })
  }
}

describe("release.yml released websites plan", () => {
  test("pins each site to the commit release-please tagged, not the trigger", async () => {
    // The run was triggered by SHA_A (github.sha); release-please tagged SHA_B.
    expect(
      await plan({
        "apps/images--release_created": "true",
        "websites/pedrohenridesign--release_created": "true",
        "websites/pedrohenridesign--sha": SHA_B,
      })
    ).toEqual([{ target: "pedrohenridesign", sha: SHA_B }])
  })

  test("keeps a separate SHA per released site", async () => {
    expect(
      await plan({
        "websites/brunabraz--release_created": "true",
        "websites/brunabraz--sha": SHA_A,
        "websites/pedrohenridesign--release_created": "true",
        "websites/pedrohenridesign--sha": SHA_B,
        "websites/vandallabs--release_created": "false",
        "websites/vandallabs--sha": SHA_C,
      })
    ).toEqual([
      { target: "brunabraz", sha: SHA_A },
      { target: "pedrohenridesign", sha: SHA_B },
    ])
  })

  test("is empty when nothing was released", async () => {
    expect(await plan({})).toEqual([])
    expect(
      await plan({ "websites/brunabraz--release_created": "false" })
    ).toEqual([])
  })

  test.each([
    ["missing", {}],
    ["empty", { "websites/brunabraz--sha": "" }],
    ["abbreviated", { "websites/brunabraz--sha": "d613fb9" }],
    ["non-hex", { "websites/brunabraz--sha": "g".repeat(40) }],
    ["injected", { "websites/brunabraz--sha": `${SHA_A}; echo pwned` }],
  ])("fails before deploy when a created release SHA is %s", async (_, sha) => {
    await expect(
      plan({ "websites/brunabraz--release_created": "true", ...sha })
    ).rejects.toThrow("no valid commit SHA for brunabraz")
  })

  test("production job checks out and promotes each plan entry's SHA", () => {
    const job = workflow.jobs["deploy-websites-production"]

    expect(job?.strategy?.matrix.include).toBe(
      `\${{ fromJson(needs.release.outputs.websites_released) }}`
    )

    const entry = { target: "pedrohenridesign", sha: SHA_B }
    const resolve = (value: string | undefined) =>
      value?.replaceAll(
        /\$\{\{ matrix\.(?<key>target|sha) \}\}/g,
        (_match, key: "target" | "sha") => entry[key]
      )
    const checkout = job?.steps?.find(step =>
      step.uses?.startsWith("actions/checkout@")
    )
    const promote = job?.steps?.find(
      step => step.uses === "./.github/actions/promote"
    )

    expect(resolve(checkout?.with?.["ref"])).toBe(SHA_B)
    expect(resolve(promote?.with?.["sha"])).toBe(SHA_B)
    expect(resolve(promote?.with?.["target"])).toBe("pedrohenridesign")
  })
})
