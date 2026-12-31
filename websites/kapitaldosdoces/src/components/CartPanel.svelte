<script lang="ts">
  import { onMount, tick } from "svelte"
  import { quintOut } from "svelte/easing"
  import { fade, slide } from "svelte/transition"
  import {
    cartTotal,
    clampPickQty,
    clampQty,
    parseStored,
    reconcile,
  } from "../catalog/cart"
  import type { CartLine } from "../catalog/cart"
  import { formatBRL } from "../catalog/money"
  import type { CatalogProduct } from "../catalog/types"
  import {
    buildOrderMessage,
    whatsappChatUrl,
    whatsappUrl,
  } from "../catalog/whatsapp"

  type Props = { whatsappNumber: string }
  type Tone = "info" | "success" | "error"

  const TONE_CLASS: Record<Tone, string> = {
    info: "bg-brown",
    success: "bg-success",
    error: "bg-danger",
  }

  const STORAGE_KEY = "kapital:cart:v1"

  let { whatsappNumber }: Props = $props()

  let products: ReadonlyMap<string, CatalogProduct> = $state.raw(new Map())
  let lines: CartLine[] = $state([])
  let ready = $state(false)
  let dialog: HTMLDialogElement | undefined = $state()
  let dialogOpen = $state(false)
  let notice = $state("")
  let toast = $state("")
  let toastOpen = $state(false)
  // Changes with every message, so the check and the text play again.
  let toastSeq = $state(0)
  let toastTone: Tone = $state("info")
  let dragX = $state(0)
  let dragStart: number | null = $state(null)
  let fallbackText = $state("")
  let sendButton: HTMLButtonElement | undefined = $state()
  let chatLink: HTMLAnchorElement | undefined = $state()
  let copyFailed = $state(false)
  // The "order is too big for a link" notice. The order is already copied.
  let largeOpen = $state(false)
  let backdropDown = false
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let toastTimer: ReturnType<typeof setTimeout> | undefined

  const total = $derived(cartTotal(lines, products))
  const canSend = $derived(lines.length > 0 && whatsappNumber !== "")
  // One message for both buttons, rebuilt from the cart as it is right now.
  const orderMessage = $derived(buildOrderMessage(lines, products))
  const order = $derived(whatsappUrl(whatsappNumber, orderMessage))

  const say = (message: string, persist = false, tone: Tone = "info") => {
    notice = message
    clearTimeout(noticeTimer)
    if (!persist) noticeTimer = setTimeout(() => (notice = ""), 3000)
    // The page toast always fades; the panel keeps persistent notices.
    toast = message
    toastTone = tone
    toastSeq += 1
    if (toastOpen) dragX = 0
    toastOpen = true
    clearTimeout(toastTimer)
    // Confirmations stay longer so they are not missed.
    toastTimer = setTimeout(
      () => (toastOpen = false),
      tone === "success" ? 6500 : 4500
    )
  }

  const dismissToast = () => {
    clearTimeout(toastTimer)
    toastOpen = false
    // After the exit has played, put a swiped toast back in place.
    setTimeout(() => {
      if (!toastOpen) dragX = 0
    }, 320)
  }

  const POP_STEPS = [
    { scale: 1, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    { scale: 1.35, offset: 0.4, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    { scale: 1 },
  ]

  // A small pop on the cart count when it changes.
  const bump = (element: Element) => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return
    element.animate(POP_STEPS, { duration: 520 })
  }

  // -1 means "not loaded yet": the first real count does not pop.
  const pop = (node: HTMLElement, value: number) => {
    let previous = value
    return {
      update(next: number) {
        if (previous !== -1 && next !== previous) bump(node)
        previous = next
      },
    }
  }

  // Swipe sideways to dismiss on touch screens; the mouse uses the close button.
  const startDrag = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") dragStart = event.clientX
  }

  const moveDrag = (event: PointerEvent) => {
    if (dragStart !== null) dragX = event.clientX - dragStart
  }

  const endDrag = (event: PointerEvent) => {
    if (dragStart === null) return
    dragStart = null
    const width = (event.currentTarget as HTMLElement).offsetWidth
    if (Math.abs(dragX) < width * 0.3) {
      dragX = 0
      return
    }
    dragX = Math.sign(dragX) * width
    setTimeout(dismissToast, 150)
  }

  const openCart = () => {
    if (dialog?.open) return
    dialog?.showModal()
    dialogOpen = true
  }

  const readStorage = (): string | null => {
    try {
      return localStorage.getItem(STORAGE_KEY)
    } catch {
      return null
    }
  }

  const add = (id: string, qty: number) => {
    const product = products.get(id)
    if (!product) return
    const existing = lines.find(line => line.id === id)
    const added = clampQty(qty)
    if (existing) existing.qty = clampQty(existing.qty + added)
    else lines.push({ id, qty: added })
    say(
      `${added} un de ${product.name} adicionado ao carrinho!`,
      false,
      "success"
    )
  }

  // The box shows what the order will use, even when the typed value clamps
  // back to the current quantity and the state does not change.
  const setQty = (line: CartLine, input: HTMLInputElement) => {
    line.qty = clampQty(input.value)
    input.value = String(line.qty)
  }

  const remove = (id: string) => {
    lines = lines.filter(line => line.id !== id)
  }

  const clear = () => {
    lines = []
    fallbackText = ""
  }

  // The async clipboard API needs a secure page; elsewhere (http on a local
  // network, old browsers) a hidden textarea and execCommand do the copy.
  const writeClipboard = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to the textarea.
    }
    const previous = document.activeElement
    const area = document.createElement("textarea")
    area.value = text
    area.readOnly = true
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0"
    // Inside the open dialog: the rest of the page is inert and cannot focus.
    ;(dialog?.open ? dialog : document.body).append(area)
    area.focus()
    area.setSelectionRange(0, text.length)
    try {
      return document.execCommand("copy")
    } catch {
      return false
    } finally {
      area.remove()
      if (previous instanceof HTMLElement) previous.focus()
    }
  }

  // Too big for a link: the order is copied here, so the only step left for
  // the person is pasting it in the chat.
  const sendLarge = async () => {
    // Started inside the click, which is what lets the browser copy.
    const copiedOk = writeClipboard(orderMessage)
    openCart()
    await tick()
    if (await copiedOk) {
      largeOpen = true
      await tick()
      chatLink?.focus({ preventScroll: true })
      return
    }
    // Show the list so it can be copied by hand.
    copyFailed = true
    fallbackText = orderMessage
    await tick()
    const list = document.querySelector<HTMLTextAreaElement>("#pedido-texto")
    list?.scrollIntoView({ block: "nearest" })
    list?.focus()
  }

  const closeLarge = async () => {
    largeOpen = false
    await tick()
    sendButton?.focus()
  }

  const send = () => {
    fallbackText = ""
    copyFailed = false
    notice = ""
    if (order.tooLong) return sendLarge()
    window.open(order.url, "_blank", "noopener")
  }

  onMount(() => {
    const data = document.querySelector("#catalog-data")?.textContent
    const list: CatalogProduct[] = data ? JSON.parse(data) : []
    products = new Map(list.map(product => [product.id, product]))

    const { lines: kept, removed } = reconcile(
      parseStored(readStorage()),
      products
    )
    lines = kept
    if (removed > 0) {
      say(
        `${removed} item(ns) saíram do catálogo e foram retirados do carrinho.`,
        true
      )
    }
    ready = true

    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest("[data-cart-toggle]")) {
        openCart()
        return
      }
      const button = target?.closest<HTMLElement>("[data-add]")
      if (!button?.dataset.add) return
      const input = document.querySelector<HTMLInputElement>(
        `[data-qty="${CSS.escape(button.dataset.add)}"]`
      )
      const qty = clampPickQty(input?.value)
      if (qty === 0) {
        input?.setAttribute("aria-invalid", "true")
        say("Escolha a quantidade antes de adicionar.", false, "error")
        return
      }
      add(button.dataset.add, qty)
      // Ready for the next pick.
      if (input) input.value = "0"
    }
    document.addEventListener("click", onClick)
    return () => document.removeEventListener("click", onClick)
  })

  // Persist, and mirror the item count into the header button.
  $effect(() => {
    if (!ready) return
    const snapshot = $state.snapshot(lines)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot))
    } catch {
      // Storage unavailable (private mode): the cart lives for this visit only.
    }
    for (const count of document.querySelectorAll("[data-cart-count]")) {
      const next = String(snapshot.length)
      // The first sync only fills the number in; later changes pop.
      const primed = count.hasAttribute("data-primed")
      count.setAttribute("data-primed", "")
      if (count.textContent?.trim() === next) continue
      count.textContent = next
      if (primed) bump(count)
    }
  })
</script>

<!-- Visible toast while the order panel is closed; the panel has its own. -->
<div role="status" aria-live="polite">
  <!-- Always in the page: it eases in and out (see .toast in global.css). -->
  <div
    class="toast {TONE_CLASS[
      toastTone
    ]} fixed inset-x-4 bottom-20 z-50 mx-auto flex max-w-md touch-pan-y items-center gap-3 rounded-2xl px-4 py-3 text-left text-base font-bold text-white shadow-lg sm:bottom-4"
    data-open={toastOpen && !dialogOpen}
    data-dragging={dragStart === null ? undefined : ""}
    style:translate={`${dragX}px 0`}
    onpointerdown={startDrag}
    onpointermove={moveDrag}
    onpointerup={endDrag}
    onpointercancel={endDrag}
  >
    {#key toastSeq}
      {#if toastTone === "success"}
        <!-- White on this circle is 3.5:1, above the 3:1 icons need. -->
        <svg
          class="toast-check size-9 shrink-0 rounded-full bg-white/20 p-1.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path pathLength="1" d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      {/if}
      <span class="toast-text flex-1">{toast}</span>
    {/key}
    <button
      type="button"
      class="-my-1 -mr-2 hidden size-9 shrink-0 place-items-center rounded-full hover:bg-white/20 sm:grid"
      aria-label="Fechar aviso"
      onclick={dismissToast}
    >
      <svg
        class="size-5"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="3"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="M6 6l12 12M18 6L6 18" />
      </svg>
    </button>
  </div>
</div>

{#snippet whatsappIcon()}
  <svg
    class="size-5 shrink-0"
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
  >
    <path
      d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"
    />
  </svg>
{/snippet}

<!-- Phone-only bar: the cart and the send button stay under the thumb. -->
<div
  class="border-brown/15 fixed inset-x-0 bottom-0 z-30 flex gap-2 border-t bg-white px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:hidden"
>
  <button
    type="button"
    class="bg-success hover:bg-success-dark disabled:bg-brown/40 flex h-12 min-w-0 flex-1 items-center justify-center gap-2 rounded-full px-4 text-lg font-bold whitespace-nowrap text-white disabled:cursor-not-allowed"
    disabled={!canSend}
    onclick={send}
  >
    Enviar pedido
    {@render whatsappIcon()}
  </button>
  <button
    type="button"
    class="border-brown flex h-12 items-center gap-2 rounded-full border-2 px-4 text-lg font-bold"
    onclick={openCart}
  >
    <span class="relative">
      <svg
        class="size-6"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.25"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="8" cy="21" r="1" />
        <circle cx="19" cy="21" r="1" />
        <path
          d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"
        />
      </svg>
      <span
        aria-hidden="true"
        use:pop={ready ? lines.length : -1}
        class="bg-orange absolute -top-2 -right-2 grid h-5 min-w-5 place-items-center rounded-full px-1 text-xs font-bold text-white ring-2 ring-white"
      >
        {lines.length}
      </span>
    </span>
    Carrinho
    <span class="sr-only">, {lines.length} itens</span>
  </button>
</div>

<dialog
  bind:this={dialog}
  data-drawer
  onclose={() => {
    dialogOpen = false
    largeOpen = false
  }}
  oncancel={event => {
    // Esc closes the notice first, not the whole cart.
    if (!largeOpen) return
    event.preventDefault()
    closeLarge()
  }}
  aria-labelledby="pedido-titulo"
  onpointerdown={event => (backdropDown = event.target === event.currentTarget)}
  onclick={event => {
    // The panel fills the dialog box, so a click that lands on the dialog
    // itself is on the backdrop. Both press and release must be there, or a
    // text selection dragged out of the panel would close it.
    if (backdropDown && event.target === event.currentTarget) dialog?.close()
  }}
  class="text-brown m-0 mr-0 ml-auto h-dvh max-h-none w-full max-w-md bg-white p-0 backdrop:bg-black/70 sm:max-w-xl"
>
  <div class="flex h-full flex-col">
    <div
      inert={largeOpen}
      class="border-brown/15 flex items-center justify-between border-b px-6 py-3"
    >
      <h2 id="pedido-titulo" class="font-display text-caramel text-3xl">
        Carrinho
      </h2>
      <button
        type="button"
        aria-label="Fechar carrinho"
        class="hover:bg-brown/10 -mr-2 grid size-11 place-items-center rounded-full"
        onclick={() => dialog?.close()}
      >
        <svg
          class="size-6"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>

    <div
      inert={largeOpen}
      class="flex-1 overflow-y-auto overscroll-contain px-6 py-3"
    >
      <!-- The page-level live region is inert while the modal is open, so the
           dialog carries its own, present before its text appears. -->
      <div role="status" aria-live="polite">
        {#if notice}
          <p class="bg-honey/30 mb-3 rounded-lg p-3 text-base font-bold">
            {notice}
          </p>
        {/if}
      </div>

      {#if lines.length === 0}
        <p class="text-lg">
          Seu carrinho está vazio. Escolha produtos no catálogo e toque em
          Adicionar.
        </p>
      {:else}
        <ul class="divide-brown/15 divide-y">
          {#each lines as line (line.id)}
            {@const product = products.get(line.id)}
            {#if product}
              <li
                class="flex gap-3 py-3"
                out:slide|local={{ duration: 360, easing: quintOut }}
              >
                <div
                  class="size-20 shrink-0 self-start overflow-hidden rounded-xl bg-white"
                >
                  {#if product.image}
                    <img
                      src={product.image}
                      alt=""
                      width="80"
                      height="80"
                      loading="lazy"
                      decoding="async"
                      class="size-full object-contain"
                    />
                  {:else}
                    <div
                      class="font-display text-brown/60 grid size-full place-items-center text-sm"
                      aria-hidden="true"
                    >
                      Sem foto
                    </div>
                  {/if}
                </div>
                <div class="min-w-0 flex-1">
                  <p class="truncate text-base leading-tight font-bold">
                    {product.name}
                  </p>
                  <p class="text-sm">
                    {product.brand} -
                    {product.priceCents === null
                      ? "preço a consultar"
                      : `${formatBRL(product.priceCents)} cada`}
                  </p>
                  <div class="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      class="border-brown hover:bg-brown grid size-10 place-items-center rounded-full border-2 hover:text-white"
                      aria-label={`Diminuir ${product.name}`}
                      onclick={() =>
                        line.qty > 1 ? (line.qty -= 1) : remove(line.id)}
                    >
                      <svg
                        class="size-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="3"
                        stroke-linecap="round"
                        aria-hidden="true"
                      >
                        <path d="M5 12h14" />
                      </svg>
                    </button>
                    <input
                      type="number"
                      inputmode="numeric"
                      min="1"
                      max="999"
                      value={line.qty}
                      aria-label={`Quantidade de ${product.name}`}
                      class="border-brown h-10 w-20 [appearance:textfield] rounded-lg border-2 px-2 text-center text-lg [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                      onchange={event => setQty(line, event.currentTarget)}
                    />
                    <button
                      type="button"
                      class="border-brown hover:bg-brown grid size-10 place-items-center rounded-full border-2 hover:text-white"
                      aria-label={`Aumentar ${product.name}`}
                      onclick={() => (line.qty = clampQty(line.qty + 1))}
                    >
                      <svg
                        class="size-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="3"
                        stroke-linecap="round"
                        aria-hidden="true"
                      >
                        <path d="M5 12h14M12 5v14" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="text-danger bg-danger/10 hover:bg-danger/20 ml-auto grid size-10 place-items-center rounded-full"
                      aria-label={`Remover ${product.name}`}
                      onclick={() => remove(line.id)}
                    >
                      <!-- Phosphor "trash" (MIT). -->
                      <svg
                        class="size-5"
                        viewBox="0 0 256 256"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <path
                          d="M216,48H176V40a24,24,0,0,0-24-24H104A24,24,0,0,0,80,40v8H40a8,8,0,0,0,0,16h8V208a16,16,0,0,0,16,16H192a16,16,0,0,0,16-16V64h8a8,8,0,0,0,0-16ZM96,40a8,8,0,0,1,8-8h48a8,8,0,0,1,8,8v8H96Zm96,168H64V64H192ZM112,104v64a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0Zm48,0v64a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0Z"
                        />
                      </svg>
                    </button>
                  </div>
                </div>
              </li>
            {/if}
          {/each}
        </ul>
      {/if}

      {#if fallbackText}
        <label class="mt-4 block text-base font-bold" for="pedido-texto">
          Lista do pedido
        </label>
        <textarea
          id="pedido-texto"
          readonly
          rows="8"
          class="border-brown mt-1 w-full rounded-lg border-2 p-2 text-base"
          value={fallbackText}
          onfocus={event => event.currentTarget.select()}></textarea>
      {/if}
    </div>

    <div class="border-brown/15 border-t px-6 py-4">
      {#if lines.length > 0}
        {#if total.unpriced < lines.length}
          <p class="text-xl font-extrabold">
            Total estimado: {formatBRL(total.totalCents)}
          </p>
        {/if}
        {#if total.unpriced > 0}
          <p class="text-sm">
            {total.unpriced} item(ns) com preço a consultar fora do total.
          </p>
        {/if}
      {/if}
      <p class="mt-1 text-sm">
        A Kapital dos Doces confirma o pedido pelo WhatsApp.
      </p>
      <div class="relative mt-3">
        {#if largeOpen}
          <div
            role="dialog"
            aria-labelledby="grande-titulo"
            aria-describedby="grande-texto"
            class="bubble-in text-brown absolute inset-x-0 bottom-full z-50 mb-3 rounded-2xl bg-white p-4 shadow-xl"
            out:fade={{ duration: 200 }}
          >
            <button
              type="button"
              aria-label="Fechar aviso"
              class="hover:bg-brown/10 absolute top-2 right-2 grid size-9 place-items-center rounded-full"
              onclick={closeLarge}
            >
              <svg
                class="size-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="3"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
            <h3
              id="grande-titulo"
              class="font-display text-caramel pr-8 text-2xl"
            >
              Seu pedido é grande!
            </h3>
            <p id="grande-texto" class="mt-1 text-base">
              Por ter muitos itens, ele não pode ser enviado automaticamente. Já
              copiamos o pedido: <strong>
                é só colar na conversa do WhatsApp
              </strong>.
            </p>
            <a
              bind:this={chatLink}
              href={whatsappChatUrl(whatsappNumber)}
              target="_blank"
              rel="noopener"
              class="bg-success/10 text-success-dark hover:bg-success/20 mt-3 flex min-h-11 items-center justify-center gap-2 rounded-full px-4 py-2 text-lg font-bold transition-[scale,background-color] duration-150 active:scale-[0.96] motion-reduce:active:scale-100"
            >
              {@render whatsappIcon()}
              Abrir WhatsApp
            </a>
          </div>
        {/if}
        <button
          bind:this={sendButton}
          type="button"
          inert={largeOpen}
          class="bg-success hover:bg-success-dark disabled:bg-brown/40 flex h-12 w-full min-w-0 items-center justify-center gap-2 rounded-full px-4 text-lg font-bold whitespace-nowrap text-white disabled:cursor-not-allowed"
          disabled={!canSend}
          onclick={send}
        >
          Enviar pedido
          {@render whatsappIcon()}
        </button>
      </div>
      {#if copyFailed}
        <p role="alert" class="text-danger mt-2 text-sm font-bold">
          Não foi possível copiar sozinho. Copie a lista exibida acima e cole na
          conversa do WhatsApp.
        </p>
        <a
          href={whatsappChatUrl(whatsappNumber)}
          target="_blank"
          rel="noopener"
          class="text-caramel hover:text-brown mt-1 inline-block text-base font-bold underline"
        >
          Abrir WhatsApp
        </a>
      {/if}
      {#if whatsappNumber === ""}
        <p class="mt-2 text-sm font-bold">
          O número do WhatsApp ainda não foi configurado.
        </p>
      {/if}
      {#if lines.length > 0}
        <button
          type="button"
          inert={largeOpen}
          class="text-caramel hover:text-brown mt-3 w-full text-center text-base font-bold underline"
          onclick={clear}
        >
          Limpar carrinho
        </button>
      {/if}
    </div>
  </div>

  {#if largeOpen}
    <!-- Dims everything but the notice; a click closes it. -->
    <button
      type="button"
      tabindex="-1"
      aria-hidden="true"
      class="fixed inset-0 z-40 cursor-default bg-black/70"
      transition:fade={{ duration: 320 }}
      onclick={closeLarge}
    ></button>
  {/if}
</dialog>
