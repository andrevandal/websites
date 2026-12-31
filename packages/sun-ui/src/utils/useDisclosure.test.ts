import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Window } from "happy-dom"
import { useDisclosure } from "./useDisclosure"

let window: Window
let cleanup: (() => void) | undefined
let changes: boolean[]

const markup = `<header><button id="t" aria-expanded="false">Menu</button><div id="p"><a href="#x">Link</a><span id="inside">Text</span></div></header><main id="outside"></main>`
const panel = () => window.document.querySelector("#p")!
const button = () => window.document.querySelector<HTMLElement>("#t")!
const click = (selector: string) =>
  window.document.querySelector<HTMLElement>(selector)!.click()
const mount = () => {
  cleanup = useDisclosure({
    toggle: "#t",
    panel: "#p",
    onChange: open => changes.push(open),
  })
}

beforeEach(() => {
  window = new Window()
  Object.assign(globalThis, { window, document: window.document })
  window.document.body.innerHTML = markup
  changes = []
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  window.happyDOM.abort()
  Reflect.deleteProperty(globalThis, "window")
  Reflect.deleteProperty(globalThis, "document")
})

describe("useDisclosure", () => {
  it("toggles data-open and aria-expanded with the button", () => {
    mount()
    click("#t")

    expect(panel().hasAttribute("data-open")).toBe(true)
    expect(button().getAttribute("aria-expanded")).toBe("true")

    click("#t")

    expect(panel().hasAttribute("data-open")).toBe(false)
    expect(button().getAttribute("aria-expanded")).toBe("false")
    expect(changes).toEqual([false, true, false])
  })

  it("closes on a link click but not on other panel content", () => {
    mount()
    click("#t")
    click("#inside")

    expect(panel().hasAttribute("data-open")).toBe(true)

    click("a")

    expect(panel().hasAttribute("data-open")).toBe(false)
  })

  it("closes on an outside click once, and ignores outside clicks while closed", () => {
    mount()
    click("#t")
    click("#outside")

    expect(panel().hasAttribute("data-open")).toBe(false)
    expect(changes).toEqual([false, true, false])

    click("#outside")

    expect(changes).toEqual([false, true, false])
  })

  it("closes on Escape, returns focus to the button and ignores other keys", () => {
    mount()
    click("#t")
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter" })
    )

    expect(panel().hasAttribute("data-open")).toBe(true)

    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" })
    )

    expect(panel().hasAttribute("data-open")).toBe(false)
    expect(window.document.activeElement).toBe(button())
  })

  it("ignores Escape while closed and leaves focus alone", () => {
    mount()
    window.document.querySelector<HTMLElement>("#outside")!.tabIndex = 0
    window.document.querySelector<HTMLElement>("#outside")!.focus()
    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" })
    )

    expect(window.document.activeElement?.id).toBe("outside")
    expect(changes).toEqual([false])
  })

  it("closes when the closeWhen media query starts to match", () => {
    window.happyDOM.setViewport({ width: 600, height: 800 })
    cleanup = useDisclosure({
      toggle: "#t",
      panel: "#p",
      closeWhen: "(min-width: 1024px)",
      onChange: open => changes.push(open),
    })
    click("#t")

    expect(panel().hasAttribute("data-open")).toBe(true)

    window.happyDOM.setViewport({ width: 1200, height: 800 })

    expect(panel().hasAttribute("data-open")).toBe(false)
    expect(changes).toEqual([false, true, false])
  })

  it("syncs aria-expanded with a panel that starts open", () => {
    panel().setAttribute("data-open", "")
    mount()

    expect(button().getAttribute("aria-expanded")).toBe("true")
    expect(changes).toEqual([true])
  })

  it("removes every listener on cleanup", () => {
    mount()
    click("#t")
    cleanup?.()
    cleanup = undefined
    const open = () => expect(panel().hasAttribute("data-open")).toBe(true)

    window.document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape" })
    )
    open()
    click("#outside")
    open()
    click("a")
    open()
    click("#t")
    open()

    expect(changes).toEqual([false, true])
  })

  it("is a no-op for missing elements", () => {
    expect(() =>
      useDisclosure({ toggle: "#none", panel: "#nothing" })()
    ).not.toThrow()
  })
})
