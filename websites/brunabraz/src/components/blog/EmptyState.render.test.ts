import { expect, test } from "bun:test"
import { experimental_AstroContainer as AstroContainer } from "astro/container"

const container = await AstroContainer.create()

test.each([
  ["Ainda não há publicações por aqui.", "/", "Voltar para o início"],
  [
    "Ainda não há publicações nesta categoria.",
    "/blog",
    "Ver todas as publicações",
  ],
])(
  "renders an empty state with a recovery link: %s",
  async (message, href, label) => {
    // Runtime URL avoids tsc resolving .astro; the preloaded Bun loader compiles it.
    const { default: EmptyState } = await import(
      new URL("./EmptyState.astro", import.meta.url).href
    )
    const html = await container.renderToString(EmptyState, {
      props: { message, href, label },
    })

    expect(html).toContain(message)
    expect(html).toContain(`href="${href}"`)
    expect(html).toContain(label)
  }
)
