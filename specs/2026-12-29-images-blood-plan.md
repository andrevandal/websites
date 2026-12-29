# Images service v2 in Blood

## Intent

Replace the Bun, Hono and sharp implementation of `apps/images` with one written in [Blood](https://github.com/anomalyco/blood) 0.0.26, to learn what a young native language changes. Only the images application changes. The HTTP contract stays, so no website or shared package needs an edit. The release is a breaking 2.0.0.

## Approach

Three ways were considered.

- **All Blood.** Rejected: Blood encodes WebP losslessly only, has no AVIF encoder, cannot encode animations, and its TLS is unaudited.
- **Blood logic with audited C libraries at the edges (chosen).** Blood owns HTTP, routing, security, the KV store, the queue, decoding, resizing, JPEG, PNG and GIF output. libwebp, libavif, libpng, Little CMS and libcurl are reached through a small C shim.
- **Blood front, sharp behind.** Rejected: it keeps the runtime this experiment wants to remove.

## Contract that must not change

URL grammar, modifier parsing, cache keys, status codes, JSON error bodies, cache headers, environment variable names, the KV schema, port, data paths and the image name.

## Design

- `types.blood` holds the data and the service seams: `Kv`, `Fetch`, `Cache`, `Transformer` and `Jobs`.
- The server accepts sockets itself and feeds `http.Conn`, because `pkg/http` exposes no peer address and its router rejects `%2F`.
- A bounded task pool serves connections. A second one, `MAX_CONCURRENT` wide, runs transforms.
- Each transform runs in a child process of the same binary. A Blood runtime trap ends the process, so an unreadable image must not be able to end the server.
- The queue lives in memory. A lost job is queued again by the next request for that image.
- Moon tasks build the Dockerfile's `test` and `runtime` stages, so no host or runner needs a Blood toolchain.

## Tasks

1. Pure logic: configuration, modifiers, paths, cache keys, negotiation, blocklist, client address, health.
2. Transforms: codec shim, pipeline, EXIF orientation, ThumbHash placeholder, animated GIF, child process.
3. Storage and network: KV, bans, fetch, S3, local cache, hot cache, sources, queue.
4. Black-box contract suite in TypeScript, proven against v1 first, then run against v2.
5. Server, entry point, Dockerfile, Moon tasks, documentation, decision record.
6. Comparison of behavior, output, image size, latency, throughput and memory between v1 and v2.
