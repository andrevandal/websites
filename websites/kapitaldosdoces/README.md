# kapitaldosdoces

Product catalogue for Kapital dos Doces, a candy distributor. Astro on
Cloudflare Workers with content in [EmDash](https://github.com/emdash-cms/emdash);
the admin lives at `/_emdash/admin`. It is a catalogue, not a shop: visitors
build a list and send it to the company's WhatsApp.

## Provisional values

- Canonical URL `https://kapitaldosdoces.com.br` in `astro.config.js`, and
  the staging host `beta.kapitaldosdoces.com.br` in `cloudflare.config.ts`.
  The customer domain is not defined yet; change both (and add the site to
  `CUSTOM_DOMAINS` in `scripts/deploy.ts` and to the zones in
  `scripts/edge-waf-rules.ts`) when it is.
- `WHATSAPP_NUMBER` (digits with country code) is a public build-time value,
  `5511948731279` (+55 11 94873-1279) by default. Set it in `.env` or in the
  build environment to override; an empty value disables the cart's "Enviar
  pedido" button.

## Content model

Edited in the admin; the code only renders it.

- **Marcas** (`marcas`): `title`, `ordem` (display order). No logo.
- **Produtos** (`produtos`): `title`, `marca` (reference), `imagem`, `preco`
  (BRL, empty shows "Consultar"), `embalagem`, `unidades`, `peso_total_g`,
  `peso_unidade_g` (empty: computed from total and units), `caixa`, `codigo`
  (not unique), `ativo` (false hides the product everywhere).

The `title` is the sweet alone ("Paçocão Caseiro"). The site builds the shown
name from the fields: `Paçocão Caseiro 1,2kg (30un/40g)`, or
`Barra Paçoca 130g (unidade)` when `unidades` is 1. The line under it reads
`Pote de 1,2kg contendo 30 unidades de 40g`. Whatever the fields do not give
shows as `{??}`: fill it in the admin. The seed builder strips weight, count and
packaging from the list's names to make the title.

## Initial products

`seed/seed-produtos.json` holds the 3 brands and 138 products from the
distributor's list, all inactive and without price (the manufacturers'
catalogues carry none). The customer prices and activates them in the admin.
Regenerate it from the list with
`bun seed/build-products-seed.ts <lista-de-produtos.csv> [mediaBase]`; the
packaging rules are at the top of that file. Image URLs are
`https://files.vandal.services/kapitaldosdoces/produtos/<file>`, so the 124
photos must exist there before the seed is applied (an upload is a
publication: ask first). Apply it once per stage with
`bun scripts/deploy.ts seed-content kapitaldosdoces --stage <stage> --seed-path seed/seed-produtos.json`,
dry run first (see `docs/guides/provision-new-site-and-rotate-secrets.md`).

## Demo content

`seed/seed-demo.json` is a small sample catalogue: real brand and product
names, illustrative prices, no photos. `moon run kapitaldosdoces:seed-demo`
loads it locally. PR preview builds (`EMDASH_BUILD_FLAVOR=preview`) bundle it
with the structural seed through `.emdash/seed.json` (see `astro.config.js`),
so a reviewed preview shows a populated catalogue. Staging and production
builds never carry it.

## Develop

```sh
env -u CI moon run kapitaldosdoces:seed
env -u CI moon run kapitaldosdoces:dev
```

See `docs/guides/emdash-local-development.md`.
