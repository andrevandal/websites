# Images animations: implementation plan

> **For agentic workers:** implement task by task; tick the steps as you go.

**Goal:** smaller and correct animated GIF and WebP output, and animated WebP as a source.

**Architecture:** The GIF writer reuses close palette entries and its LZW step accepts close colors, with an error bound per pixel. Animated WebP feeds libwebp the picture a viewer sees, so slow changes are not lost, and lets it mix lossless and lossy frames. The worker looks at the file itself, not its name, to find an animation.

**Tech stack:** Rust 1.101, `gif`, `libwebp-sys`, `image-webp` (already in `Cargo.lock`).

**Spec:** `specs/2027-01-02-images-performance-design.md`, section "2. Animations" and the last part of "Fallback chains".

## Global constraints

- URL grammar, headers, cache keys, and the formats chosen for `.gif` paths do not change: GIF or animated WebP.
- An animated GIF never becomes a still picture. A source with one frame gives a still one.
- The total duration of an animation does not change. Delays of a GIF source follow the rules of today.
- Limits on canvas, frames, pixels and compressed bytes, and the memory weights, cover the new code for the worst case. Sources are untrusted.
- No GPL or AGPL code, and nothing copied from gifsicle, giflossy or gifski.
- `unsafe` stays inside `transform/webp.rs`.
- Output is the same on every run.

## Review focus

- A slow fade, steps of 1 to 4 levels per frame: the last picture is fully visible in GIF and in WebP.
- A transparent animation where pixels become transparent again.
- A source that ends early or is damaged in a later frame: the frames before it are kept, as for GIF today.
- An animated WebP with small frames at offsets, "do not blend" and "dispose to background" flags.
- Visitors who accept AVIF ask for an animated `.webp` with `f_auto`: they get the animation every time, not only for five minutes.

## Task 1: GIF writer

**Files:** `apps/images/src/transform/gif.rs`, and a new `apps/images/src/transform/lzw.rs` for the LZW step.

Start from the prototype (path in the task text), variant `t4l4`. Take palette thinning, the extra tolerance for unchanged pixels, and the bounded LZW. Leave out its clamp after resizing and its settings struct: the two limits are constants.

- Palette thinning, 4 levels per channel: a color outside flat areas reuses an entry of the shared table or a more frequent color of its frame. A flat color (at least 1 in 400 pixels, as `FLAT_SHARE` today) moves by 1 level at most.
- A pixel counts as unchanged if it is close to what is shown: today's tolerance, widened by the thinning limit when the color is not flat.
- LZW: at each pixel, any index within 4 levels of the wanted color extends the match; flat colors stay exact. Transparent and opaque never stand in for each other.
- `shown` holds what was really written, so errors do not add up.

Steps:

- [ ] Failing tests: every shown pixel is within 8 levels per channel of the resized frame, at every frame, for a gradient, a fade and a noisy clip; flat colors are within 1; a fade from nothing ends within 4 levels of its last frame; transparency is exact; the LZW stream round-trips through the `gif` decoder for 1, 2, 3, 255 and 256 colors, for dictionaries that fill up, and for a 1x1 frame.
- [ ] Implement, see them pass. Keep the existing tests. Change one only if it pins exact bytes or exact colors that the design gives up, and say so.
- [ ] Measure the nine GIFs at widths 376 and 1216: at most 7.9 MB in total (10.57 MB today), and encoding at most 1.6 times as slow as today. Profile and fix if slower.
- [ ] Commit: `perf(images): write smaller animated GIFs`.

## Task 2: animated WebP output

**Files:** `apps/images/src/transform/webp.rs`, `apps/images/src/transform/gif.rs`.

- Set `allow_mixed = 1` in the animation options.
- Keep a picture of what libwebp was last given for each pixel. Replace a pixel only when it differs by more than libwebp's own limit for the quality, and pass that picture on. The limit, from `QualityToMaxDiff` in libwebp's `anim_encode.c`: with `root = sqrt(quality / 100)`, it is `31 * (1 - root) + root`, rounded. A pixel is kept when alpha is equal and `|held - new| * alpha <= limit * 255` for red, green and blue.
- The size accounting (`MAX_WEBP_BYTES`) works on the picture that is passed on.

Steps:

- [ ] Failing test: a logo that fades in over 64 frames is visible in the last frame, within the limit plus what lossy WebP costs. It fails today.
- [ ] Implement, see it pass. Check that mixed mode cannot pass the worst case per pixel that the accounting assumes; raise the constant if it can.
- [ ] Commit: `fix(images): keep slow fades in animated WebP`.

## Task 3: animated sources by content

**Files:** `apps/images/src/transform/{mod,gif,still}.rs`, `apps/images/src/jobs.rs`, `apps/images/src/app.rs`, `Cargo.toml`.

- `Clip` also reads animated WebP through `image-webp`: composed canvases, delays in milliseconds, and the loop count. Delays of a WebP source pass to WebP output unchanged. GIF output rounds them to hundredths and carries the rest over, so the total stays right.
- An embedded color profile is handled as for still pictures.
- `plan` no longer takes `gif_source`. WebP output is animated when the source has two frames or more, whatever its name.
- A job for `f_auto` that resolved to AVIF, where the client also accepts WebP, switches to WebP when the source is animated. This uses the switch that exists for pictures too large for AVIF.
- The service remembers such a switch until it restarts, in a set of its own, at most 10,000 entries, cleared when full (`shortcut:` comment). Failures keep their five minutes.
- `f_jpeg`, `f_png`, `f_avif`, and clients without WebP keep getting a still picture from an animated WebP.

Steps:

- [ ] Failing unit tests: frames, total duration and loop count survive WebP to WebP with a resize; frames at offsets with each blend and dispose flag compose as libwebp's own animation decoder or a hand-built expectation says; a damaged third frame keeps two; a one-frame animated file gives a still; limits hold (canvas, frame count, total pixels).
- [ ] Failing contract tests: `f_webp` and `f_auto` (Accept `image/avif,image/webp,*/*`) on an animated `.webp`, and on a GIF served without `.gif` in its path, give animated WebP; `f_png` gives a still; a remembered switch holds after other formats were asked for.
- [ ] Implement, see them pass. Measure peak memory of an animated WebP source at the canvas limit against its weight.
- [ ] README: animation section, limits table, format table.
- [ ] Commit: `feat(images): keep animated WebP sources animated`.

## Verification

- `docker build --target check` and `--target test`, and the whole contract suite.
- Table of the nine GIFs at both widths, GIF and WebP output, before and after: bytes, time, largest error per pixel against the resized frame.
- Contact sheets, before and after, of the last frame and the worst frame of each file, for a look by eye.
