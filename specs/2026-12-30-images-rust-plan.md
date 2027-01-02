# Images service v2 in Rust

## Intent

Replace the Bun, Hono and sharp implementation of `apps/images` with one written in Rust. This is the alternative to the Blood rewrite: same HTTP contract, same contract suite, a stable language with maintained libraries. Only one of the two should merge. Only the images application changes. The release is a breaking 2.0.0.

## Approach

Three ways were considered.

- **Rust with libvips.** Rejected: closest to sharp's output, but it brings back a large C dependency tree and needs process isolation for codec crashes.
- **Rust crates, with C where no usable crate exists (chosen).** libwebp writes WebP, SQLite holds the KV store, aws-lc does the TLS crypto and mimalloc allocates. All are compiled in, so the binary needs no system libraries. The Rust encoder for lossy WebP is AGPL or commercial, and the usual GIF quantizer is GPL.
- **No C image codec.** Rejected for the license reasons above.

## Contract that must not change

URL grammar, modifier parsing, cache keys, status codes, JSON error bodies, cache headers, environment variable names, the KV schema, port, data paths and the image name.

## Design

- One Tokio process. Axum routes, Hyper serves connections with header and write timeouts, Reqwest with rustls (aws-lc) makes outbound requests.
- Transforms run on blocking threads, `MAX_CONCURRENT` wide. A panic fails that transform only, so no child process is needed.
- The queue lives in memory. A lost job is queued again by the next request for that image.
- Animated GIF output uses the frame differencing and shared palette worked out for the Blood version.
- Moon tasks build stages of the Dockerfile, so no host or runner needs a Rust toolchain.

## Tasks

1. Server: configuration, paths, modifiers, negotiation, abuse protection, KV, sources, caches, queue, routes.
2. Transforms: still pipeline, orientation, color profiles, encoders, placeholder, animated GIF and WebP.
3. Dockerfile, Moon tasks, package files, documentation, decision record.
4. Contract suite against 1.x and the Rust container.
5. Benchmarks of 1.x, Blood and Rust, and the nine GIFs of a real site.
