import { createDialect as createLibsqlDialect } from "emdash/db/libsql"

// EmDash serializes adapter config into the build. Reading Turso settings here,
// at request time, keeps the auth token out of the bundle: on Workers,
// `nodejs_compat_populate_process_env` fills process.env from vars and secrets.
const createDialect = (): ReturnType<typeof createLibsqlDialect> => {
  const url = process.env.TURSO_DATABASE_URL
  if (!url) throw new Error("TURSO_DATABASE_URL is not set")
  const base = createLibsqlDialect({
    url,
    authToken: process.env.TURSO_AUTH_TOKEN,
  })
  return {
    createDriver: () => base.createDriver(),
    createQueryCompiler: () => base.createQueryCompiler(),
    createIntrospector: db => base.createIntrospector(db),
    // shortcut: remote Turso over HTTP needs no single-connection mutex, and its lock promise outlives the request that created it.
    createAdapter: () =>
      Object.create(base.createAdapter(), {
        supportsMultipleConnections: { value: true },
      }),
  }
}

export { createDialect }
