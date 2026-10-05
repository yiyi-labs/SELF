// RGBA -> BT.601 YUV420 (same math) -> minih264 -> minimp4, then verify with ffmpeg.
// Decisive test for the green-recording bug: encoder/mux vs input.
#define H264E_SVC_API 0
#define MINIMP4_TRANSPORT_INT64 1
#include "../../../entry/src/main/cpp/vendor/minih264/minih264e.h"
#include "../../../entry/src/main/cpp/vendor/minimp4/minimp4.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

static FILE* out;
static int MP4Write(int64_t offset, const void* data, size_t size, void* token) {
    FILE* f = (FILE*)token;
    return fseeko(f, offset, SEEK_SET) || fwrite(data, 1, size, f) != size;
}

static uint8_t clampb(int v) { return v < 0 ? 0 : (v > 255 ? 255 : (uint8_t)v); }

int main(int argc, char** argv) {
    int use_const_input = argc > 2 ? atoi(argv[2]) : 1;
    const char* path = argc > 1 ? argv[1] : "repro.mp4";
    const int w = 540, h = 720;
    H264E_create_param_t p; memset(&p, 0, sizeof(p));
    p.width = w; p.height = h; p.gop = 20; p.const_input_flag = use_const_input;
    p.enableNEON = 0;
    int a = 0, b = 0;
    if (H264E_sizeof(&p, &a, &b)) { printf("sizeof fail\n"); return 1; }
    void* persist = malloc(a + 64); void* scratch = malloc(b + 64);
    if (H264E_init(persist, &p)) { printf("init fail\n"); return 1; }
    out = fopen(path, "wb");
    MP4E_mux_t* mux = MP4E_open(0, 0, out, MP4Write);
    mp4_h26x_writer_t writer; memset(&writer, 0, sizeof(writer));
    if (mp4_h26x_write_init(&writer, mux, w, h, 0)) { printf("track fail\n"); return 1; }
    const int stride = (w + 15) & ~15, chromaStride = (w / 2 + 15) & ~15;
    uint8_t* yuv = malloc(stride * h + chromaStride * h);
    uint8_t* rgba = malloc((size_t)w * h * 4);
    uint8_t* pending = NULL; int pendSize = 0; int64_t pendingTime = 0;
    for (int frame = 0; frame < 48; frame++) {
        // 8 vertical color bars: white,yellow,cyan,green,magenta,red,blue,black + moving edge
        for (int row = 0; row < h; row++) {
            for (int col = 0; col < w; col++) {
                int bar = (col * 8) / w;
                int r, g, bl;
                switch (bar) {
                    case 0: r=235; g=235; bl=235; break;
                    case 1: r=200; g=200; bl=16; break;
                    case 2: r=16; g=200; bl=200; break;
                    case 3: r=16; g=200; bl=16; break;
                    case 4: r=200; g=16; bl=200; break;
                    case 5: r=200; g=16; bl=16; break;
                    case 6: r=16; g=16; bl=200; break;
                    default: r=16; g=16; bl=16; break;
                }
                // moving white marker so P-frames must carry motion
                if (abs(row - ((frame * 7) % h)) < 3) { r = 255; g = 255; bl = 255; }
                uint8_t* px = &rgba[((size_t)row * w + col) * 4];
                px[0] = r; px[1] = g; px[2] = bl; px[3] = 255;
            }
        }
        uint8_t* y = yuv; uint8_t* u = y + stride * h; uint8_t* v = u + chromaStride * h / 2;
        for (int row = 0; row < h; row++) for (int col = 0; col < w; col++) {
            const uint8_t* px = &rgba[((size_t)row * w + col) * 4];
            y[row * stride + col] = clampb(((66 * px[0] + 129 * px[1] + 25 * px[2] + 128) >> 8) + 16);
        }
        for (int row = 0; row < h; row += 2) for (int col = 0; col < w; col += 2) {
            int r = 0, g = 0, bl = 0;
            for (int dy = 0; dy < 2; dy++) for (int dx = 0; dx < 2; dx++) {
                const uint8_t* px = &rgba[((size_t)(row + dy) * w + col + dx) * 4];
                r += px[0]; g += px[1]; bl += px[2];
            }
            r /= 4; g /= 4; bl /= 4;
            u[row / 2 * chromaStride + col / 2] = clampb(((-38 * r - 74 * g + 112 * bl + 128) >> 8) + 128);
            v[row / 2 * chromaStride + col / 2] = clampb(((112 * r - 94 * g - 18 * bl + 128) >> 8) + 128);
        }
        H264E_io_yuv_t in; memset(&in, 0, sizeof(in));
        in.yuv[0] = y; in.yuv[1] = u; in.yuv[2] = v;
        in.stride[0] = stride; in.stride[1] = chromaStride; in.stride[2] = chromaStride;
        H264E_run_param_t rp; memset(&rp, 0, sizeof(rp));
        rp.encode_speed = H264E_SPEED_FASTEST;
        rp.desired_frame_bytes = 60000; rp.qp_min = 16; rp.qp_max = 28;
        unsigned char* coded = NULL; int codedSize = 0;
        if (H264E_encode(persist, scratch, &rp, &in, &coded, &codedSize) || codedSize <= 0) { printf("encode fail f=%d\n", frame); return 1; }
        if (pendSize) { mp4_h26x_write_nal(&writer, pending, pendSize, 40 * 90); }
        pending = malloc(codedSize); memcpy(pending, coded, codedSize); pendSize = codedSize; pendingTime = frame;
        (void)pendingTime;
    }
    if (pendSize) mp4_h26x_write_nal(&writer, pending, pendSize, 40 * 90);
    MP4E_close(mux);
    fclose(out);
    printf("written %s (const_input=%d)\n", path, use_const_input);
    return 0;
}
