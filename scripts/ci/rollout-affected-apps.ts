import { readFileSync } from "node:fs"
import { v } from "../utils/schemas"

// Moon project selection ignores workspace-level task inputs, so a change to
// the root code the rollout command runs must enqueue every CMS site
// explicitly. Keep this list in sync with the root-script inputs of the
// "build" task in every CMS site's moon.yml file.
const ROLLOUT_SCRIPTS: Record<string, true> = {
  "scripts/cms-rollout.ts": true,
  "scripts/cms-rollout-data.ts": true,
  "scripts/cms-rollout-backup.ts": true,
  "scripts/deploy.ts": true,
  "scripts/seed-content.ts": true,
  "scripts/utils/schemas.ts": true,
}
const ROLLOUT_APPS = ["brunabraz", "kapitaldosdoces", "pedrohenridesign"]

const AppsSchema = v.array(v.string())
const ChangedFilesSchema = v.object({ files: v.array(v.string()) })

const includeRolloutApps = (
  apps: string[],
  changedFiles: string[]
): string[] => {
  if (!changedFiles.some(file => ROLLOUT_SCRIPTS[file] === true)) return apps
  return [...new Set([...apps, ...ROLLOUT_APPS])]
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
