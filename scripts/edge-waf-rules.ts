// Desired Cloudflare edge protection per site zone, kept as data. Expressions
// are generated from the same condition trees `wouldMatch` evaluates, so tests
// can prove behavior instead of pinning pasted strings. Free-plan constraints:
// no regex `matches` operator, at most 5 custom rules, expression <= 4096 chars.

type Cond =
  | { contains: string }
  | { startsWith: string }
  | { extensionIn: string[] }
  | { pathIn: string[] }
  | { not: Cond }
  | { and: Cond[] }
  | { or: Cond[] }

type RuleAction = "block" | "managed_challenge"

type RuleSpec = {
  ref: string
  action: RuleAction
  description: string
  when: Cond
}

type Rule = {
  ref: string
  action: RuleAction
  description: string
  expression: string
  enabled: boolean
}

// What the Cloudflare API returns: our fields plus server-owned ones (id, version, ...).
type LiveRule = Partial<Omit<Rule, "action">> & {
  action?: string
  id?: string
  [key: string]: unknown
}

type Site = {
  zone: string
  // Path prefixes the secret-extension rule never blocks (CMS and build assets).
  allowPrefixes: string[]
}

type RuleChange = {
  ref: string
  op: "create" | "update" | "delete" | "unchanged"
  fields?: string[]
}

type RulesPlan = {
  changes: RuleChange[]
  // Entrypoint rules to PUT: live order kept, unmanaged rules untouched.
  merged: LiveRule[]
  drift: boolean
}

type BotPlan = { before: boolean | undefined; after: true; drift: boolean }

const MANAGED_PREFIX = "waf-"
const MAX_RULES = 5
const MAX_EXPRESSION_LENGTH = 4096

const WELL_KNOWN = "/.well-known/"

const SECRET_EXTENSIONS = [
  "php",
  "asp",
  "aspx",
  "jsp",
  "cgi",
  "sql",
  "bak",
  "old",
  "tfvars",
  "pem",
  "key",
  "json",
  "yml",
  "yaml",
  "ini",
  "conf",
  "cfg",
  "log",
  "zip",
  "tar",
  "gz",
  "tgz",
]

const PROBE_PREFIXES = [
  "//",
  "/actuator",
  "/server-status",
  "/server-info",
  "/server/info",
  "/telescope",
  "/_profiler",
  "/_debugbar",
  "/debug",
  "/frontend/web/debug",
  "/horizon",
  "/graphql",
  "/api/gql",
  "/api/graphql",
  "/wp-",
  "/wordpress",
  "/xmlrpc",
  "/phpmyadmin",
  "/cgi-bin",
  "/@vite",
  "/v2/keys",
  "/configprops",
  "/service-discovery",
]

const PROBE_PATHS = [
  "/env",
  "/status",
  "/metrics",
  "/backup",
  "/configs",
  "/_config",
  "/Dockerfile",
  "/Pipfile",
  "/Rakefile",
  "/Rexfile",
  "/DEADJOE",
  "/id_rsa",
]

const EMDASH_ALLOW_PREFIXES = ["/_emdash/", "/_astro/"]

// Zone names only; zone ids are resolved at run time. Both sites are EmDash on
// Astro, hence the shared allow list. pedrohenridesign's zone is its production
// custom domain from scripts/deploy.ts.
const SITES: Record<string, Site> = {
  brunabraz: {
    zone: "brunabraz.com.br",
    allowPrefixes: EMDASH_ALLOW_PREFIXES,
  },
  pedrohenridesign: {
    zone: "pedrohenridesign.com.br",
    allowPrefixes: EMDASH_ALLOW_PREFIXES,
  },
}

const quoteAll = (values: string[]) => values.map(v => `"${v}"`).join(" ")

const render = (cond: Cond): string => {
  if ("contains" in cond)
    return `http.request.uri.path contains "${cond.contains}"`
  if ("startsWith" in cond)
    return `starts_with(http.request.uri.path, "${cond.startsWith}")`
  if ("extensionIn" in cond)
    return `http.request.uri.path.extension in {${quoteAll(cond.extensionIn)}}`
  if ("pathIn" in cond)
    return `http.request.uri.path in {${quoteAll(cond.pathIn)}}`
  if ("not" in cond) return `not ${render(cond.not)}`
  if ("and" in cond) return `(${cond.and.map(render).join(" and ")})`

  return `(${cond.or.map(render).join(" or ")})`
}

// Mirrors Cloudflare's http.request.uri.path.extension: lowercased text after
// the last dot of the last segment; a lone leading dot is no extension.
const pathExtension = (path: string) => {
  const segment = path.slice(path.lastIndexOf("/") + 1)
  const dot = segment.lastIndexOf(".")

  return dot <= 0 ? "" : segment.slice(dot + 1).toLowerCase()
}

const evaluate = (cond: Cond, path: string): boolean => {
  if ("contains" in cond) return path.includes(cond.contains)
  if ("startsWith" in cond) return path.startsWith(cond.startsWith)
  if ("extensionIn" in cond)
    return cond.extensionIn.includes(pathExtension(path))
  if ("pathIn" in cond) return cond.pathIn.includes(path)
  if ("not" in cond) return !evaluate(cond.not, path)
  if ("and" in cond) return cond.and.every(c => evaluate(c, path))

  return cond.or.some(c => evaluate(c, path))
}

const ruleSpecs = (site: Site): RuleSpec[] => [
  {
    ref: "waf-dotfile-probes",
    action: "block",
    description: "Block dotfile and VCS probes",
    when: {
      and: [{ contains: "/." }, { not: { startsWith: WELL_KNOWN } }],
    },
  },
  {
    ref: "waf-secret-extensions",
    action: "block",
    description: "Block secret and config file extensions",
    when: {
      and: [
        { extensionIn: SECRET_EXTENSIONS },
        ...site.allowPrefixes.map(p => ({ not: { startsWith: p } })),
      ],
    },
  },
  {
    ref: "waf-infra-probes",
    action: "managed_challenge",
    description: "Challenge framework and infra probe paths",
    when: {
      or: [
        ...PROBE_PREFIXES.map(p => ({ startsWith: p })),
        { pathIn: PROBE_PATHS },
      ],
    },
  },
]

const buildRules = (site: Site): Rule[] =>
  ruleSpecs(site).map(({ ref, action, description, when }) => ({
    ref,
    action,
    description,
    expression: render(when),
    enabled: true,
  }))

// No rule depends on the HTTP method, so the matcher takes the path only.
const wouldMatch = (spec: RuleSpec, path: string) => evaluate(spec.when, path)

// Local checks of the Free-plan limits; Cloudflare has no expression-validation endpoint.
const validateRules = (rules: Rule[]) => {
  if (rules.length > MAX_RULES) {
    throw new Error(
      `${rules.length} rules exceed the ${MAX_RULES}-rule plan cap`
    )
  }

  for (const { ref, expression } of rules) {
    if (!ref.startsWith(MANAGED_PREFIX))
      throw new Error(`Rule ref ${ref} must start with ${MANAGED_PREFIX}`)
    if (expression.length > MAX_EXPRESSION_LENGTH) {
      throw new Error(
        `${ref}: expression is ${expression.length} chars, max ${MAX_EXPRESSION_LENGTH}`
      )
    }
    if (/\bmatches\b|~/.test(expression)) {
      throw new Error(
        `${ref}: regex operators are not available on the Free plan`
      )
    }
  }
}

const isManaged = (rule: LiveRule) =>
  rule.ref?.startsWith(MANAGED_PREFIX) ?? false

const COMPARED = ["action", "expression", "description", "enabled"] as const

// Plain PUT of the entrypoint replaces every rule, so unmanaged live rules are
// carried over in place; managed rules update in place, new ones append.
const planRules = (desired: Rule[], live: LiveRule[]): RulesPlan => {
  const wanted = new Map(desired.map(r => [r.ref, r]))
  const seen = new Set<string>()
  const changes: RuleChange[] = []
  const merged: LiveRule[] = []

  for (const rule of live) {
    const want = isManaged(rule) ? wanted.get(rule.ref!) : undefined

    if (!isManaged(rule)) merged.push(rule)
    else if (!want) changes.push({ ref: rule.ref!, op: "delete" })
    else {
      seen.add(want.ref)
      const fields = COMPARED.filter(f => rule[f] !== want[f])

      changes.push({
        ref: want.ref,
        op: fields.length > 0 ? "update" : "unchanged",
        ...(fields.length > 0 && { fields }),
      })
      merged.push(rule.id ? { id: rule.id, ...want } : want)
    }
  }

  for (const want of desired) {
    if (seen.has(want.ref)) continue
    changes.push({ ref: want.ref, op: "create" })
    merged.push(want)
  }

  if (merged.length > MAX_RULES) {
    throw new Error(
      `Resulting entrypoint has ${merged.length} rules, over the ${MAX_RULES}-rule plan cap`
    )
  }

  return { changes, merged, drift: changes.some(c => c.op !== "unchanged") }
}

const planBot = (live: boolean | undefined): BotPlan => ({
  before: live,
  after: true,
  drift: live !== true,
})

export {
  MANAGED_PREFIX,
  MAX_EXPRESSION_LENGTH,
  MAX_RULES,
  SITES,
  buildRules,
  planBot,
  planRules,
  ruleSpecs,
  validateRules,
  wouldMatch,
}
export type { BotPlan, LiveRule, Rule, RuleChange, RuleSpec, RulesPlan, Site }
