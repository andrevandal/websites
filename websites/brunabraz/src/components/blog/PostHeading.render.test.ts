import { describe, expect, it } from "bun:test"
import { experimental_AstroContainer as AstroContainer } from "astro/container"

// A runtime URL keeps tsc from resolving the .astro module; bunfig.toml
// preloads the loader that compiles it.
const { default: PostHeading } = await import(
  new URL("./PostHeading.astro", import.meta.url).href
)
const container = await AstroContainer.create()

const render = (style: string, tocId?: string) =>
  container.renderToString(PostHeading, {
    props: { node: { style, tocId } },
    slots: { default: "Titulo" },
  })

describe("PostHeading", () => {
  it.each([
    ["h1", "h2"],
    ["h2", "h3"],
    ["h3", "h4"],
  ])(
    "renders a source %s as <%s>, never as a body <h1>",
    async (style, tag) => {
      const html = await render(style, "titulo")

      // The test container renders uncompressed, so drop the formatter's
      // line breaks; production builds compress them away.
      expect(html.replace(/\s*\n\s*/g, "").trim()).toBe(
        `<${tag} id="titulo" data-heading="${style}">Titulo</${tag}>`
      )
    }
  )

  it("leaves the id off when the block was not annotated", async () => {
    const html = await render("h2")

    expect(html).not.toContain("id=")
    expect(html).toContain('data-heading="h2"')
  })
})
