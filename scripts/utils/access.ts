import { cfFetch, requireEnv } from "./cloudflare"

// Operator-created Access application that fronts every non-production host.
// Found by name, so the id is never hardcoded.
const STAGING_APP_NAME = "Protect staging websites"

type Destination = {
  type: string
  uri?: string
  worker_id?: string
}

type AccessApp = {
  id: string
  name: string
  destinations?: Destination[]
  policies?: { id: string }[]
  [field: string]: unknown
}

type ListResponse<T> = {
  result: T[]
  result_info?: { page: number; total_pages: number }
}

// The writable fields of a self-hosted application; the PUT replaces the whole
// application, so everything the operator configured is copied back.
const PRESERVED_FIELDS = [
  "type",
  "name",
  "session_duration",
  "app_launcher_visible",
  "allowed_idps",
  "auto_redirect_to_identity",
  "enable_binding_cookie",
  "http_only_cookie_attribute",
  "options_preflight_bypass",
] as const

const accessDenied = (error: unknown): boolean =>
  error instanceof Error &&
  (("status" in error && error.status === 403) ||
    error.message.includes('"code":10000'))

// Names the missing permission; the original error is dropped because the
// request it describes carried the API token.
const accessFetch = async <T>(path: string, init?: RequestInit): Promise<T> => {
  try {
    return await cfFetch<T>(path, init)
  } catch (error) {
    if (!accessDenied(error)) throw error
    // oxlint-disable-next-line eslint/preserve-caught-error -- the cause carries request details
    throw new Error(
      `Cloudflare denied ${init?.method ?? "GET"} ${path}. CLOUDFLARE_API_TOKEN needs the account permission "Access: Apps and Policies Edit" to keep staging behind Access.`
    )
  }
}

const listApps = async (accountId: string): Promise<AccessApp[]> => {
  const apps: AccessApp[] = []
  let page = 1

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- each page depends on the previous page's total_pages
    const res = await accessFetch<ListResponse<AccessApp>>(
      `/accounts/${accountId}/access/apps?page=${page}&per_page=100`
    )

    apps.push(...res.result)
    if (!res.result_info || res.result_info.page >= res.result_info.total_pages)
      break

    page += 1
  }

  return apps
}

const pickStagingApp = (apps: AccessApp[]): AccessApp => {
  const matches = apps.filter(app => app.name === STAGING_APP_NAME)
  const [app] = matches

  if (!app) {
    throw new Error(
      `Access application "${STAGING_APP_NAME}" not found; create it first (docs/guides/provision-new-site-and-rotate-secrets.md).`
    )
  }
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} Access applications are named "${STAGING_APP_NAME}" (${matches.map(match => match.id).join(", ")}); keep one.`
    )
  }

  return app
}

const workerTag = async (
  accountId: string,
  worker: string
): Promise<string> => {
  const res = await cfFetch<{ result: { id: string; tag?: string }[] }>(
    `/accounts/${accountId}/workers/scripts`
  )
  const tag = res.result.find(script => script.id === worker)?.tag

  if (!tag) throw new Error(`Worker "${worker}" not found in the account.`)

  return tag
}

const hasDestination = (destinations: Destination[], wanted: Destination) =>
  destinations.some(
    ({ type, uri, worker_id }) =>
      type === wanted.type &&
      uri === wanted.uri &&
      worker_id === wanted.worker_id
  )

const HOSTNAME = /^[a-z\d-]+(?:\.[a-z\d-]+)+$/

// Idempotent: adds the staging Worker (which also covers its Workers Previews)
// and the site's staging hostname (from its cloudflare.config.ts; absent only
// for a site without a domain) to the staging Access application, and nothing
// else. Destinations it does not own are kept.
const ensureStagingAccess = async ({
  stagingWorker,
  hostname,
}: {
  stagingWorker: string
  hostname?: string | undefined
}): Promise<{ added: Destination[] }> => {
  if (hostname !== undefined && !HOSTNAME.test(hostname))
    throw new Error(`"${hostname}" is not a hostname for the staging site.`)

  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID")
  const apps = await listApps(accountId)
  const app = pickStagingApp(apps)
  const destinations = app.destinations ?? []
  const required: Destination[] = [
    {
      type: "preview_worker",
      worker_id: await workerTag(accountId, stagingWorker),
    },
    ...(hostname ? [{ type: "public", uri: hostname }] : []),
  ]
  // Cloudflare allows a destination in one application only, so one already
  // held by another application counts as protected.
  const added = required.filter(destination => {
    if (hasDestination(destinations, destination)) return false
    const holder = apps.find(
      other =>
        other.id !== app.id &&
        hasDestination(other.destinations ?? [], destination)
    )

    if (holder) {
      console.info(
        `[info] ${destination.type} destination ${destination.uri ?? destination.worker_id} is already protected by Access app "${holder.name}"`
      )
    }

    return !holder
  })

  if (added.length === 0) return { added }

  // shortcut: PUT sends a fixed field list taken from a verified call; a writable field outside it would be dropped on write, switch to read-merge-write of the full app if that happens
  await accessFetch(`/accounts/${accountId}/access/apps/${app.id}`, {
    method: "PUT",
    body: JSON.stringify({
      ...Object.fromEntries(
        PRESERVED_FIELDS.filter(field => field in app).map(field => [
          field,
          app[field],
        ])
      ),
      destinations: [...destinations, ...added],
      policies: (app.policies ?? []).map(({ id }) => ({ id })),
    }),
  })

  return { added }
}

export { ensureStagingAccess, STAGING_APP_NAME }
export type { Destination }
