# Faster images service: request path, worker processes and codecs

## Intent

The Rust images service should deliver images on the fly as fast and as small as current codecs allow, and one bad image should never take it down. The owner also wants the same picture to look nearly the same in every format.

It builds on the Rust rewrite (#77). Nothing here ships before that merges.

## Goals

- Cached images: at least 3 times the throughput of the rewrite, with a p99 under 6 ms, in the setup described under Measurements and with the access log on.
- One `q` value gives nearly the same visible quality in JPEG, WebP, AVIF, JPEG XL and animated WebP.
- JPEG XL: `f_jxl` prefers it, with a fallback for clients that cannot show it, and `f_auto` can choose it from the `Accept` header.
- Animated GIF output at least 25% smaller in total on the nine GIFs of pedrohenridesign, without visible color loss. Animated WebP smaller on flat graphics.
- A crash, a hang or a lack of memory in one transform costs that transform only.
- Full-size AVIF for a 12 MP photo at 1 GB of memory.

## Non-goals

- Video. It has its own design and pull request. The worker supervisor built here will also run ffmpeg there.
- Animated AVIF or JPEG XL, AV2, HEIC, GPU encoding.
- A second service, a message broker or a stored queue.
- A quality search per image. It multiplies the cost of each miss.

## What must not change

URL grammar and parsing, status codes, JSON errors, cache headers, miss behavior (`307` or the raw file), cache key and object layout, the `kv` table, environment variable names, and the port and data paths. A URL that works today keeps working.

Four visible changes are intended:

- The bytes of AVIF, GIF and animated WebP change, and so do those of pictures made from large JPEG sources.
- AVIF quality numbers get a new meaning. Version 1.x never served AVIF on Linux, so no released behavior changes. Its default goes from 50 to 80, like the other formats.
- `f_auto` follows a fixed order instead of the order of `Accept`, and can answer `image/jxl`.
- After a `SIGKILL`, up to one second of rate limit counts is lost. Strikes, bans and finished transforms are still committed before they count. A power cut can lose the last commits of any kind, as today, because commits do not wait for the disk.

## Approaches

| Approach                                                                                      | Trade-off                                                                                                  |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **A. One container; counters in memory; transforms in child processes (chosen by the owner)** | Each step ships alone. The worker supervisor is the largest piece                                          |
| B. The same without child processes                                                           | Less work, but a fault in a C codec or an out-of-memory kill still stops the service                       |
| C. A separate worker container with a stored queue                                            | Jobs survive a restart, which images do not need. A second service to run, and no speed gain on one server |

Tokio, axum and hyper stay. Other runtimes are unmaintained or unstable, and the network is not the bottleneck.

## Measurements behind this design

Server on 4 CPUs, load generator on other CPUs in the same Docker network, 13 KB cached WebP, 50 clients:

| Variant                                          | Requests per second |
| ------------------------------------------------ | ------------------- |
| Rewrite today                                    | 5,400-6,300         |
| Rate counters in memory and no LRU write per hit | 24,300              |
| The same plus bans in memory                     | 29,500              |
| The same plus a map of hot images in memory      | about 35,000        |

These variants never wrote their counters back and ran with the access log off, so they are an upper bound. With the log written the way it is today, the fastest one reached 17,000-23,200.

- Every cached image costs two SQLite commits and 16.5 KB of log writes, 51% of the CPU time of a hit.
- For small sources, encoding WebP, PNG or AVIF takes 74-84% of a miss.
- For a 24 MP JPEG to WebP, JPEG or PNG, decoding takes 45-64% of a miss.
- Throughput of transforms stops growing at `MAX_CONCURRENT=4` on 4 CPUs.

## Design

### 1. Request path

- Rate counters live in a map in memory, loaded from `kv` at startup. Names, stored JSON and headers stay as they are. Changed counters are written once a second in one transaction, and at shutdown.
- The map is bounded and drops expired entries, because a client can choose its address range.
- Strikes and bans are written before the response, as today. The ban set is read from memory and reloaded from `kv` every second, so a manual edit or a ban by the previous container during a deploy takes effect.
- One SQLite connection writes, never on a thread that serves requests. Requests read through a second connection. "Last used" updates are collected and written with the counters, one per image.
- A finished transform is committed before it counts as stored.
- The access log is written by a background thread. It may drop lines under extreme load, never block a request.
- No map of hot images in memory: it adds about 19% and takes memory from transforms. It comes back only if this step misses its goal without it.

### 2. Animations

- Animated WebP loses slow fades today: libwebp compares each frame with the previous input, not with what it has shown, so small changes never add up. In one of the owner's GIFs a logo stays almost invisible. The service will compare with the shown picture. A tested fix costs 6-7% more bytes.
- Animated WebP: let libwebp choose lossless or lossy per frame (`allow_mixed`). Flat graphics at 1216 px shrink by 43-52%. The default quality stays 80, which scores higher than a still WebP at 80.
- GIF: reuse a palette entry within 4 levels per channel for pixels outside flat areas, treat a pixel as unchanged within the same tolerance, and let the LZW step accept an index within 4 levels when that gives a longer match. Errors are bounded per pixel and do not add up over frames. The prototype reached 7.66 MB against 10.57 MB today on 18 outputs.
- Format choice for `.gif` sources does not change: GIF or animated WebP.
- Animated WebP is read as a source too, frame by frame, under the same limits as GIF.

### 3. AVIF, JPEG XL and matched quality

- AVIF moves from ravif to libaom, through `libavif-sys`, at speed 6, 8-bit, 4:4:4. At equal quality that is smaller than 4:2:0 on photos and on graphics, for about 8% more time and more memory. Only pixels decoded by the service reach it.
- JPEG XL output uses `jixel`. It is pure Rust and young, so `JXL_ENABLED=false` turns it off, like `AVIF_ENABLED`.
- WebP and JPEG keep their quality scale. They already score alike: at `q_80` the JPEG value that matches WebP is 81.
- A fixed table maps `q` to the AVIF and JPEG XL settings that give the same SSIMULACRA2 score as WebP, measured on 30 of the owner's pictures. Values between the columns are interpolated.

  | `q`            | 40   | 50   | 60   | 70   | 75   | 80   | 85   | 90   | 95   |
  | -------------- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- | ---- |
  | libaom quality | 37   | 41   | 44   | 47   | 49   | 54   | 59   | 66   | 74   |
  | jixel distance | 2.51 | 2.15 | 1.93 | 1.79 | 1.73 | 1.55 | 1.35 | 1.07 | 0.82 |

  Outside that range, for `q` 1, 10, 20, 30 and 100: libaom 8, 19, 27, 32 and 78; distance 13.5, 7.1, 4.3, 3.3 and 0.72.

- The match is an average. For AVIF at `q_80`, half of the pictures are within 2.6 points and the worst is 8.2 off. JPEG XL fits less well: below `q_70` some graphics fall 15-23 points short.
- PNG stays lossless and ignores `q`.
- At equal quality AVIF takes 0.61 of the bytes of WebP and JPEG XL 0.73, so AVIF comes first. Current Chrome, Firefox and Safari accept both, so `f_auto` will rarely send JPEG XL.
- JPEG XL is smaller than AVIF on most small transparent logos. `f_auto` cannot use that, because it chooses the format before it reads the source. `f_jxl` can.
- JPEG XL has the extension `.jxl` in the cache and the type `image/jxl`.

#### Fallback chains

The service walks a fixed list and sends the first format that the client accepts and the service can make. The order of `Accept` no longer matters.

| Request                | Still picture                  | `.gif` source               |
| ---------------------- | ------------------------------ | --------------------------- |
| `f_auto`, or no format | AVIF, JPEG XL, WebP, JPEG, PNG | animated WebP, animated GIF |
| `f_jxl`                | JPEG XL, then as `f_auto`      | as `f_auto`                 |
| `f_avif`               | AVIF                           | animated WebP               |
| `f_webp`               | WebP                           | animated WebP               |
| `f_gif`                | WebP                           | animated GIF                |
| `f_jpeg`, `f_png`      | that format                    | animated WebP               |

- A chain moves on when the client does not accept the format, when the format is turned off, when the picture is too large for it, or when its encoder reports an error.
- After the last format the client gets the original file, as today. For a GIF that is the original animation. An animated GIF never becomes a still picture, and a GIF with one frame gives a still one.
- AVIF and JPEG XL must be named in `Accept`. A wildcard allows WebP and GIF, not AVIF or JPEG XL, because link previews send only a wildcard.
- With no match or no header the answer is JPEG, or GIF for a `.gif` source, as today.
- Named formats other than `f_jxl` keep sending that format whatever the client accepts, because existing URLs depend on it. With `AVIF_ENABLED=false`, `f_avif` gives WebP, as today.
- `f_auto` and `f_jxl` answer with `Vary: Accept`.
- A worker that crashes or runs out of time ends the chain. The original is served, and the job is not retried for 5 minutes.
- This changes the format for clients that list WebP or JPEG before a better format they also accept, Safari for example. They get the better one.
- An animated WebP source, and a GIF whose path does not end in `.gif`, keep their animation under `f_auto`, `f_jxl` and `f_webp`, if the client accepts WebP: they become animated WebP. The name of the file does not show this, so the worker finds it when it reads the file, stores WebP and the service remembers that answer until it restarts. Until then visitors get the original, which is animated too. The other named formats, and clients without WebP, get a still picture, as today.

- Memory weights are measured again in the service, for the worst case (noise, high quality, transparency).

### 4. Worker processes

- The queue, deduplication, memory weights and permits stay in the server process.
- Transforms and placeholders run in child processes: the same binary started with a `worker` argument, kept alive between jobs, `MAX_CONCURRENT` of them, plus one reserved for placeholders, because a visitor waits for those. The placeholder of a large picture can still wait for memory.
- The server sends the operation, the modifiers and the source bytes over stdin and reads the result from stdout, as length-prefixed frames. Errors are a frame too. Logs go to stderr.
- A worker gets an empty environment, so it never sees the S3 keys. It runs at a lower CPU priority and is the first choice of the out-of-memory killer.
- The server kills a worker after 120 seconds on one job and starts a new one. It also replaces a worker after a crash or a large job.
- A killed or crashed job counts as failed and is not retried for 5 minutes, as today.
- Source bytes exist in both processes while a job runs. The second copy is added to the weight of the job, not to the source budget, which would block small containers.
- A new decision record replaces the one for the rewrite, which rules out child processes and names libwebp as the only image codec in C.

### 5. Large JPEG sources

- The JPEG is decoded at the smallest of 1/2, 1/4 or 1/8 scale that is still at least twice the target in width and height, and then resized. Smaller reductions keep the full decode.
- `zune-jpeg` can do this, in a release ten days old. This step waits for its next release, and includes a fuzz run.

## Delivery

One pull request per step, each passing the contract suite by itself:

1. Request path
2. Animations
3. AVIF, JPEG XL and matched quality
4. Worker processes
5. Scaled JPEG decoding

The release of 2.0.0 waits for step 3, because that step gives AVIF quality its final meaning. Merging to `main` only reaches staging, whose cached AVIF files are then deleted. Until step 4, libaom runs inside the server, as ravif does today; it reads only pixels that the service decoded.

## Checks

- The whole contract suite passes at each step, on the new image.
- Step 1: counts survive `docker stop`; a ban and a finished transform survive `SIGKILL`; the goal for cached images is met, with the load generator in the Docker network.
- Step 2: total bytes of the nine GIFs; largest error per pixel; frames viewed side by side; an animated WebP source, still moving and with its total duration, after a resize; a slow fade from nothing to a full logo ends visible in both GIF and WebP.
- Step 3: mean SSIMULACRA2 of AVIF and JPEG within 4 points of WebP at `q` 70, 80 and 90 on the owner's pictures, and of JPEG XL at 80 and 90. JPEG XL output is decoded by libjxl, with and without transparency. A 12 MP photo gets AVIF at 1 GB. Chrome, Firefox and Safari headers each get a format that browser shows, for `f_auto` and for `f_jxl`. Every row and every reason to move on in the chain table has a contract test, and animated sources still move and keep their total duration in WebP and GIF.
- Step 4: killing a worker during a job leaves `/healthy` at 200 and the next job works. A worker that runs out of memory dies while the server lives. The heavy benchmark completes all jobs the weights accept.
- Step 5: SSIMULACRA2 of at least 90 against a full decode.

## Cloudflare

Cloudflare ignores `Vary: Accept` unless a cache rule says otherwise. Without that rule it would give the first stored format to every browser, and a browser without JPEG XL or AVIF would show a broken image. Before the images are cached there, add a cache rule that varies on `Accept`. The fixed order of the chains makes both modes of that rule, `normalize` and `passthrough`, give the same format.

## Risks

- `jixel`, scaled decoding in `zune-jpeg` and the GIF reducer are new code. The worker processes limit what a fault in them can do.
- libaom adds a C library, about 8 MB and some build time.
- `jixel` is pinned to an exact version. 1,296 edge cases caused no panic, and libjxl and jxl-rs decoded every file tried. Safari itself was not tested.

## Left to the builder

Module layout, frame format details, channel and map sizes, when exactly a job counts as large, and the number of steps in the quality table.
