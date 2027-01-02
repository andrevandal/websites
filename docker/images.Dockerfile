FROM rust:1.101.0-alpine3.25 AS toolchain
# build-base compiles libwebp, SQLite, aws-lc and mimalloc; nasm assembles the AVIF and JPEG routines.
RUN apk add --no-cache build-base nasm
WORKDIR /app
COPY apps/images/Cargo.toml apps/images/Cargo.lock ./
# A stand-in crate root: `deps` compiles the dependencies against it, in a layer that
# only a manifest change rebuilds. CI keeps layers between runs, not cache mounts.
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo fetch --locked

# Every stage below builds with the release profile, so dependencies and their C code
# compile once per run. Main CI caches this stage (.github/actions/images-deps).
FROM toolchain AS deps
RUN rustup component add clippy rustfmt \
  && cargo build --release --locked \
  && cargo test --release --locked --no-run \
  && cargo clippy --release --all-targets --locked

# moon run images:typecheck
FROM deps AS check
COPY apps/images/src ./src
# COPY keeps the context's mtimes, which can predate the stand-in build and hide the sources.
RUN find src -name '*.rs' -exec touch {} + \
  && cargo fmt --check \
  && cargo clippy --release --all-targets --locked

# moon run images:test
FROM deps AS test
COPY apps/images/src ./src
# The release profile drops these checks; the override turns them back on for this crate
# alone, so the dependencies compiled above are still the ones used.
RUN find src -name '*.rs' -exec touch {} + \
  && cargo test --release --locked \
    --config 'profile.release.package.images.debug-assertions=true' \
    --config 'profile.release.package.images.overflow-checks=true'

FROM deps AS builder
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
