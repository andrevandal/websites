<script lang="ts">
  import { onMount } from "svelte"
  import { cartTotal, clampQty, parseStored, reconcile } from "../catalog/cart"
  import type { CartLine } from "../catalog/cart"
  import { formatBRL } from "../catalog/money"
  import type { CatalogProduct } from "../catalog/types"
  import { buildOrderMessage, whatsappUrl } from "../catalog/whatsapp"

  type Props = { whatsappNumber: string }

  const STORAGE_KEY = "kapital:cart:v1"

  let { whatsappNumber }: Props = $props()

  let products: ReadonlyMap<string, CatalogProduct> = $state.raw(new Map())
  let lines: CartLine[] = $state([])
  let ready = $state(false)
  let dialog: HTMLDialogElement | undefined = $state()
  let notice = $state("")
  let fallbackText = $state("")
  let noticeTimer: ReturnType<typeof setTimeout> | undefined

  const total = $derived(cartTotal(lines, products))
  const canSend = $derived(lines.length > 0 && whatsappNumber !== "")

  const say = (message: string, persist = false) => {
    notice = message
    clearTimeout(noticeTimer)
    if (!persist) noticeTimer = setTimeout(() => (notice = ""), 3000)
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
    if (existing) existing.qty = clampQty(existing.qty + qty)
    else lines.push({ id, qty: clampQty(qty) })
    say(`${product.name} adicionado ao pedido.`)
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

  const send = async () => {
    fallbackText = ""
    notice = ""
    const message = buildOrderMessage(lines, products)
    const { url, tooLong } = whatsappUrl(whatsappNumber, message)
    if (tooLong) {
      // The link cannot carry this much text: hand it over by clipboard.
      try {
        await navigator.clipboard.writeText(message)
        fallbackText = ""
        say(
          "Pedido grande: copiamos a lista. Cole na conversa do WhatsApp.",
          true
        )
      } catch {
        fallbackText = message
        say("Pedido grande: copie a lista abaixo e cole no WhatsApp.", true)
      }
    }
    window.open(url, "_blank", "noopener")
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
        `${removed} item(ns) saíram do catálogo e foram retirados do pedido.`,
        true
      )
    }
    ready = true

    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest("[data-cart-toggle]")) {
        dialog?.showModal()
        return
      }
      const button = target?.closest<HTMLElement>("[data-add]")
      if (!button?.dataset.add) return
      const input = document.querySelector<HTMLInputElement>(
        `[data-qty="${CSS.escape(button.dataset.add)}"]`
      )
      add(button.dataset.add, clampQty(input?.value))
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
    for (const count of document.querySelectorAll("[data-cart-count]"))
      count.textContent = String(snapshot.length)
  })
</script>

<div class="sr-only" role="status" aria-live="polite">{notice}</div>

<dialog
  bind:this={dialog}
  aria-labelledby="pedido-titulo"
  class="text-brown backdrop:bg-brown/60 m-0 mr-0 ml-auto h-dvh max-h-none w-full max-w-md bg-white p-0"
>
  <div class="flex h-full flex-col">
    <div
      class="border-brown/15 flex items-center justify-between border-b px-4 py-3"
    >
      <h2 id="pedido-titulo" class="font-display text-caramel text-3xl">
        Meu pedido
      </h2>
      <button
        type="button"
        class="rounded-full px-4 py-2 text-lg font-bold underline"
        onclick={() => dialog?.close()}
      >
        Fechar
      </button>
    </div>

    <div class="flex-1 overflow-y-auto px-4 py-3">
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
          Seu pedido está vazio. Escolha produtos no catálogo e toque em
          Adicionar.
        </p>
      {:else}
        <ul class="divide-brown/15 divide-y">
          {#each lines as line (line.id)}
            {@const product = products.get(line.id)}
            {#if product}
              <li class="py-3">
                <p class="text-lg font-bold">{product.name}</p>
                <p class="text-sm">
                  {product.brand} -
                  {product.priceCents === null
                    ? "preço a consultar"
                    : `${formatBRL(product.priceCents)} cada`}
                </p>
                <div class="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    class="border-brown size-10 rounded-full border-2 text-xl font-bold"
                    aria-label={`Diminuir ${product.name}`}
                    onclick={() =>
                      line.qty > 1 ? (line.qty -= 1) : remove(line.id)}
                  >
                    -
                  </button>
                  <input
                    type="number"
                    inputmode="numeric"
                    min="1"
                    max="999"
                    value={line.qty}
                    aria-label={`Quantidade de ${product.name}`}
                    class="border-brown w-20 rounded-lg border-2 px-2 py-2 text-center text-lg"
                    onchange={event => setQty(line, event.currentTarget)}
                  />
                  <button
                    type="button"
                    class="border-brown size-10 rounded-full border-2 text-xl font-bold"
                    aria-label={`Aumentar ${product.name}`}
                    onclick={() => (line.qty = clampQty(line.qty + 1))}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    class="text-caramel ml-auto text-base font-bold underline"
                    onclick={() => remove(line.id)}
                  >
                    Remover
                  </button>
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

    <div class="border-brown/15 border-t px-4 py-4">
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
        Valores estimados. A Kapital confirma o pedido pelo WhatsApp.
      </p>
      <button
        type="button"
        class="bg-orange hover:bg-caramel disabled:bg-brown/40 mt-3 w-full rounded-full px-5 py-3 text-xl font-bold text-white disabled:cursor-not-allowed"
        disabled={!canSend}
        onclick={send}
      >
        Enviar pedido pelo WhatsApp
      </button>
      {#if whatsappNumber === ""}
        <p class="mt-2 text-sm font-bold">
          O número do WhatsApp ainda não foi configurado.
        </p>
      {/if}
      {#if lines.length > 0}
        <button
          type="button"
          class="text-caramel mt-3 w-full text-center text-base font-bold underline"
          onclick={clear}
        >
          Limpar pedido
        </button>
      {/if}
    </div>
  </div>
</dialog>
