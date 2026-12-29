/* PNG (with a zlib level), WebP, animated WebP and AVIF encoders behind a flat ABI. Pixels are straight RGBA8. */
#include <setjmp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <avif/avif.h>
#include <lcms2.h>
#include <png.h>
#include <webp/encode.h>
#include <webp/mux.h>

static int raster_ok(size_t n, uint32_t w, uint32_t h, uint32_t max_side) {
  return w > 0 && h > 0 && w <= max_side && h <= max_side && n == (size_t)w * h * 4;
}

/* Converts RGBA in place from an RGB profile to sRGB, leaving alpha. Non-zero: pixels untouched. */
int img_icc_to_srgb(uint8_t *px, size_t n, const uint8_t *icc, size_t icc_len) {
  if (n % 4 || n / 4 > UINT32_MAX || !icc_len || icc_len > UINT32_MAX) return -1;
  cmsHPROFILE in = cmsOpenProfileFromMem(icc, (cmsUInt32Number)icc_len);
  if (!in) return -1;
  int res = -1;
  cmsHPROFILE out = NULL;
  cmsHTRANSFORM t = NULL;
  char name[128] = "";
  if (cmsGetColorSpace(in) != cmsSigRgbData) goto done;
  /* Already sRGB by name: converting would change nothing. */
  cmsGetProfileInfoASCII(in, cmsInfoDescription, "en", "US", name, sizeof name);
  if (strstr(name, "sRGB")) goto done;
  out = cmsCreate_sRGBProfile();
  if (!out) goto done;
  t = cmsCreateTransform(in, TYPE_RGBA_8, out, TYPE_RGBA_8, INTENT_PERCEPTUAL, cmsFLAGS_COPY_ALPHA);
  if (!t) goto done;
  cmsDoTransform(t, px, px, (cmsUInt32Number)(n / 4));
  res = 0;
done:
  if (t) cmsDeleteTransform(t);
  if (out) cmsCloseProfile(out);
  cmsCloseProfile(in);
  return res;
}

typedef struct {
  uint8_t *out;
  size_t cap, len;
} sink;

static void sink_write(png_structp png, png_bytep data, size_t n) {
  sink *s = png_get_io_ptr(png);
  if (n > s->cap - s->len) png_error(png, "png output buffer is full");
  memcpy(s->out + s->len, data, n);
  s->len += n;
}

static void sink_flush(png_structp png) { (void)png; }

/* RGB when opaque, else RGBA, as image.png_encode does; `level` is zlib 0-9. */
int64_t img_png(const uint8_t *px, size_t n, uint32_t w, uint32_t h, int level, uint8_t *out, size_t cap) {
  if (!raster_ok(n, w, h, 65535) || level < 0 || level > 9) return -1;
  int opaque = 1;
  for (size_t i = 3; opaque && i < n; i += 4) opaque = px[i] == 255;
  sink s = {out, cap, 0};
  png_structp png = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, NULL);
  if (!png) return -1;
  png_infop info = png_create_info_struct(png);
  if (!info || setjmp(png_jmpbuf(png))) {
    png_destroy_write_struct(&png, &info);
    return -1;
  }
  png_set_write_fn(png, &s, sink_write, sink_flush);
  png_set_compression_level(png, level);
  png_set_IHDR(png, info, w, h, 8, opaque ? PNG_COLOR_TYPE_RGB : PNG_COLOR_TYPE_RGBA, PNG_INTERLACE_NONE,
               PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
  png_write_info(png, info);
  if (opaque) png_set_filler(png, 0, PNG_FILLER_AFTER);
  for (uint32_t y = 0; y < h; y++) png_write_row(png, px + (size_t)y * w * 4);
  png_write_end(png, info);
  png_destroy_write_struct(&png, &info);
  return (int64_t)s.len;
}

int64_t img_webp(const uint8_t *px, size_t n, uint32_t w, uint32_t h, float q, uint8_t *out, size_t cap) {
  if (!raster_ok(n, w, h, WEBP_MAX_DIMENSION)) return -1;
  uint8_t *o = NULL;
  size_t len = WebPEncodeRGBA(px, (int)w, (int)h, (int)w * 4, q, &o);
  int64_t res = -1;
  if (len && len <= cap) {
    memcpy(out, o, len);
    res = (int64_t)len;
  }
  WebPFree(o);
  return res;
}

int64_t img_avif(const uint8_t *px, size_t n, uint32_t w, uint32_t h, int q, int speed, uint8_t *out, size_t cap) {
  if (!raster_ok(n, w, h, 65535)) return -1;
  int64_t res = -1;
  avifRWData data = AVIF_DATA_EMPTY;
  avifEncoder *enc = NULL;
  avifImage *image = avifImageCreate(w, h, 8, AVIF_PIXEL_FORMAT_YUV420);
  if (!image) return -1;
  avifRGBImage rgb;
  avifRGBImageSetDefaults(&rgb, image);
  rgb.pixels = (uint8_t *)px;
  rgb.rowBytes = w * 4;
  if (avifImageRGBToYUV(image, &rgb) != AVIF_RESULT_OK) goto done;
  enc = avifEncoderCreate();
  if (!enc) goto done;
  enc->quality = q;
  enc->qualityAlpha = q;
  enc->speed = speed;
  enc->maxThreads = 4;
  enc->autoTiling = AVIF_TRUE;
  if (avifEncoderWrite(enc, image, &data) != AVIF_RESULT_OK) goto done;
  if (data.size <= cap) {
    memcpy(out, data.data, data.size);
    res = (int64_t)data.size;
  }
done:
  avifRWDataFree(&data);
  if (enc) avifEncoderDestroy(enc);
  avifImageDestroy(image);
  return res;
}

typedef struct {
  WebPAnimEncoder *enc;
  WebPData data;
  uint32_t w, h;
} anim;

/* The handle is owned by the caller and released by img_anim_free. 0 means failure. */
uint64_t img_anim_new(uint32_t w, uint32_t h, int loop) {
  if (!w || !h || w > WEBP_MAX_DIMENSION || h > WEBP_MAX_DIMENSION) return 0;
  anim *a = calloc(1, sizeof *a);
  if (!a) return 0;
  WebPAnimEncoderOptions o;
  if (WebPAnimEncoderOptionsInit(&o)) {
    o.anim_params.loop_count = loop;
    a->enc = WebPAnimEncoderNew((int)w, (int)h, &o);
  }
  if (!a->enc) {
    free(a);
    return 0;
  }
  a->w = w;
  a->h = h;
  return (uint64_t)(uintptr_t)a;
}

int img_anim_add(uint64_t handle, const uint8_t *px, size_t n, int ts_ms, float q) {
  anim *a = (anim *)(uintptr_t)handle;
  if (!a || n != (size_t)a->w * a->h * 4) return -1;
  WebPConfig config;
  WebPPicture pic;
  if (!WebPConfigInit(&config) || !WebPPictureInit(&pic)) return -1;
  config.quality = q;
  pic.use_argb = 1;
  pic.width = (int)a->w;
  pic.height = (int)a->h;
  int ok = WebPPictureImportRGBA(&pic, px, (int)a->w * 4) && WebPAnimEncoderAdd(a->enc, &pic, ts_ms, &config);
  WebPPictureFree(&pic);
  return ok ? 0 : -1;
}

/* Assembles the animation and returns its size; img_anim_take copies it out. */
int64_t img_anim_finish(uint64_t handle, int end_ts_ms) {
  anim *a = (anim *)(uintptr_t)handle;
  if (!a || !WebPAnimEncoderAdd(a->enc, NULL, end_ts_ms, NULL)) return -1;
  WebPDataClear(&a->data);
  if (!WebPAnimEncoderAssemble(a->enc, &a->data)) return -1;
  return (int64_t)a->data.size;
}

int img_anim_take(uint64_t handle, uint8_t *out, size_t cap) {
  anim *a = (anim *)(uintptr_t)handle;
  if (!a || !a->data.size || a->data.size > cap) return -1;
  memcpy(out, a->data.bytes, a->data.size);
  return 0;
}

void img_anim_free(uint64_t handle) {
  anim *a = (anim *)(uintptr_t)handle;
  if (!a) return;
  WebPDataClear(&a->data);
  WebPAnimEncoderDelete(a->enc);
  free(a);
}
