FROM rust:1.101.0-alpine3.25 AS toolchain
# build-base compiles libwebp, SQLite, aws-lc and mimalloc; nasm assembles the AVIF and JPEG routines.
RUN apk add --no-cache build-base nasm
WORKDIR /app
COPY apps/images/Cargo.toml apps/images/Cargo.lock ./
# A stand-in crate root: each stage compiles the dependencies against it, in a layer
# that only a manifest change rebuilds. CI's registry cache keeps layers, not cache mounts.
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo fetch --locked

# moon run images:typecheck
FROM toolchain AS check
RUN rustup component add clippy rustfmt && cargo clippy --all-targets --locked
COPY apps/images/src ./src
# COPY keeps the context's mtimes, which can predate the stand-in build and hide the sources.
RUN find src -name '*.rs' -exec touch {} + \
  && cargo fmt --check \
  && cargo clippy --all-targets --locked

# moon run images:test
FROM toolchain AS test
RUN cargo test --locked
COPY apps/images/src ./src
RUN find src -name '*.rs' -exec touch {} + && cargo test --locked

FROM toolchain AS builder
RUN cargo build --release --locked
# The binary contains these crates, and their licenses ask for the notices to travel with it.
RUN { echo 'This software is based in part on the work of the Independent JPEG Group.'; \
    cd /usr/local/cargo/registry/src/*/ \
    && find . -maxdepth 4 -type f \( -iname 'licen[sc]e*' -o -iname 'copying*' -o -iname 'notice*' \) \
    | sort | while read -r f; do printf '\n==== %s\n\n' "${f#./}"; cat "$f"; done; } > /THIRD_PARTY_LICENSES
COPY apps/images/src ./src
RUN find src -name '*.rs' -exec touch {} + \
  && cargo build --release --locked \
  && cp target/release/images /images

FROM alpine:3.25 AS runtime
RUN apk add --no-cache ca-certificates \
  && mkdir -p /data/cache /data/images /data/kv
ENV PORT=3000
ENV FS_DIR=/data/images
ENV LOCAL_CACHE_DIR=/data/cache
ENV KV_PATH=/data/kv/kv.db
WORKDIR /app
COPY apps/images/public ./public
COPY --from=builder /images /THIRD_PARTY_LICENSES ./
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD wget --spider -q http://127.0.0.1:3000/healthy || exit 1
CMD ["/app/images"]
