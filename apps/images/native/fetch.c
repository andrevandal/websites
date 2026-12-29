// Blood's TLS is unaudited, so outbound HTTP and S3 (SigV4) go through libcurl.
#include <curl/curl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  unsigned char *data;
  size_t len, cap;
  uint64_t max;
  long status;
  CURLcode code;
  long long mtime;
  char etag[256];
  char error[CURL_ERROR_SIZE];
} Resp;

static pthread_once_t init_once = PTHREAD_ONCE_INIT;
static void init(void) { curl_global_init(CURL_GLOBAL_DEFAULT); }

static char *dup_slice(const uint8_t *p, size_t n) {
  char *s = malloc(n + 1);
  if (!s) return NULL;
  if (n) memcpy(s, p, n);
  s[n] = 0;
  return s;
}

static size_t on_body(char *p, size_t size, size_t n, void *user) {
  Resp *r = user;
  size_t add = size * n;
  if (add > r->max - r->len) {
    r->code = CURLE_FILESIZE_EXCEEDED;
    return 0;
  }
  if (r->len + add > r->cap) {
    size_t cap = r->cap ? r->cap : 16384;
    while (cap < r->len + add) cap *= 2;
    unsigned char *data = realloc(r->data, cap);
    if (!data) {
      r->code = CURLE_OUT_OF_MEMORY;
      return 0;
    }
    r->data = data;
    r->cap = cap;
  }
  memcpy(r->data + r->len, p, add);
  r->len += add;
  return add;
}

static size_t on_header(char *p, size_t size, size_t n, void *user) {
  Resp *r = user;
  size_t len = size * n;
  if (len >= 5 && !strncmp(p, "HTTP/", 5)) r->etag[0] = 0;
  if (len > 5 && !strncasecmp(p, "etag:", 5)) {
    const char *v = p + 5, *end = p + len;
    while (v < end && (*v == ' ' || *v == '\t')) v++;
    while (end > v && (end[-1] == '\r' || end[-1] == '\n' || end[-1] == ' ')) end--;
    size_t vn = (size_t)(end - v);
    if (vn < sizeof r->etag) {
      memcpy(r->etag, v, vn);
      r->etag[vn] = 0;
    }
  }
  return len;
}

// sigv4 empty: a plain fetch that follows redirects. Otherwise a signed S3 request.
uint64_t img_http_request(const uint8_t *method, size_t method_len, const uint8_t *url, size_t url_len,
                          const uint8_t *sigv4, size_t sigv4_len, const uint8_t *userpwd, size_t userpwd_len,
                          const uint8_t *content_type, size_t content_type_len, const uint8_t *body,
                          size_t body_len, uint64_t max_bytes, uint32_t timeout_s) {
  pthread_once(&init_once, init);
  Resp *r = calloc(1, sizeof *r);
  if (!r) return 0;
  r->max = max_bytes;
  r->mtime = -1;

  char *m = dup_slice(method, method_len), *u = dup_slice(url, url_len);
  char *sig = dup_slice(sigv4, sigv4_len), *up = dup_slice(userpwd, userpwd_len);
  char type[128];
  snprintf(type, sizeof type, "Content-Type: %.*s", (int)content_type_len, (const char *)content_type);
  CURL *h = curl_easy_init();
  struct curl_slist *headers = NULL;
  if (!h || !m || !u || !sig || !up) {
    r->code = CURLE_OUT_OF_MEMORY;
    goto done;
  }

  curl_easy_setopt(h, CURLOPT_URL, u);
  curl_easy_setopt(h, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(h, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(h, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(h, CURLOPT_SSL_VERIFYPEER, 1L);
  curl_easy_setopt(h, CURLOPT_SSL_VERIFYHOST, 2L);
  curl_easy_setopt(h, CURLOPT_CONNECTTIMEOUT, timeout_s < 10 ? (long)timeout_s : 10L);
  curl_easy_setopt(h, CURLOPT_TIMEOUT, (long)timeout_s);
  curl_easy_setopt(h, CURLOPT_FILETIME, 1L);
  curl_easy_setopt(h, CURLOPT_USERAGENT, "omr-images/2");
  curl_easy_setopt(h, CURLOPT_ERRORBUFFER, r->error);
  curl_easy_setopt(h, CURLOPT_WRITEFUNCTION, on_body);
  curl_easy_setopt(h, CURLOPT_WRITEDATA, r);
  curl_easy_setopt(h, CURLOPT_HEADERFUNCTION, on_header);
  curl_easy_setopt(h, CURLOPT_HEADERDATA, r);
  if (!sig[0]) {
    // Refused together with SigV4, so S3 keys must not hold dot segments.
    curl_easy_setopt(h, CURLOPT_PATH_AS_IS, 1L);
    curl_easy_setopt(h, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(h, CURLOPT_MAXREDIRS, 5L);
    curl_easy_setopt(h, CURLOPT_ACCEPT_ENCODING, "");
  } else {
    curl_easy_setopt(h, CURLOPT_AWS_SIGV4, sig);
    curl_easy_setopt(h, CURLOPT_USERPWD, up);
    headers = curl_slist_append(headers, "x-amz-content-sha256: UNSIGNED-PAYLOAD");
  }
  if (!strcmp(m, "PUT")) {
    curl_easy_setopt(h, CURLOPT_CUSTOMREQUEST, "PUT");
    curl_easy_setopt(h, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)body_len);
    curl_easy_setopt(h, CURLOPT_POSTFIELDS, body_len ? (const char *)body : "");
    headers = curl_slist_append(headers, type);
    headers = curl_slist_append(headers, "Expect:");
  }
  curl_easy_setopt(h, CURLOPT_HTTPHEADER, headers);

  CURLcode code = curl_easy_perform(h);
  if (r->code == CURLE_OK) r->code = code;
  curl_easy_getinfo(h, CURLINFO_RESPONSE_CODE, &r->status);
  curl_off_t mtime = -1;
  if (curl_easy_getinfo(h, CURLINFO_FILETIME_T, &mtime) == CURLE_OK) r->mtime = mtime;

done:
  curl_slist_free_all(headers);
  if (h) curl_easy_cleanup(h);
  free(m);
  free(u);
  free(sig);
  free(up);
  return (uint64_t)(uintptr_t)r;
}

// The region Bun's S3Client read from the environment; empty when unset.
uint64_t img_s3_region(uint8_t *out, size_t cap) {
  const char *s = getenv("S3_REGION");
  if (!s || !*s) s = getenv("AWS_REGION");
  if (!s) return 0;
  size_t n = strlen(s);
  if (n > cap) n = cap;
  if (n) memcpy(out, s, n);
  return n;
}

#define RESP(h) ((Resp *)(uintptr_t)(h))

// HTTP status of a completed transfer, else the negated CURLcode.
int64_t img_http_status(uint64_t h) {
  if (!h) return -(int64_t)CURLE_OUT_OF_MEMORY;
  return RESP(h)->code == CURLE_OK ? RESP(h)->status : -(int64_t)RESP(h)->code;
}

uint64_t img_http_body_len(uint64_t h) { return h ? RESP(h)->len : 0; }

static uint64_t copy_out(const void *src, size_t n, uint8_t *out, size_t cap) {
  if (n > cap) n = cap;
  if (n) memcpy(out, src, n);
  return n;
}

uint64_t img_http_body(uint64_t h, uint8_t *out, size_t cap) {
  return h ? copy_out(RESP(h)->data, RESP(h)->len, out, cap) : 0;
}

uint64_t img_http_etag(uint64_t h, uint8_t *out, size_t cap) {
  return h ? copy_out(RESP(h)->etag, strlen(RESP(h)->etag), out, cap) : 0;
}

uint64_t img_http_error(uint64_t h, uint8_t *out, size_t cap) {
  if (!h) return 0;
  // The write error libcurl records for an oversized body names the wrong cause.
  const char *s = RESP(h)->error[0] && RESP(h)->code != CURLE_FILESIZE_EXCEEDED ? RESP(h)->error
                                                                              : curl_easy_strerror(RESP(h)->code);
  return copy_out(s, strlen(s), out, cap);
}

// Last-Modified in epoch seconds, -1 when absent.
int64_t img_http_mtime(uint64_t h) { return h ? RESP(h)->mtime : -1; }

void img_http_free(uint64_t h) {
  if (!h) return;
  free(RESP(h)->data);
  free(RESP(h));
}
