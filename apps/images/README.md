# @vandal-websites/images-app

RIAPI-flavored image transformation and optimization service, written in Rust. The reasons are in [the decision record](../../docs/adr/2026-12-30-images-service-in-rust.md). Migrated from [`ipx-server`](https://github.com/andrevandal/ipx-server).

| Part                             | Work                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------- |
| axum and hyper                   | HTTP server and routing                                                                   |
| reqwest with rustls (aws-lc)     | All outbound HTTP: source images and signed S3 requests                                   |
| image, fast_image_resize, moxcms | Decoding, resizing and conversion of embedded color profiles, such as Display P3, to sRGB |
| jpeg-encoder, png, gif, ravif    | JPEG, PNG, GIF and AVIF output                                                            |
| libwebp (C, compiled in)         | WebP output, still and animated                                                           |
| SQLite (C, compiled in)          | Hot cache, bans and rate limit counters                                                   |
| aws-lc (C, compiled in)          | TLS cryptography                                                                          |
| mimalloc (C, compiled in)        | Memory allocator                                                                          |

## How it works

Requests arrive as `/{modifiers}/{source}`. The server parses the modifiers (resize, format, quality, etc.), resolves the source (an allowlisted remote URL or a file under `FS_DIR`), and returns the transformed result.

Both source types follow the same shape: **serve something immediately, transform in the background**.

- **HTTP sources** - a cache miss redirects the client to the raw source (`307`) without waiting for a fetch. The transform runs in the background and is written to **S3**.
- **Filesystem sources** - a cache miss returns the _raw, untransformed_ file (`200`). The transform runs in the background and is written to a **local disk cache**.

Cache hits carry `ETag`, `Last-Modified` and `Cache-Control`, and conditional requests get `304 Not Modified`. The raw answer to a miss carries `Cache-Control: no-store`.

```mermaid
flowchart TD
    A["GET /{modifiers}/{source}"] --> B["Parse modifiers, resolve + validate source"]
    B -->|"HTTP domain not allowlisted"| X1["400 domain not allowed"]
    B -->|"FS path escapes root / missing"| X2["404 not found"]
    B -->|"valid"| C{"placeholder flag?"}

    C -->|Yes| P{"cache hit? (S3 for HTTP, local disk for FS)"}
    P -->|Yes| PE["Serve cached placeholder PNG"]
    P -->|No| PF["Fetch/read source, ThumbHash placeholder, write to source-kind's cache, serve"]

    C -->|No| D{"Source type"}
    D -->|"HTTP"| E{"S3 cache hit?"}
    D -->|"FS"| F{"Local cache hit? (mtime-fresh)"}

    E -->|Yes| G["Serve cached bytes from S3 (ETag/304-aware)"]
    E -->|No| J1["Queue transform job in memory"]
    J1 --> H["307 -> raw remote URL, no-store"]

    F -->|Yes| G2["Serve cached bytes from local disk (ETag/304-aware)"]
    F -->|No| J2["Queue transform job in memory"]
    J2 --> I["Raw local file, 200, no-store"]

    J1 -.-> K["Worker: fetch/read source, transform on a blocking thread, write to source-kind's cache backend"]
    J2 -.-> K

    G --> Z(("Response"))
    G2 --> Z
    H --> Z
    I --> Z
```

### Queue and concurrency

The queue lives in memory. At most `MAX_CONCURRENT` transforms run at a time, and up to 1000 more wait. A large transform that waits for [memory](#memory) does not count towards `MAX_CONCURRENT`, so small ones keep running. When the queue is full, a new job is dropped with a warning in the log.

Requests for the same source, modifiers and output format share one job while that job is queued or running, so a burst of requests queues one job, not N.

A restart drops the queued jobs. Nothing needs repair: the next request for the image queues it again.

### Transforms

Each transform and each placeholder runs on a blocking thread inside the server process. A panic fails that one job, not the server. A failed job is logged, and the client keeps getting the raw source. The next request queues the job again.

### Limits

| Limit                                     | Value                                                       |
| ----------------------------------------- | ----------------------------------------------------------- |
| Still image, source and output            | 64 million pixels                                           |
| Animation, source plus output, all frames | 640 million pixels                                          |
| Animation canvas, source and output       | 16 million pixels, 5000 frames, less below 1.4 GB of memory |
| GIF frame                                 | canvas size, or 1 MP if larger                              |
| Animated WebP output                      | 64 MiB                                                      |
| Switches from AVIF remembered             | 10,000, all forgotten when full                             |
| Still output larger than its source       | 16 million pixels                                           |
| Remote source                             | 64 MiB, 30 seconds, 5 redirects                             |
| Memory of one job                         | 1.5 times the decoded budget                                |
| Filesystem source to transform            | 64 MiB                                                      |
| Source bytes in memory at once            | 64 to 256 MiB, see below                                    |
| Placeholders waiting on a source          | 64, then `503`                                              |
| S3 cache lookup                           | 3 seconds, 64 at once                                       |
| Cached images being sent at once          | 1/16 of memory, then the raw source                         |

The `503` carries `Retry-After` and applies to uncached placeholders, and to cached placeholders while slow clients still hold cached images amounting to a sixteenth of the memory limit (128 MiB without a limit). Any other image is then answered like a miss, with the raw source, and no transform is queued. A single image over that share is sent when nothing else holds any. `/healthy/deep` runs one check at a time, and parallel probes share its result. An S3 lookup over its limit counts as a miss.

The source bytes of all running and waiting work share a quarter of the container's memory limit, at least 64 MiB and at most 256 MiB (256 MiB without a limit), and more work waits for room. A remote source reserves its announced length, or 64 MiB until its body has arrived when it announces none. Every redirect must lead to a host in `HTTP_DOMAINS`.

### Memory

Decoded pixels have their own budget: half of the container's memory limit (cgroup), or 1 GiB when there is no limit. Before it allocates anything, each transform and placeholder is weighed from the image header. The source is freed before the output is encoded, so the weight is the larger of two peaks:

- decoding: twice the decoded source, plus 10 bytes per output pixel. Progressive JPEGs, and others stored in several scans, weigh more, and an animated WebP source adds 4 bytes per pixel of its canvas;
- encoding: bytes per output pixel, 10 for JPEG, PNG and GIF, 24 to 34 for WebP (48 with transparency), 94 for AVIF and 144 above quality 80 (16 more with transparency).

WebP and AVIF are weighed for their worst case, noise. AVIF quality above 90 is encoded as 90. GIF sources and animations, from GIF or WebP, weigh at least 60 bytes per pixel of the larger of source and output, up to 16 MP, plus room for the compressed output (up to 128 MiB).

- Work of 32 MiB or less, such as a thumbnail of a small photo, needs no share and never waits for one.
- Larger work waits its turn in arrival order, so smaller jobs cannot overtake a large one for ever.
- Work heavier than the whole budget runs alone among the large jobs. Over 1.5 times the budget (three quarters of the memory limit) it is refused: the client keeps getting the raw source.
- A transform that fails or is refused is not tried again for 5 minutes, unless a filesystem source changes.
- After a large job, the freed memory goes back to the system.

### Largest sizes at 1 GB

With a 1 GiB memory limit one job may hold 768 MiB. The largest unresized still image from an 8-bit source, in million pixels:

| Output                   | Opaque source | With transparency |
| ------------------------ | ------------- | ----------------- |
| JPEG, PNG                | 50            | 44                |
| WebP, quality 80 or less | 33            | 16                |
| WebP, quality above 80   | 23            | 16                |
| AVIF, quality 80 or less | 8.5           | 7.3               |
| AVIF, quality above 80   | 5.5           | 5.0               |

- A 4K picture (3840x2160) gets AVIF at the default quality. A 12 MP phone photo or an A4 page scanned at 300 dpi does not.
- A resized output of up to these sizes can come from a source of up to 64 MP.
- An animation canvas, source or output, may have 11 million pixels. The full 16 million need about 1.4 GB.
- When `f=auto` (or no format) picked AVIF, the image is too large for it or is animated, and `Accept` also allows WebP, the service stores and serves WebP instead, as `image/webp` with `Vary: Accept`. The first requests still get the raw source, as for any miss. For a picture too large for AVIF, `f_avif`, and a client that accepts AVIF but not WebP, keep getting the raw source.

To change the budget, change the container's memory limit (`docker run --memory`, or `mem_limit` in Compose). The minimum for large sources, tens of megapixels, is 1 GB: under many large transforms at once, a 512 MB container was still killed for lack of memory.

A valid source over a limit is never transformed: the client keeps getting the raw source. A file of any size is served raw, streamed from disk.

Sources can be JPEG, PNG, GIF, WebP or BMP. TIFF, AVIF, HEIC and SVG sources are not decoded.

### Listener and shutdown

The server listens on `PORT` on every IPv4 and IPv6 interface. It closes a connection that sends no request headers for 10 seconds, or takes no byte of a response for 30 seconds.

A thread of its own writes the log to standard output. Lines are dropped when the log reader is too slow, so that no request waits for it.

On `SIGTERM` or `SIGINT` the server stops accepting connections, finishes open requests and running transforms, drops queued jobs, saves the rate-limit counts, and exits. It exits within 9 seconds, so give the container a stop timeout of 10 seconds (`docker stop -t 10`, or `stop_grace_period` in Compose). A transform or download still running then is abandoned, and the next request queues the image again.

### Errors

If a source domain isn't in the HTTP allowlist, or a filesystem source path doesn't resolve to a real file under `FS_DIR`, the server returns a `4xx`. There is no raw-source fallback for invalid requests, only for valid sources that have no transform yet. See `HTTP_REDIRECT_UNALLOWED` below for the one exception.

## Configuration

Copy `.env.example` and fill in the values:

```sh
cp .env.example .env
```

An empty variable means its default. An invalid value stops the service at startup. The container image sets `FS_DIR`, `LOCAL_CACHE_DIR` and `KV_PATH` to the [runtime paths](#container-deployment) under `/data`, and `.env.example` uses the same paths.

| Variable                  | Default                    | Description                                                                                                                                                                                                                                                                                                           |
| ------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                    | `3000`                     | Port the server listens on                                                                                                                                                                                                                                                                                            |
| `HTTP_DOMAINS`            | _(empty)_                  | Comma-separated allowlist of source HTTP domains (case-insensitive): an exact hostname, or `*.suffix` for every subdomain of `suffix` at any depth, not `suffix` itself (the suffix needs two or more labels, e.g. `*.account.workers.dev`)                                                                           |
| `HTTP_MAX_AGE`            | `0`                        | Cache-Control max-age (seconds) for HTTP-sourced responses                                                                                                                                                                                                                                                            |
| `FS_DIR`                  | `./assets/images`          | Root directory for filesystem sources                                                                                                                                                                                                                                                                                 |
| `FS_MAX_AGE`              | `0`                        | Cache-Control max-age (seconds) for FS-sourced responses                                                                                                                                                                                                                                                              |
| `LOCAL_CACHE_DIR`         | `./.data/cache`            | Local disk cache root for FS-sourced transforms + placeholders                                                                                                                                                                                                                                                        |
| `MAX_CONCURRENT`          | `3`                        | Max simultaneous transforms and placeholders, at least `1`                                                                                                                                                                                                                                                            |
| `S3_ENDPOINT`             | `https://s3.amazonaws.com` | S3-compatible endpoint host. A scheme is accepted and ignored: `S3_USE_SSL` decides                                                                                                                                                                                                                                   |
| `S3_PORT`                 | `9000`                     | S3 port. Set `443` for AWS S3                                                                                                                                                                                                                                                                                         |
| `S3_USE_SSL`              | `true`                     | Use TLS for the S3 connection                                                                                                                                                                                                                                                                                         |
| `S3_REGION`               | _(empty)_                  | Region used to sign S3 requests. Falls back to `AWS_REGION`, then to a guess from the endpoint                                                                                                                                                                                                                        |
| `S3_ACCESS_KEY`           | _(empty)_                  | S3 access key. Falls back to `S3_ACCESS_KEY_ID`, then `AWS_ACCESS_KEY_ID`                                                                                                                                                                                                                                             |
| `S3_SECRET_KEY`           | _(empty)_                  | S3 secret key. Falls back to `S3_SECRET_ACCESS_KEY`, then `AWS_SECRET_ACCESS_KEY`                                                                                                                                                                                                                                     |
| `S3_SESSION_TOKEN`        | _(empty)_                  | Session token of temporary credentials. Falls back to `AWS_SESSION_TOKEN`                                                                                                                                                                                                                                             |
| `S3_BUCKET`               | _(empty)_                  | S3 bucket name. If unset, the durable S3 cache is disabled, but the hot cache (`KV_PATH`) still stores background transforms, so warm requests still get transformed bytes                                                                                                                                            |
| `CONSOLA_LEVEL`           | `3`                        | Log verbosity: `0` errors, `1` adds warnings, `2` or `3` adds info, `4` adds debug, `5` adds trace                                                                                                                                                                                                                    |
| `AVIF_ENABLED`            | `true`                     | Allow AVIF output. When `false`, `f_avif` returns WebP and `f_auto` skips AVIF - see [AVIF support](#avif-support) below                                                                                                                                                                                              |
| `KV_PATH`                 | `./.data/kv.db`            | SQLite KV store path - backs the hot cache layer, ban list, and rate limiter (see [Bot defense](#bot-defense) below)                                                                                                                                                                                                  |
| `KV_MAX_BYTES`            | `52428800` (50MB)          | Byte budget for the KV store - oldest-used entries are evicted once exceeded, regardless of value type                                                                                                                                                                                                                |
| `BAN_STRIKE_THRESHOLD`    | `5`                        | Blocklisted-path hits from one client within the strike window before that client is banned                                                                                                                                                                                                                           |
| `BAN_STRIKE_WINDOW_MS`    | `3600000` (1h)             | Window for counting strikes toward a ban. It starts at the first strike                                                                                                                                                                                                                                               |
| `BAN_DURATION_MS`         | `86400000` (24h)           | How long a ban stays active once triggered                                                                                                                                                                                                                                                                            |
| `RATE_LIMIT_WINDOW_MS`    | `300000` (5m)              | Rate limiter window per client                                                                                                                                                                                                                                                                                        |
| `RATE_LIMIT_MAX`          | `300`                      | Max requests per client per rate-limit window before `429`                                                                                                                                                                                                                                                            |
| `TRUST_CLOUDFLARE_IPS`    | `true`                     | Trust `CF-Connecting-IP` only when the request comes from a real Cloudflare edge IP - see [Bot defense](#bot-defense) below                                                                                                                                                                                           |
| `TRUSTED_PROXY_CIDRS`     | _(empty)_                  | Comma-separated CIDRs of reverse proxies whose `X-Forwarded-For` is trusted to identify the visitor (needed behind Traefik/Coolify so a scanner does not get the proxy banned) - see [Bot defense](#bot-defense) below                                                                                                |
| `HTTP_REDIRECT_UNALLOWED` | `false`                    | When `true`, a request for a well-formed `http(s)` source whose domain is not in `HTTP_DOMAINS` is answered with a `307` redirect to that source (served untransformed) instead of `400 domain not allowed`. Anything it redirects to is not validated, so enable only where an open redirect is acceptable (staging) |
| `HEALTH_IMAGE_URL`        | _(empty)_                  | Image fetched and decoded by `GET /healthy/deep` (host must be in `HTTP_DOMAINS`); empty skips the image check                                                                                                                                                                                                        |

## Running and testing

The Rust toolchain is pinned in [`docker/images.Dockerfile`](../../docker/images.Dockerfile), so nothing has to be installed on the host except Docker and the repository's own tools (Moon and Bun).

| Command                 | What it does                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `moon run images:build` | Builds the container image as `images-app:local`                                                      |
| `moon run images:dev`   | Builds the image and runs it on port 3000 with your `.env` file. There is no hot reload: run it again |
| `moon run images:check` | Runs `cargo fmt --check` and `cargo clippy` in the Docker build                                       |
| `moon run images:unit`  | Runs the Rust unit tests (`cargo test`) in the Docker build                                           |
| `moon run images:test`  | Runs `unit` and `build`, then the contract suite against `images-app:local`                           |

`images:dev` mounts no directory. To serve local files, build the image and mount them at `/data/images`, from the repository root:

```sh
docker run --rm -it -p 3000:3000 --env-file apps/images/.env \
  -v "$PWD/path/to/images:/data/images:ro" images-app:local
```

The contract suite in `contract/` is TypeScript. It starts containers and tests them over HTTP, so it does not depend on the implementation. It can also test another image, such as a 1.x build. From `apps/images`:

```sh
IMAGES_IMAGE=images-v1 IMAGES_CONTRACT=v1 bun test contract
```

`contract/bench.ts` measures one image and prints JSON: image size, cold start, memory, cache-hit latency and throughput, and transform time per format. From the repository root:

```sh
bun apps/images/contract/bench.ts images-app:local --seconds 5
```

## Project layout

| Path                       | Content                                                     |
| -------------------------- | ----------------------------------------------------------- |
| `Cargo.toml`, `Cargo.lock` | Crate manifest and locked dependencies                      |
| `src/main.rs`              | Entry point                                                 |
| `src/types.rs`             | Types shared by the server and the image work               |
| `src/transform/`           | Image work: bytes in, bytes out                             |
| `src/` (the rest)          | HTTP server, routes, sources, caches, queue and bot defense |
| `contract/`                | Contract suite, its Docker harness and the benchmark        |
| `public/`                  | `favicon.ico`                                               |

Unit tests sit in each module.

## URL format

```
/{modifiers}/{source}

# Fit inside 800x600, convert to webp
/w_800,h_600,f_webp/https://example.com/image.jpg

# Auto-format based on Accept header, no other transforms
/f_auto/https://example.com/image.png

# Filesystem source
/w_400/hero.jpg

# Low-quality placeholder for a source (ignores all other modifiers)
/_/hero.jpg?placeholder
```

Modifier separators: `,` `&`
Key/value separators: `:` `=` `_`
Use `_` as the modifiers segment for no modifiers. The format is still negotiated, as with `f_auto`.

Percent-encode a source URL that has a query string. An unencoded query string belongs to the request, not to the source, and is dropped.

Modifier names follow the [RIAPI](https://github.com/riapi/riapi) vocabulary (`width`/`height`/`mode`/`scale`/`format`/`quality`/`rotate`/`flip`) with the same short-form aliases `ipx-server` used (`w`/`h`/`f`/`q`). Names are case-insensitive, values are not. If a modifier is given twice, in the long or the short form, the first one wins. An unrecognized name or an unparseable value is dropped without an error, per [RIAPI's parsing rules](https://github.com/riapi/riapi/blob/master/parsing.md).

### Modifiers reference

See [RIAPI coverage](#riapi-coverage) and [Unsupported modifiers](#unsupported-modifiers) for what is real and what is degraded.

| Modifier      | Alias | Values                                       | Notes                                                                                                                                                                                      |
| ------------- | ----- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `width`       | `w`   | positive integer                             | Without `height`, the height follows the aspect ratio                                                                                                                                      |
| `height`      | `h`   | positive integer                             | Without `width`, the width follows the aspect ratio of the source before `rotate`                                                                                                          |
| `mode`        | -     | `stretch`\|`max`\|`pad`\|`crop`              | Default `max`. `stretch` ignores the aspect ratio. `pad` and `crop` behave like `max` - see [RIAPI coverage](#riapi-coverage)                                                              |
| `scale`       | -     | `down`\|`both`\|`canvas`                     | Default `down`. `down`/`canvas` never upscale; `both` allows upscaling                                                                                                                     |
| `format`      | `f`   | `jpeg`\|`png`\|`webp`\|`avif`\|`gif`\|`auto` | Default `auto`, which negotiates against the `Accept` header. `jpg` means `jpeg`. `gif` applies only to `.gif` sources, others return WebP. `.gif` sources only resolve to `webp` or `gif` |
| `quality`     | `q`   | `1`-`100`                                    | JPEG, WebP and AVIF. Default `80`, and `50` for AVIF. Use `compression` for PNG                                                                                                            |
| `rotate`      | -     | multiple of 90 in `[-270, 270]`              | Clockwise                                                                                                                                                                                  |
| `flip`        | -     | `none`\|`x`\|`y`\|`xy`                       | `x` mirrors vertically, `y` mirrors horizontally                                                                                                                                           |
| `brightness`  | `br`  | number, `1` = unchanged                      | not in RIAPI                                                                                                                                                                               |
| `saturation`  | `sat` | number, `0` = greyscale, `1` = unchanged     | not in RIAPI                                                                                                                                                                               |
| `filter`      | -     | see [Filters](#filters)                      | not in RIAPI - the resampling kernel                                                                                                                                                       |
| `compression` | -     | `0`-`9`                                      | not in RIAPI - the zlib level for PNG                                                                                                                                                      |

`bgcolor`, `anchor`, `subsampling`, and `v` are accepted (parsed without error, per RIAPI's own parsing rules) but have no effect.

### Filters

| `filter` value                       | Kernel used |
| ------------------------------------ | ----------- |
| `nearest`                            | nearest     |
| `box`                                | box         |
| `bilinear`, `linear`                 | bilinear    |
| `hamming`                            | Hamming     |
| `cubic`, `bicubic`, `mitchell`       | bicubic     |
| `lanczos3`, any other value, or none | Lanczos3    |

`mks2013` and `mks2021` are among the other values: they use Lanczos3.

The cache key holds the value as written, so two names for the same kernel are cached separately.

### Unsupported modifiers

`ipx-server` supported `crop`/`extract`, `trim`, `extend`, `sharpen`, `blur`, `median`, `flatten`, `gamma`, `negate`, `normalize`, `grayscale`, `tint`, `threshold`, and `animated`/`a`. This service has none of them and drops them like any unknown name. Animated GIF sources are handled automatically: see [Animations](#animations).

## Animations

Animated GIF and animated WebP sources stay animated. A source with one frame gives a still image. The service decodes and transforms the frames, then writes animated GIF, or animated WebP through libwebp.

A source path that ends in `.gif` is treated as an animation when the output format is picked. For any other path the worker finds out when it reads the file.

| Request                | `.gif` path           | Animated source with another path               |
| ---------------------- | --------------------- | ----------------------------------------------- |
| `f_auto`, or no format | animated WebP, or GIF | animated WebP if the client takes it, see below |
| `f_webp`               | animated WebP         | animated WebP                                   |
| `f_gif`                | animated GIF          | animated WebP                                   |
| `f_avif`               | animated WebP         | still AVIF                                      |
| `f_jpeg`, `f_png`      | animated WebP         | still picture                                   |

With `AVIF_ENABLED=false`, `f_avif` gives WebP, so it moves.

- On a `.gif` path, `f_auto` takes the first match in the `Accept` header: WebP for `image/webp` or a wildcard, GIF for `image/gif`. With no match or no header it returns GIF.
- On another path, `f_auto` gives animated WebP when `Accept` picks WebP, or picks AVIF and also allows WebP. Otherwise it gives a still picture in the format it picks.
- The name of such a file does not show that it moves. When AVIF was picked, the first requests get the original while the job finds out, and the service remembers the answer until it restarts. A still AVIF of an animation is cached as `<key>.still.avif`, apart from the animation.

GIF has 256 colors per frame, so frames with more colors are reduced. To keep files small, a frame stores only the area that changed, frames that change nothing extend the one before, and frames share one color table while their colors fit in it. Animated GIF output is slightly lossy: a pixel may be a few levels off where that makes the file smaller. The total duration is kept, with the one exception below, but the output can have fewer frames than the source.

GIF counts delays in hundredths of a second. Delays from a WebP source pass unchanged to WebP output. In GIF output they are rounded, and what rounding leaves is carried to the next frame, so the total stays the same. One GIF frame holds at most 655.35 seconds: a longer WebP frame passes the rest to the frames after it, and what the last ones cannot take is lost. A color profile in a WebP source is converted to sRGB, as for still pictures.

## AVIF support

ravif encodes AVIF. With `AVIF_ENABLED=true`:

- `f_avif` returns AVIF, whatever the `Accept` header says.
- `f_auto` returns the first type in the `Accept` header that the service can produce, in the client's order. It returns AVIF only when `image/avif` comes before every other type the service can produce and before any wildcard.
- A wildcard (`image/*` or `*/*`) returns WebP, never AVIF. It does not prove AVIF support: link-preview crawlers send only a wildcard.
- With no match or no `Accept` header, `f_auto` returns JPEG.
- `.gif` source paths never return AVIF. Other animated sources give AVIF only as a still picture: see [Animations](#animations).

AVIF also takes far more memory than WebP: see [the largest sizes](#largest-sizes-at-1-gb).

AVIF takes more processor time to encode than WebP. That time is spent in the background job, not in the request.

## RIAPI coverage

[RIAPI Level 1](https://github.com/riapi/riapi/blob/master/level-1.md) requires supporting all four constraint modes (`max`/`pad`/`crop`/`stretch`) to claim compliance. This service implements `max` and `stretch` only, so it is **RIAPI Level 1 vocabulary-compatible, not fully compliant**: `mode=crop` and `mode=pad` (and `scale=canvas`) are accepted and silently degrade to `mode=max` behavior. The image is fit inside the requested box with its aspect ratio preserved, never cropped or padded, and no error is returned.

[RIAPI Level 2](https://github.com/riapi/riapi/blob/master/level-2.md)'s format/quality/rotate/flip are supported. `bgcolor`/`anchor` (crop/pad alignment and matte) and `subsampling` (JPEG chroma subsampling, always 4:2:0 here) are parsed but have no effect.

## Caching

Two independent cache backends, selected by source kind:

- **Filesystem sources** (and their placeholders) cache to local disk under `LOCAL_CACHE_DIR`. Freshness is checked by comparing the cached file's mtime against the source file's mtime. If the source changed since the cache entry was written, it's treated as a miss and re-transformed. No external configuration is needed.
- **HTTP sources** (and their placeholders) cache to S3 under `S3_*`. There is no origin re-validation on a cache hit: if the content behind a source URL changes without the URL itself changing, the cached transform is served until something else overwrites that cache key. This is a deliberate scope boundary. Cache-busting is the caller's responsibility, typically via a versioned URL, because re-validating against the origin on every hit would cost a network round-trip per request. The S3 tier is disabled if `S3_BUCKET` is unset, but the hot cache below still works.

Both backends sit behind a shared **hot cache layer** in the same SQLite `KV_PATH` store used for bot defense (below). A read checks the KV store first: a hit skips the disk/S3 round-trip, and a miss falls through to the backend and populates the KV store for next time. A hit writes nothing and does not wait for a write. The time each entry was last used, which decides what is evicted, is saved once a second, so a killed container loses at most one second of it. A write to disk comes before the hot layer. An S3 upload runs after it, in the background: responses never wait for it, and a failed one is only logged, so the transform runs again once the hot layer drops it. Finished images waiting for S3 take at most an eighth of the container's memory limit (256 MiB without a limit); beyond that the upload is skipped with a warning. So a single result over that eighth is never uploaded. While S3 is failing, a result too large for the hot layer is transformed again on every request. Values larger than half of `KV_MAX_BYTES` never enter the hot layer, so one oversized transform can't crowd out everything else in the shared budget.

## Bot defense

Exploit scanners routinely probe image proxies for `.git/config`, `.env`, `wp-admin`, and similar paths that this service has no legitimate use for. There are four layers. Strikes, bans and rate-limit counters are kept in the SQLite `KV_PATH` store, so they survive a restart. Strikes and bans are saved before the response. Rate-limit counts are held in memory and saved once a second and at shutdown, so a killed container loses at most one second of them. A ban added or removed by hand in the store takes effect within about a second. At most 100,000 clients are counted at once. Above that, new clients are not rate limited until old windows end.

- **`robots.txt`** - `Disallow: /` for every well-behaved crawler; this is a transform proxy, nothing here is meant to be indexed.
- **Blocklist** - a fixed set of known exploit-probe path patterns (`.git`, `.env`, `.aws`, `.ssh`, `wp-*`, `actuator`, `phpmyadmin`, common credential filenames, etc.) is matched against the decoded request path _before_ source resolution runs. A match short-circuits to a `404` and records one strike against the client. `/.well-known/*` is deliberately not on the list: that's benign discoverability (e.g. Chrome DevTools auto-probing), not an attack, so it's never strike-counted.
- **Ban escalation** - `BAN_STRIKE_THRESHOLD` blocklist hits from the same client within `BAN_STRIKE_WINDOW_MS` bans that client for `BAN_DURATION_MS`. Banned clients get an immediate `403` on every image route. The home page, `robots.txt`, `favicon.ico` and the health routes stay open.
- **Rate limiting** - `RATE_LIMIT_MAX` requests per client per `RATE_LIMIT_WINDOW_MS`, `429` past that. Independent of the ban list - this catches high-volume abuse that never touches a blocklisted path.

**Client identity**: the raw TCP peer address is authoritative. `CF-Connecting-IP` is only trusted when that raw peer is itself a real Cloudflare edge IP (checked against Cloudflare's published ranges). This matters because the service can be hit either through Cloudflare or directly at the origin; trusting the header unconditionally would let a direct request forge any IP and dodge (or frame) a ban. Set `TRUST_CLOUDFLARE_IPS=false` to ignore the header. `/healthy` is never gated - an orchestrator health check must never be rate-limited or banned. It returns `503 {"status":"degraded","reason":"proxy-banned"}` while any active ban covers a private-range or `TRUSTED_PROXY_CIDRS` address, since that locks every visitor out.

**Deep health**: `GET /healthy/deep` (ungated, result cached 15s) adds an image check to the ban check: it fetches `HEALTH_IMAGE_URL` from its source and decodes it with the transform engine. It returns `503 {"status":"degraded","checks":{"proxy":"ok|banned","image":"ok|failed|skipped"}}` when either fails. Point external uptime monitoring here, and keep the container healthcheck on `/healthy` so a source outage does not take the container out of rotation.

**Behind a reverse proxy** (Traefik, Coolify): the raw peer is the proxy for every visitor, so one scanner's strikes would ban the proxy and every request would get `403 Forbidden` for the ban duration. Set `TRUSTED_PROXY_CIDRS` to the proxy's network (for Docker, the private range, e.g. `172.16.0.0/12`). For peers in those ranges the client is the last `X-Forwarded-For` hop, the address the proxy itself saw. `CF-Connecting-IP` is then used only if that hop is a Cloudflare edge, so it still cannot be forged by a direct request. The proxy must overwrite `X-Forwarded-For` for untrusted sources, which Traefik does by default. Leave it empty when the service is not behind a proxy.

## Placeholder

`GET /{modifiers}/{source}?placeholder` returns a [ThumbHash](https://evanw.github.io/thumbhash/)-rendered PNG blur of the source, at most 32px on its long side. It ignores every modifier in the path. It is computed during the first request, not in the queue, and cached on whichever backend the source kind uses, keyed by source only (one placeholder per source, not per source+modifier combination). If the source can't be read or decoded, or the file cannot be written to the local cache, the answer is `500`. A failed S3 upload does not fail the request.

## Container deployment

`apps/images` deploys as a container through GHCR and Coolify.

Image:

```txt
ghcr.io/<owner>/<repo>/images-app
```

Tags - versioned from `apps/images/package.json`'s `version` field (kept
authoritative by release-please via Conventional Commits):

| Environment | Tags                           |
| ----------- | ------------------------------ |
| Staging     | `<version>-staging`, `staging` |
| Production  | `<version>`, `latest`          |

Runtime paths:

| Path             | Purpose                                              |
| ---------------- | ---------------------------------------------------- |
| `/data/cache`    | local transformed-image cache for filesystem sources |
| `/data/images`   | optional read-only filesystem source images          |
| `/data/kv/kv.db` | hot cache + ban list + rate-limiter SQLite store     |

`COOLIFY_TOKEN` is a repo-level secret (shared across environments):

```txt
COOLIFY_TOKEN
```

`COOLIFY_IMAGES_WEBHOOK` is an **environment-scoped** secret - configure it
separately under the GitHub `staging` and `production` Environments (repo
Settings, Environments), each with that environment's own Coolify deploy
webhook URL. The `deploy` job sets `environment: name: <staging|production>`,
so `secrets.COOLIFY_IMAGES_WEBHOOK` resolves to the right URL automatically -
no per-environment branching needed in the workflow.

`CLOUDFLARE_DEPLOY_BYPASS_SECRET` is a repo-level secret (shared across
environments and apps - the Coolify webhook host sits behind a Cloudflare
WAF/bot challenge that a plain `curl` from a CI runner can never solve). Its
value must match a Cloudflare WAF Custom Rule on the Coolify zone: match
`http.request.uri.path eq "/api/v1/deploy"` AND request header
`X-Coolify-Deploy-Bypass` equals this secret's value, action **Skip** ->
security level / bot fight mode / managed challenge for that request only.
Everything else on the host keeps Cloudflare's normal protection.

Coolify must be able to pull from GHCR through a GitHub App or a registry credential with `read:packages`.

`Main CI` (`.github/workflows/main.yml`) calls the `Container` workflow
(`.github/workflows/container.yml`) for `staging` on a push to `main`, when
`apps/images` (or a package it depends on) is affected. An image release
dispatches the same workflow for `production`. Pull requests run the Moon tasks
but do not publish an image or trigger a Coolify deploy.

## Upgrading from 1.x

URLs, the KV database, and cached objects and keys (except those below) stay valid. What changes:

- Delete animations that were cached as still pictures. 1.x made a still `.webp` of an animated `.webp` source, and of a GIF whose path does not end in `.gif`; earlier 2.0 staging builds also made a still `.avif`. Their keys have not changed and cache entries do not expire, so those stills are served for ever. Stop the service, then delete the names `<source>/<modifiers>.webp` and `<source>/<modifiers>.avif` of each such source, where `<source>` is the full URL of an HTTP source or the path of a filesystem source:
  - in S3 (HTTP sources), where the name is the object key;
  - in `KV_PATH` (both kinds). For every `.webp` source: `DELETE FROM kv WHERE key LIKE '%.webp/%.webp' OR key LIKE '%.webp/%.avif';`. This also drops outputs of still `.webp` sources, which are made again. For a GIF under another name: `DELETE FROM kv WHERE key LIKE '<source>/%';`;
  - under `LOCAL_CACHE_DIR` (filesystem sources), where the name is the file path.
- Cache keys of HTTP sources are built from the URL as fetched, with the full host. Sources on hosts of three or more labels (`cdn.example.com/a/b.jpg`), and URLs that are rewritten when parsed (spaces, upper-case hosts, default ports, `..`), get new keys and are transformed again once. Keys of filesystem sources do not change.
- A source redirect to a host off `HTTP_DOMAINS` fails, and the client gets the raw source.
- Remove `QUEUE_DB` and the volume at `/data/queue`. Nothing reads them.
- Expect AVIF. Clients whose `Accept` header selects AVIF, and `f_avif` requests, got WebP (or another format) from 1.x. They now get AVIF, up to [the sizes that fit in memory](#largest-sizes-at-1-gb), so each of those variants is transformed again once. Set `AVIF_ENABLED=false` to keep the 1.x output.
- A malformed percent escape in the path now answers `400`. 1.x answered `200` with an error body.
- 1.x stored bans and counters of directly connected IPv4 clients under an IPv6-mapped address, so those start over. Bans of clients behind a trusted proxy carry over.
- Images over the pixel limits above are no longer transformed. The client gets the raw source.
- An unknown `filter` value now uses Lanczos3. In 1.x the transform failed. `mks2013` and `mks2021` also use Lanczos3.
- A symlink under `FS_DIR` that points outside it answers `404`.
- A raw `<` or `>` in the path answers `400`. Browsers percent-encode both.
- Filesystem sources over 64 MiB are no longer transformed. The client gets the raw file.
- Uncached placeholders can answer `503` with `Retry-After` when 64 requests already wait on a source.
- `MAX_CONCURRENT=0` stops the service at startup.
- `S3_ENDPOINT` may now include a scheme. In 1.x a value with a scheme, such as the default, never connected.
- The working directory in the container is `/app`, not `/app/apps/images`. This matters only if you set a relative path.
