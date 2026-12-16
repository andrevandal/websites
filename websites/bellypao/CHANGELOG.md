# Changelog

## [0.4.0](https://github.com/andrevandal/websites/compare/bellypao-v0.3.0...bellypao-v0.4.0) (2026-12-16)


### Features

* **deploy:** adopt @astrojs/cloudflare 15 ([092b67d](https://github.com/andrevandal/websites/commit/092b67d2d91e68c7b53e511bdd6caa67137a0e43))
  * **websites:** move Worker config to cloudflare.config.ts ([214a491](https://github.com/andrevandal/websites/commit/214a491bc0bdb29be9b1e1c5603d510b68388be9))
* **deploy:** keep staging sites behind Cloudflare Access ([8112c14](https://github.com/andrevandal/websites/commit/8112c148073c5549c23215e7bbfeeb508a0c0775))
  * **deploy:** declare each site's staging hostname in its cloudflare.config.ts ([f3540fa](https://github.com/andrevandal/websites/commit/f3540fa0252d5e0733041148a8565177c2c97f0d))

## [0.3.0](https://github.com/andrevandal/websites/compare/bellypao-v0.2.1...bellypao-v0.3.0) (2026-12-12)


### Features

* **assets:** serve site assets from bucket URLs without static-site secrets ([d891465](https://github.com/andrevandal/websites/commit/d8914651eb840dbb2d573958d6e7a4471a78d835))
* migrate the static sites to EmDash ([9507678](https://github.com/andrevandal/websites/commit/9507678014a0f370908be1c42ee970de03ea341b))

## [0.2.1](https://github.com/andrevandal/websites/compare/bellypao-v0.2.0...bellypao-v0.2.1) (2026-10-13)


### Bug Fixes

* **websites:** route image proxies by deployment stage
* **websites:** route image proxies by deployment stage

## 0.2.0 (2026-10-13)


### Features

* **bellypao:** add Belly Pao website
* **bellypao:** add Belly Pao website
* **bellypao:** set production Google Analytics id


### Bug Fixes

* **ci:** drop orphaned deployment key from deploy strategy
