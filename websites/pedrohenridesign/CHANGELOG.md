# Changelog

## [0.4.0](https://github.com/andrevandal/websites/compare/pedrohenridesign-v0.3.0...pedrohenridesign-v0.4.0) (2026-12-04)


### Features

* **assets:** serve site assets from bucket URLs without static-site secrets ([d891465](https://github.com/andrevandal/websites/commit/d8914651eb840dbb2d573958d6e7a4471a78d835))
* **ci:** reuse canonical bucket media in seed-content ([85b8117](https://github.com/andrevandal/websites/commit/85b81178592649fe2a9d095dbcc7fb93a5d88b7b))
* **ci:** reuse canonical bucket media in seed-content ([4389b86](https://github.com/andrevandal/websites/commit/4389b866b830489e8caac91361879d2a70cc464e))
* migrate the static sites to EmDash ([9507678](https://github.com/andrevandal/websites/commit/9507678014a0f370908be1c42ee970de03ea341b))


### Bug Fixes

* **sun-ui-emdash:** keep 200 on ranged GET, decode numeric entities, cover upload/exists/signing ([369f93d](https://github.com/andrevandal/websites/commit/369f93dbfc0f1d0ea996934d2fae9a4cd5aff867))
* **sun-ui-emdash:** share libsql dialect without connection mutex ([e77db55](https://github.com/andrevandal/websites/commit/e77db557962319104ea446dc6b630a59e4c3df2f))
* **sun-ui-emdash:** share libsql dialect without connection mutex ([3e6e173](https://github.com/andrevandal/websites/commit/3e6e173179f065efc34fdd40e9a7c497d12fc5fd))

## 0.3.0 (2026-10-18)


### Features

* **ci:** fetch pedrohenridesign runtime secrets from Infisical over OIDC
* **ci:** fetch pedrohenridesign runtime secrets from Infisical over OIDC
* **ci:** inject per-stage runtime secrets from a validated JSON in the GitHub environment
* **pedrohenridesign:** accept optional S3_PORT and S3_USE_SSL in the stage secrets JSON
* **pedrohenridesign:** add d1 and r2 pr previews behind cloudflare access
* **pedrohenridesign:** add Pedro Henri Design website
* **pedrohenridesign:** add Pedro Henri Design website
* **pedrohenridesign:** add xl image tiers and an intrinsic size audit
* **pedrohenridesign:** align EmDash runtime adapters
* **pedrohenridesign:** enable deployed Worker observability
* **pedrohenridesign:** enable placeholders on every image and fix the logo boxes
* **pedrohenridesign:** move the Turso and S3 endpoint settings from Stage vars to Worker secrets
* **pedrohenridesign:** render SEO through EmDashHead and edit tracking IDs in the Analytics plugin
* **pedrohenridesign:** require EMDASH_ENCRYPTION_KEY as a Stage secret
* **pedrohenridesign:** run EmDash core migrations and preview setup in CI
* **pedrohenridesign:** seed through the shared emdash task so SEO panels and the default image land
* **pedrohenridesign:** send email through a JMAP plugin
* **pedrohenridesign:** send email through the JMAP plugin
* **pedrohenridesign:** serve dev media from the bucket and match live buttons and feature icons
* **pedrohenridesign:** serve the footer logo as a 5x png through sunpicture
* **scripts:** add a repo-level image audit cli
* **websites:** default local images to the staging image service


### Bug Fixes

* **ci:** drop orphaned deployment key from deploy strategy
* **ci:** read Infisical secrets from /websites/&lt;site&gt;
* **pedrohenridesign:** harden previews, images, navigation and canonicals
* **pedrohenridesign:** reserve full card width while images load


### Reverts

* **pedrohenridesign:** drop DEV_MEDIA_BASE_URL and skip the image service locally
* **pedrohenridesign:** drop optional S3_PORT and S3_USE_SSL

## 0.2.0 (2026-10-18)


### Features

* **ci:** fetch pedrohenridesign runtime secrets from Infisical over OIDC
* **ci:** fetch pedrohenridesign runtime secrets from Infisical over OIDC
* **ci:** inject per-stage runtime secrets from a validated JSON in the GitHub environment
* **pedrohenridesign:** accept optional S3_PORT and S3_USE_SSL in the stage secrets JSON
* **pedrohenridesign:** add d1 and r2 pr previews behind cloudflare access
* **pedrohenridesign:** add Pedro Henri Design website
* **pedrohenridesign:** add Pedro Henri Design website
* **pedrohenridesign:** add xl image tiers and an intrinsic size audit
* **pedrohenridesign:** align EmDash runtime adapters
* **pedrohenridesign:** enable deployed Worker observability
* **pedrohenridesign:** enable placeholders on every image and fix the logo boxes
* **pedrohenridesign:** move the Turso and S3 endpoint settings from Stage vars to Worker secrets
* **pedrohenridesign:** render SEO through EmDashHead and edit tracking IDs in the Analytics plugin
* **pedrohenridesign:** run EmDash core migrations and preview setup in CI
* **pedrohenridesign:** seed through the shared emdash task so SEO panels and the default image land
* **pedrohenridesign:** serve dev media from the bucket and match live buttons and feature icons
* **pedrohenridesign:** serve the footer logo as a 5x png through sunpicture
* **scripts:** add a repo-level image audit cli
* **websites:** default local images to the staging image service


### Bug Fixes

* **ci:** drop orphaned deployment key from deploy strategy
* **ci:** read Infisical secrets from /websites/&lt;site&gt;
* **pedrohenridesign:** harden previews, images, navigation and canonicals
* **pedrohenridesign:** reserve full card width while images load


### Reverts

* **pedrohenridesign:** drop DEV_MEDIA_BASE_URL and skip the image service locally
* **pedrohenridesign:** drop optional S3_PORT and S3_USE_SSL
