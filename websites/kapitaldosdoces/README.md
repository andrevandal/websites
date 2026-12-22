# kapitaldosdoces

Product catalogue for Kapital dos Doces, a candy distributor. Astro on
Cloudflare Workers with content in [EmDash](https://github.com/emdash-cms/emdash);
the admin lives at `/_emdash/admin`. It is a catalogue, not a shop: visitors
build a list and send it to the company's WhatsApp.

Design: `docs/superpowers/specs/2026-12-22-kapitaldosdoces-catalogo-design.md`
in the goal worktree (not tracked).

## Provisional values

- Canonical URL `https://kapitaldosdoces.com.br` in `astro.config.js`, and
  the staging host `beta.kapitaldosdoces.com.br` in `cloudflare.config.ts`.
  The customer domain is not defined yet; change both (and add the site to
  `CUSTOM_DOMAINS` in `scripts/deploy.ts` and to the zones in
  `scripts/edge-waf-rules.ts`) when it is.
- `WHATSAPP_NUMBER` (digits with country code, e.g. `5511999999999`) is a
  public build-time value, empty by default: with no number the cart's
  "Enviar pedido" button stays disabled. Set it in `.env` for local work and in
  the build environment for deploys, once the customer supplies the number.

## Content model

Edited in the admin; the code only renders it.

- **Marcas** (`marcas`): `title`, `ordem` (display order). No logo.
- **Produtos** (`produtos`): `title`, `marca` (reference), `imagem`, `preco`
  (BRL, empty shows "Consultar"), `embalagem`, `unidades`, `peso_total_g`,
  `peso_unidade_g` (empty: computed from total and units), `caixa`, `codigo`
  (not unique), `ativo` (false hides the product everywhere).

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
