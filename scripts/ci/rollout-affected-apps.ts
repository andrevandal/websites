import { readFileSync } from "node:fs"
import { v } from "../utils/schemas"

// Moon project selection ignores workspace-level task inputs, so a change to a
// root file an app is built or rolled out from must enqueue that app
// explicitly. Keep this list in sync with the root-script inputs of the
// "build" task in both CMS sites' moon.yml files.
const ROLLOUT_SCRIPTS: Record<string, true> = {
  "scripts/cms-rollout.ts": true,
  "scripts/cms-rollout-data.ts": true,
  "scripts/cms-rollout-backup.ts": true,
  "scripts/deploy.ts": true,
  "scripts/seed-content.ts": true,
  "scripts/utils/schemas.ts": true,
}
const ROLLOUT_APPS = ["brunabraz", "pedrohenridesign"]

const AppsSchema = v.array(v.string())
const ChangedFilesSchema = v.object({ files: v.array(v.string()) })

const includeRolloutApps = (
  apps: string[],
  changedFiles: string[]
): string[] => {
  const added = changedFiles.some(file => ROLLOUT_SCRIPTS[file] === true)
    ? [...ROLLOUT_APPS]
    : []
  if (changedFiles.includes("docker/images.Dockerfile")) added.push("images")
  if (added.length === 0) return apps
  return [...new Set([...apps, ...added])]
}

if (import.meta.main) {
  const apps = v.parse(AppsSchema, JSON.parse(process.argv[2] ?? ""))
  const { files } = v.parse(
    ChangedFilesSchema,
    JSON.parse(readFileSync(0, "utf8"))
  )
  console.log(JSON.stringify(includeRolloutApps(apps, files)))
}

export { includeRolloutApps }
