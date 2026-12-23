import { describe, expect, it } from "bun:test"
import { formatBRL, toCents } from "./money"

describe("toCents", () => {
  it("converts reais to integer cents", () => {
    expect(toCents(45)).toBe(4500)
    expect(toCents(0.1 + 0.2)).toBe(30)
    expect(toCents(12.345)).toBe(1235)
    expect(toCents(2.675)).toBe(268)
    expect(toCents(1.005)).toBe(101)
  })

  it("reads missing, zero, negative and non-finite prices as unpriced", () => {
    for (const value of [0, -1, null, undefined, NaN, Infinity])
      expect(toCents(value)).toBeNull()
  })
})

describe("formatBRL", () => {
  it("formats cents with a plain space, so the text survives WhatsApp", () => {
    expect(formatBRL(4500)).toBe("R$ 45,00")
    expect(formatBRL(123456)).toBe("R$ 1.234,56")
  })
})
