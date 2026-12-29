FROM debian:trixie-slim AS toolchain
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl git clang lld libssl-dev libwebp-dev libavif-dev libpng-dev liblcms2-dev libcurl4-openssl-dev \
  && rm -rf /var/lib/apt/lists/*
ARG BLOOD_VERSION=0.0.26
ARG BLOOD_SHA256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6
RUN curl -fsSL -o /tmp/blood.tar.gz \
    "https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-x86_64.tar.gz" \
  && echo "${BLOOD_SHA256}  /tmp/blood.tar.gz" | sha256sum -c - \
  && mkdir /opt/blood \
  && tar -xzf /tmp/blood.tar.gz -C /opt/blood \
  && rm /tmp/blood.tar.gz
ENV PATH=/opt/blood:$PATH
WORKDIR /app
COPY apps/images/package.blood apps/images/package.lock ./
RUN blood pkg fetch
COPY apps/images/native ./native
COPY apps/images/src ./src

# moon run images:typecheck
FROM toolchain AS check
RUN blood check && blood lint

# moon run images:test
FROM toolchain AS test
RUN blood test

FROM toolchain AS builder
RUN blood build --release -o /images

FROM debian:trixie-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates wget libwebp7 libwebpmux3 libavif16 libpng16-16t64 liblcms2-2 libcurl4t64 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data/cache /data/images /data/kv
ENV PORT=3000
ENV FS_DIR=/data/images
ENV LOCAL_CACHE_DIR=/data/cache
ENV KV_PATH=/data/kv/kv.db
WORKDIR /app
COPY apps/images/public ./public
COPY --from=builder /images ./images
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD wget --spider -q http://127.0.0.1:3000/healthy || exit 1
CMD ["/app/images"]
