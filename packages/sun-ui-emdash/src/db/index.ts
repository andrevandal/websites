import { libsql } from "emdash/db"

// Config-time (Node) entry; kept apart from the Worker dialect in libsql.ts.
const tursoLibsql = (url: string) => ({
  ...libsql({ url }),
  entrypoint: "@vandal-websites/sun-ui-emdash/db/libsql",
  config: {},
})

export { tursoLibsql }
