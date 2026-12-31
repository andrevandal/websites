type DisclosureOptions = {
  /** Selector of the button that opens and closes the panel. */
  toggle: string
  /** Selector of the panel; its `data-open` attribute holds the state. */
  panel: string
  /** Runs after every state change, for site-specific markup (labels, icons). */
  onChange?: (open: boolean) => void
  /**
   * Media query that closes the panel when it starts to match, for a panel that
   * does not exist at that width (for example `"(min-width: 1024px)"` for a
   * mobile menu), so a rotation or resize cannot leave it open and hidden.
   */
  closeWhen?: string
}

/**
 * Wires a toggle button to a panel, normally a `SunCollapse`. It sets
 * `data-open` on the panel and `aria-expanded` on the button. A click on a
 * link inside the panel, a click outside both, or Escape closes it; Escape
 * returns focus to the button. `closeWhen` closes it on a width change.
 * Returns a function that removes the listeners. Missing elements make it a
 * no-op. It does not re-attach after `astro:after-swap`; no site uses the
 * client router.
 */
const useDisclosure = ({
  toggle: toggleSelector,
  panel: panelSelector,
  onChange,
  closeWhen,
}: DisclosureOptions): (() => void) => {
  const toggle = document.querySelector<HTMLElement>(toggleSelector)
  const panel = document.querySelector<HTMLElement>(panelSelector)
  if (!toggle || !panel) return () => {}

  const isOpen = () => panel.hasAttribute("data-open")
  const setOpen = (open: boolean) => {
    panel.toggleAttribute("data-open", open)
    toggle.setAttribute("aria-expanded", String(open))
    onChange?.(open)
  }
  const onToggle = () => setOpen(!isOpen())
  const onPanelClick = (event: MouseEvent) => {
    if ((event.target as Element).closest("a")) setOpen(false)
  }
  const onDocumentClick = (event: MouseEvent) => {
    const target = event.target as Node
    if (isOpen() && !toggle.contains(target) && !panel.contains(target))
      setOpen(false)
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !isOpen()) return
    setOpen(false)
    toggle.focus()
  }

  const media = closeWhen ? window.matchMedia(closeWhen) : undefined
  const onMedia = (event: MediaQueryListEvent) => {
    if (event.matches && isOpen()) setOpen(false)
  }

  setOpen(isOpen())
  media?.addEventListener("change", onMedia)
  toggle.addEventListener("click", onToggle)
  panel.addEventListener("click", onPanelClick)
  document.addEventListener("click", onDocumentClick)
  document.addEventListener("keydown", onKeydown)

  return () => {
    media?.removeEventListener("change", onMedia)
    toggle.removeEventListener("click", onToggle)
    panel.removeEventListener("click", onPanelClick)
    document.removeEventListener("click", onDocumentClick)
    document.removeEventListener("keydown", onKeydown)
  }
}

export { useDisclosure }
export type { DisclosureOptions }
