# Changelog

## [0.7.0](https://github.com/andrevandal/websites/compare/pedrohenridesign-v0.6.0...pedrohenridesign-v0.7.0) (2026-12-30)


### Features

* **mjdtransporte:** build the institutional home page ([6599523](https://github.com/andrevandal/websites/commit/659952335d4e75d0d2e3b8b53928c7da75f0d67b))
* **pedrohenridesign:** add the CtaButton pill ([4480751](https://github.com/andrevandal/websites/commit/44807510e181fa735af03c5f36db219c9cc1c9d1))
* **pedrohenridesign:** add the process stages block ([9068042](https://github.com/andrevandal/websites/commit/90680420619bedefec21871c48aa945185922cca))
* **pedrohenridesign:** highlight title words with * ([48ecfa6](https://github.com/andrevandal/websites/commit/48ecfa6fed29a365568cf94e471f83348ab509f8))
* **pedrohenridesign:** refresh hero, header, footer ([5107d89](https://github.com/andrevandal/websites/commit/5107d89946f5724d4b9d0c453465491f81fd657e))
* **pedrohenridesign:** use the up-right arrow on cards ([0f49165](https://github.com/andrevandal/websites/commit/0f49165b3235ba7d76c0897c3640d43053c7b68a))
* **pedrohenridesign:** visual refresh of hero, buttons, stages and footer ([e06ed8e](https://github.com/andrevandal/websites/commit/e06ed8e88b782eef54038d1e0d638b4aa4bc0bc9))
* **sun-ui:** close useDisclosure on a media query ([9ce5fe7](https://github.com/andrevandal/websites/commit/9ce5fe7e80ced6da753525cda5ff05458db1ba73))


### Bug Fixes

* **pedrohenridesign:** pass lint in the hero typewriter ([fe33748](https://github.com/andrevandal/websites/commit/fe33748bedd967cca613c2fac7a670c5652c272b))

## [0.6.0](https://github.com/andrevandal/websites/compare/pedrohenridesign-v0.5.0...pedrohenridesign-v0.6.0) (2026-12-16)


### Features

* **deploy:** adopt @astrojs/cloudflare 15 ([092b67d](https://github.com/andrevandal/websites/commit/092b67d2d91e68c7b53e511bdd6caa67137a0e43))
  * **websites:** move Worker config to cloudflare.config.ts ([214a491](https://github.com/andrevandal/websites/commit/214a491bc0bdb29be9b1e1c5603d510b68388be9))
* **deploy:** keep staging sites behind Cloudflare Access ([8112c14](https://github.com/andrevandal/websites/commit/8112c148073c5549c23215e7bbfeeb508a0c0775))
  * **deploy:** declare each site's staging hostname in its cloudflare.config.ts ([f3540fa](https://github.com/andrevandal/websites/commit/f3540fa0252d5e0733041148a8565177c2c97f0d))


### Bug Fixes

* **pedrohenridesign:** return 404 status from the not-found page ([b783438](https://github.com/andrevandal/websites/commit/b7834380e66204264eb32c70b9f2fbd3ab965aaf))

## [0.5.0](https://github.com/andrevandal/websites/compare/pedrohenridesign-v0.4.0...pedrohenridesign-v0.5.0) (2026-12-15)


### Features

* **cms:** add versioned content rollouts ([2369360](https://github.com/andrevandal/websites/commit/2369360eb013c61319267a69357515f78392be3d))

## [0.4.0](https://github.com/andrevandal/websites/compare/pedrohenridesign-v0.3.0...pedrohenridesign-v0.4.0) (2026-12-12)


### Features

* **assets:** serve site assets from bucket URLs without static-site secrets ([d891465](https://github.com/andrevandal/websites/commit/d8914651eb840dbb2d573958d6e7a4471a78d835))
* **ci:** reuse canonical bucket media in seed-content ([85b8117](https://github.com/andrevandal/websites/commit/85b81178592649fe2a9d095dbcc7fb93a5d88b7b))
* migrate the static sites to EmDash ([9507678](https://github.com/andrevandal/websites/commit/9507678014a0f370908be1c42ee970de03ea341b))
* **pedrohenridesign:** implement Site V2 redesign ([14ef45e](https://github.com/andrevandal/websites/commit/14ef45eec14cb110cf496b4e5e1c77abae4defa1))
  * **pedrohenridesign:** intensify the primary button on hover ([50efb70](https://github.com/andrevandal/websites/commit/50efb705dedba0c5d4f3e34537991948e9070efe))
  * **pedrohenridesign:** match the prototype glow and menu icon ([41f03a3](https://github.com/andrevandal/websites/commit/41f03a33010382477b60509615caa9561773f7d5))
  * **pedrohenridesign:** pick the home big card with a featured field ([d5516fb](https://github.com/andrevandal/websites/commit/d5516fb60f4a36886d44b0de9551b0583d8de151))
  * **pedrohenridesign:** port the motion prototype to every page ([b099913](https://github.com/andrevandal/websites/commit/b099913d0ff7301c08cfeeb54b0e95a3e13e6603))
  * **pedrohenridesign:** smooth hover and motion states ([9dfe403](https://github.com/andrevandal/websites/commit/9dfe403975da3016c6303681ac1dc8a21fedc0bd))
  * **pedrohenridesign:** draw step rules from the left ([db7897a](https://github.com/andrevandal/websites/commit/db7897ac5ddf112045f2722a40d47f7b5ec78da0))
  * **pedrohenridesign:** restore the original menu icon ([68db736](https://github.com/andrevandal/websites/commit/68db73634b49a6bb83e220d14a59b5a96192480b))


### Bug Fixes

* **sun-ui-emdash:** keep 200 on ranged GET, decode numeric entities, cover upload/exists/signing ([369f93d](https://github.com/andrevandal/websites/commit/369f93dbfc0f1d0ea996934d2fae9a4cd5aff867))
* **sun-ui-emdash:** share libsql dialect without connection mutex ([e77db55](https://github.com/andrevandal/websites/commit/e77db557962319104ea446dc6b630a59e4c3df2f))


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
