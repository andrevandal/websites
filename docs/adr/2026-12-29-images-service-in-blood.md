# Write the images service in Blood

## Context

The images service ran on Bun with Hono, Bun.Image, sharp and an embedded job queue. It worked. We wanted to learn what moving a real service to a young native language changes, and this one is a good subject: it is small, it sits behind one HTTP contract, no other project imports its code, and it is released on its own.

Bun.Image also left gaps on Linux. It has no AVIF encoder there, no GIF encoder and no crop or composite step, so the service needed sharp beside it and always answered WebP where AVIF was asked for.

Blood is a pre-alpha language. Its authors promise no backward compatibility and advise against using its cryptography and TLS in production.

## Decision

The service is written in Blood and released as a breaking major version. The HTTP contract, cache keys, cache layout and environment variable names stay as they were, so clients and stored objects are unaffected.

Blood owns HTTP, routing, abuse protection, the key-value store, the queue, decoding, resizing, and JPEG, PNG and GIF output. Audited C libraries do what Blood should not or cannot do: libcurl makes every outbound connection and signs object storage requests, libwebp writes lossy and animated WebP, libavif writes AVIF, libpng writes PNG at a chosen compression level, and Little CMS converts embedded color profiles.

Each transform runs in a child process of the same binary, with a time limit. A Blood runtime trap ends the whole process, so one bad image must never be able to stop the server.

The toolchain is pinned by version and checksum inside the container build. Moon tasks run through that build, so contributors and runners need Docker and nothing else.

A black-box contract suite in TypeScript tests the running container. It passed against the previous implementation before it was used on this one.

## Alternatives rejected

- **Blood with no C libraries.** Its WebP encoder is lossless only, it cannot write AVIF or animations, and its TLS is unaudited.
- **Blood in front of sharp.** It keeps the runtime this change removes and adds a second one.
- **Rust or Go.** Either is the safer choice for a rewrite, but the goal was to learn about Blood.
- **Staying on Bun.** It remains the fallback: the contract suite is independent of the implementation, and the previous major version stays published.

## Consequences

- The runtime image carries one native binary and a few system libraries instead of a JavaScript runtime.
- AVIF responses are real, and cost more processor time than the WebP they replace.
- Queued jobs live in memory. A restart loses them, and the next request for the image queues it again.
- Every Blood upgrade can break the source. The pinned version changes on purpose, with the contract suite as the check.
- Fewer people know Blood than TypeScript, and editor and CI support is thin.
- The listener accepts IPv4 only, and the shared coverage report no longer sees this service.
