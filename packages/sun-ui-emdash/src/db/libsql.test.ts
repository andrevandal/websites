import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createDialect } from "./libsql.ts"

const keys = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"] as const
const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))

beforeEach(() => {
  for (const k of keys) delete process.env[k]
})

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe("libsql createDialect", () => {
  test("adapter allows multiple connections so Kysely builds no ConnectionMutex", () => {
    process.env.TURSO_DATABASE_URL = "libsql://x.turso.io"
    const adapter = createDialect().createAdapter()

    expect(adapter.supportsMultipleConnections).toBe(true)
    expect(adapter.supportsReturning).toBe(true)
  })

  test("throws when TURSO_DATABASE_URL is unset", () => {
    expect(() => createDialect()).toThrow("TURSO_DATABASE_URL is not set")
  })
})
