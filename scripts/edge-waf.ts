// Standardizes Cloudflare edge protection per site zone: WAF custom rules plus
// Bot Fight Mode. Dry-run by default; --apply writes; --check exits 1 on drift;
// --validate is offline. Requires a CLOUDFLARE_API_TOKEN scoped to the target
// zones with Zone > Zone > Read, Zone > Zone WAF > Edit and Zone > Bot
// Management > Edit (not Account WAF).
import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { consola } from "consola"

import { cfFetch } from "./utils/cloudflare"
import {
  SITES,
  buildRules,
  planBot,
  planRules,
  validateRules,
} from "./edge-waf-rules"
import type { BotPlan, LiveRule, RulesPlan, Site } from "./edge-waf-rules"

type Api = <T>(path: string, init?: RequestInit) => Promise<T>

type EdgeWafDeps = { api: Api; log: (line: string) => void }

type ZoneState = { rules: LiveRule[]; fightMode: boolean | undefined }

type SitePlan = {
  rules: RulesPlan
  bot: BotPlan
  drift: boolean
}

type RunOptions = {
  sites: string[]
  apply?: boolean
  check?: boolean
  validate?: boolean
}

const PHASE = "http_request_firewall_custom"

// Response-only fields; the API recomputes them.
const READ_ONLY = ["version", "last_updated", "categories"]

const resolveZoneId = async (api: Api, zone: string) => {
  const { result } = await api<{ result: { id: string; name: string }[] }>(
    `/zones?name=${encodeURIComponent(zone)}`
  )
  const found = result.find(z => z.name === zone)

  if (!found) throw new Error(`Zone ${zone} not found for this API token`)

  return found.id
}

const readState = async (api: Api, zoneId: string): Promise<ZoneState> => {
  const entrypoint = await api<{ result: { rules?: LiveRule[] } }>(
    `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`
  ).catch((error: unknown) => {
    // No entrypoint yet means no rules, not a failure.
    if (error instanceof Error && "status" in error && error.status === 404)
      return { result: {} as { rules?: LiveRule[] } }
    throw error
  })
  const bot = await api<{ result: { fight_mode?: boolean } }>(
    `/zones/${zoneId}/bot_management`
  )

  return {
    rules: entrypoint.result.rules ?? [],
    fightMode: bot.result.fight_mode,
  }
}

const planSite = (site: Site, state: ZoneState): SitePlan => {
  const rules = planRules(buildRules(site), state.rules)
  const bot = planBot(state.fightMode)

  return { rules, bot, drift: rules.drift || bot.drift }
}

const symbols = { create: "+", update: "~", delete: "-", unchanged: "=" }

const printPlan = (name: string, plan: SitePlan, log: EdgeWafDeps["log"]) => {
  log(`${name}:`)
  for (const { ref, op, fields } of plan.rules.changes) {
    log(
      `  ${symbols[op]} ${op.padEnd(9)} ${ref}${fields ? ` (${fields.join(", ")})` : ""}`
    )
  }
  log(
    `  ${plan.bot.drift ? "~" : "="} fight_mode ${String(plan.bot.before)} -> ${plan.bot.after}`
  )
}

const syncSite = async (
  name: string,
  { apply }: { apply: boolean },
  { api, log }: EdgeWafDeps
) => {
  const site = SITES[name]!
  const zoneId = await resolveZoneId(api, site.zone)
  const plan = planSite(site, await readState(api, zoneId))

  printPlan(name, plan, log)
  if (!apply || !plan.drift) return plan.drift

  if (plan.rules.drift) {
    await api(`/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`, {
      method: "PUT",
      body: JSON.stringify({
        name: "default",
        description: "Managed by edge-waf",
        rules: plan.rules.merged.map(rule =>
          Object.fromEntries(
            Object.entries(rule).filter(([key]) => !READ_ONLY.includes(key))
          )
        ),
      }),
    })
  }
  if (plan.bot.drift) {
    await api(`/zones/${zoneId}/bot_management`, {
      method: "PUT",
      body: JSON.stringify({ fight_mode: true }),
    })
  }

  if (planSite(site, await readState(api, zoneId)).drift)
    throw new Error(`${name}: live state still differs after apply`)
  log(`  applied ${name}`)

  return false
}

// Returns the exit code; 2 (real errors) is the caller's job via a thrown error.
const run = async (options: RunOptions, deps: EdgeWafDeps) => {
  // Offline guard first: an invalid generator never reaches the network.
  for (const name of options.sites) {
    const rules = buildRules(SITES[name]!)

    validateRules(rules)
    if (options.validate) {
      deps.log(
        `${name}: ${rules.length} rules ok (longest expression ${Math.max(...rules.map(r => r.expression.length))} chars)`
      )
    }
  }
  if (options.validate) return 0

  const apply = options.apply === true && options.check !== true
  let drift = false

  for (const name of options.sites)
    // oxlint-disable-next-line eslint/no-await-in-loop -- sites are synced one at a time for readable output and a clean stop on error
    drift = (await syncSite(name, { apply }, deps)) || drift

  return options.check && drift ? 1 : 0
}

if (import.meta.main) {
  const names = Object.keys(SITES)
  const args = await yargs(hideBin(process.argv))
    .scriptName("edge-waf")
    .option("site", {
      type: "string",
      array: true,
      choices: names,
      describe: "Site to sync (repeatable); default is all configured sites",
    })
    .option("all", { type: "boolean", describe: "All configured sites" })
    .option("apply", {
      type: "boolean",
      describe: "Write rules and Bot Fight Mode (default is a dry-run)",
    })
    .option("check", {
      type: "boolean",
      describe: "Dry-run that exits 1 when live state differs (CI)",
    })
    .option("validate", {
      type: "boolean",
      describe:
        "Offline: generate rules and assert plan limits; needs no token",
    })
    .conflicts("site", "all")
    .conflicts("apply", ["check", "validate"])
    .conflicts("check", "validate")
    .strict()
    .parseAsync()

  try {
    process.exit(
      await run(
        {
          sites: args.site ?? names,
          apply: args.apply,
          check: args.check,
          validate: args.validate,
        },
        { api: cfFetch, log: line => consola.log(line) }
      )
    )
  } catch (err) {
    consola.error((err as Error).message)
    process.exit(2)
  }
}

export { run }
export type { Api, EdgeWafDeps }
