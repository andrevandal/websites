# Write the images service in Rust

## Context

The images service ran on Bun with Hono, Bun.Image, sharp and an embedded job queue. It worked, but Bun.Image left gaps on Linux: no AVIF encoder, no GIF encoder and no crop or composite step, so the service needed sharp beside it and always answered WebP where AVIF was asked for. It is small, sits behind one HTTP contract and is released on its own, so it can be rewritten without touching anything else.

## Decision

The service is written in Rust and released as a breaking major version. The HTTP contract, cache keys, cache layout and environment variable names stay as they were.

Rust crates do HTTP, decoding, resizing, color profiles and JPEG, PNG, GIF and AVIF output, and TLS is rustls with aws-lc. The C code compiled into the binary is libwebp, SQLite, aws-lc's crypto and the mimalloc allocator. libwebp is the only image codec among them: the lossy WebP encoder written in Rust is licensed as AGPL or commercial. The common GIF quantizer is GPL, so GIF output does not use it.

A transform runs on a blocking thread. A panic fails that one transform, so no child process is needed. The job queue lives in memory.

A black-box contract suite in TypeScript tests the running container and is the check on the behavior.

## Alternatives rejected

- **Blood.** It was built and compared on a separate branch and works, but it is pre-alpha, promises no backward compatibility and its TLS is unaudited.
- **libvips bindings.** They put a large C library and its system packages back into the image.
- **Staying on Bun.** It keeps the codec gaps and the second image library. It remains the fallback, since the previous major version stays published.
- **No C image codec.** It would mean lossless WebP only.

## Consequences

- The runtime image carries one native binary instead of a JavaScript runtime.
- AVIF responses are real, and cost more processor time than the WebP they replace.
- A crash outside a panic, such as a fault inside libwebp or running out of memory, stops the server, and the container restart policy brings it back.
- A running transform cannot be killed.
- Queued jobs are lost on restart; the next request for the image queues them again.
- A dependency change recompiles every crate in the image build.
- The shared coverage report no longer sees this service.
