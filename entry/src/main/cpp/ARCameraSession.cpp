#include "ARCameraSession.h"
#include "SpatialReconstruction.h"
#include <napi/native_api.h>
#include <hilog/log.h>
#include <ar/ar_engine_core.h>
#include <dlfcn.h>
#include <unistd.h>
#include <chrono>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <atomic>
#include <vector>
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <GLES2/gl2ext.h>
#include <native_window/external_window.h>

namespace self {
namespace {
using Json = nlohmann::json;

// ---------- runtime-resolved AREngine API (compile-time types, runtime symbols) ----------
struct ArApi {
    decltype(&HMS_AREngine_CheckSupported) check = nullptr;
    decltype(&HMS_AREngine_ARSession_Create) sessionCreate = nullptr;
    decltype(&HMS_AREngine_ARSession_Destroy) sessionDestroy = nullptr;
    decltype(&HMS_AREngine_ARSession_Stop) sessionStop = nullptr;
    decltype(&HMS_AREngine_ARSession_Resume) sessionResume = nullptr;
    decltype(&HMS_AREngine_ARSession_Pause) sessionPause = nullptr;
    decltype(&HMS_AREngine_ARSession_Update) update = nullptr;
    decltype(&HMS_AREngine_ARSession_Configure) configure = nullptr;
    decltype(&HMS_AREngine_ARSession_SetCameraGLTexture) setCameraTexture = nullptr;
    decltype(&HMS_AREngine_ARSession_SetDisplayGeometry) setDisplayGeometry = nullptr;
    decltype(&HMS_AREngine_ARConfig_Create) configCreate = nullptr;
    decltype(&HMS_AREngine_ARConfig_Destroy) configDestroy = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetARType) setArType = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetFocusMode) setFocusMode = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetUpdateMode) setUpdateMode = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetCameraPreviewMode) setPreviewMode = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetImageStreamMode) setImageStreamMode = nullptr;
    decltype(&HMS_AREngine_ARConfig_SetCameraLensFacing) setLensFacing = nullptr;
    decltype(&HMS_AREngine_ARFrame_Create) frameCreate = nullptr;
    decltype(&HMS_AREngine_ARFrame_Destroy) frameDestroy = nullptr;
    decltype(&HMS_AREngine_ARFrame_AcquireCamera) acquireCamera = nullptr;
    decltype(&HMS_AREngine_ARFrame_AcquireCameraImage) acquireCameraImage = nullptr;
    decltype(&HMS_AREngine_ARCamera_Release) cameraRelease = nullptr;
    decltype(&HMS_AREngine_ARCamera_GetTrackingState) trackingState = nullptr;
    decltype(&HMS_AREngine_ARImage_Release) imageRelease = nullptr;
    decltype(&HMS_AREngine_ARImage_GetWidth) imageWidth = nullptr;
    decltype(&HMS_AREngine_ARImage_GetHeight) imageHeight = nullptr;
    decltype(&HMS_AREngine_ARImage_GetTimestamp) imageTimestamp = nullptr;
    decltype(&HMS_AREngine_ARImage_GetPlaneCount) planeCount = nullptr;
    decltype(&HMS_AREngine_ARImage_GetPlaneData) planeData = nullptr;
    decltype(&HMS_AREngine_ARImage_GetPlanePixelStride) planePixelStride = nullptr;
    decltype(&HMS_AREngine_ARImage_GetPlaneRowStride) planeRowStride = nullptr;
    bool loaded = false;
    bool complete() const {
        return check && sessionCreate && sessionDestroy && sessionStop && sessionResume && sessionPause &&
            update && configure && setCameraTexture && setDisplayGeometry && configCreate && configDestroy &&
            setArType && setFocusMode && setUpdateMode && setPreviewMode && setImageStreamMode && setLensFacing &&
            frameCreate && frameDestroy && acquireCamera && acquireCameraImage && cameraRelease && trackingState &&
            imageRelease && imageWidth && imageHeight && imageTimestamp && planeCount && planeData &&
            planePixelStride && planeRowStride;
    }
};
ArApi loadArApi() {
    ArApi a;
    static void* library = dlopen("libarengine_ndk.z.so", RTLD_NOW | RTLD_LOCAL);
    a.loaded = library != nullptr;
    if (!library) return a;
#define AR(field, symbol) a.field = reinterpret_cast<decltype(a.field)>(dlsym(library, #symbol))
    AR(check, HMS_AREngine_CheckSupported);
    AR(sessionCreate, HMS_AREngine_ARSession_Create); AR(sessionDestroy, HMS_AREngine_ARSession_Destroy);
    AR(sessionStop, HMS_AREngine_ARSession_Stop); AR(sessionResume, HMS_AREngine_ARSession_Resume);
    AR(sessionPause, HMS_AREngine_ARSession_Pause); AR(update, HMS_AREngine_ARSession_Update);
    AR(configure, HMS_AREngine_ARSession_Configure);
    AR(setCameraTexture, HMS_AREngine_ARSession_SetCameraGLTexture);
    AR(setDisplayGeometry, HMS_AREngine_ARSession_SetDisplayGeometry);
    AR(configCreate, HMS_AREngine_ARConfig_Create); AR(configDestroy, HMS_AREngine_ARConfig_Destroy);
    AR(setArType, HMS_AREngine_ARConfig_SetARType); AR(setFocusMode, HMS_AREngine_ARConfig_SetFocusMode);
    AR(setUpdateMode, HMS_AREngine_ARConfig_SetUpdateMode);
    AR(setPreviewMode, HMS_AREngine_ARConfig_SetCameraPreviewMode);
    AR(setImageStreamMode, HMS_AREngine_ARConfig_SetImageStreamMode);
    AR(setLensFacing, HMS_AREngine_ARConfig_SetCameraLensFacing);
    AR(frameCreate, HMS_AREngine_ARFrame_Create); AR(frameDestroy, HMS_AREngine_ARFrame_Destroy);
    AR(acquireCamera, HMS_AREngine_ARFrame_AcquireCamera);
    AR(acquireCameraImage, HMS_AREngine_ARFrame_AcquireCameraImage);
    AR(cameraRelease, HMS_AREngine_ARCamera_Release);
    AR(trackingState, HMS_AREngine_ARCamera_GetTrackingState);
    AR(imageRelease, HMS_AREngine_ARImage_Release); AR(imageWidth, HMS_AREngine_ARImage_GetWidth);
    AR(imageHeight, HMS_AREngine_ARImage_GetHeight); AR(imageTimestamp, HMS_AREngine_ARImage_GetTimestamp);
    AR(planeCount, HMS_AREngine_ARImage_GetPlaneCount); AR(planeData, HMS_AREngine_ARImage_GetPlaneData);
    AR(planePixelStride, HMS_AREngine_ARImage_GetPlanePixelStride);
    AR(planeRowStride, HMS_AREngine_ARImage_GetPlaneRowStride);
#undef AR
    return a;
}
int64_t steadyNs() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}
#define ARLOG(level, ...) OH_LOG_Print(LOG_APP, level, 0xD00F1E, "SelfAR", __VA_ARGS__)

// ---------- GL preview state (render thread only, mirrors the verified probe blit) ----------
const char* kVertSrc =
    "#version 300 es\n"
    "layout(location=0) in vec2 aPos;\n"
    "layout(location=1) in vec2 aUv;\n"
    "uniform vec2 uUvScale;\n"
    "uniform vec2 uUvOffset;\n"
    "uniform vec2 uFlip;\n"
    "out vec2 vUv;\n"
    "void main() {\n"
    // OES camera textures have (0,0) at the TOP-left; the verified device chain is
    // "flip v, then rotate" which composes exactly to this transpose mapping.
    "  vec2 base = vec2(aUv.y, aUv.x) * uUvScale;\n"
    "  vec2 flipped = uUvScale - base;\n"
    "  vUv = uUvOffset + vec2(mix(base.x, flipped.x, uFlip.x), mix(base.y, flipped.y, uFlip.y));\n"
    "  gl_Position = vec4(aPos, 0.0, 1.0);\n"
    "}\n";
const char* kFragSrc =
    "#version 300 es\n"
    "#extension GL_OES_EGL_image_external : require\n"
    "precision mediump float;\n"
    "in vec2 vUv;\n"
    "uniform samplerExternalOES uTex;\n"
    "out vec4 oColor;\n"
    "void main() { oColor = texture(uTex, vUv); }\n";

// Delivered to ArkTS through the frame threadsafe function; ownership moves with the call.
struct AnalysisFrame { std::vector<uint8_t> nv21; int32_t width = 0, height = 0, rotation = 0; int64_t timestampNs = 0; };
void frameJsEvent(napi_env env, napi_value callback, void*, void* data) {
    std::unique_ptr<AnalysisFrame> frame(static_cast<AnalysisFrame*>(data));
    if (!env || !callback || !frame) return;
    napi_value object = nullptr; napi_create_object(env, &object);
    void* bytes = nullptr; napi_value buffer = nullptr;
    if (napi_create_arraybuffer(env, frame->nv21.size(), &bytes, &buffer) == napi_ok) {
        if (!frame->nv21.empty()) std::memcpy(bytes, frame->nv21.data(), frame->nv21.size());
        napi_set_named_property(env, object, "bytes", buffer);
    }
    auto number = [&](const char* name, double value) {
        napi_value v = nullptr; napi_create_double(env, value, &v); napi_set_named_property(env, object, name, v);
    };
    number("width", frame->width); number("height", frame->height);
    number("rotation", frame->rotation); number("timestampNs", static_cast<double>(frame->timestampNs));
    napi_value global = nullptr, result = nullptr; napi_get_undefined(env, &global);
    napi_call_function(env, global, callback, 1, &object, &result);
}
struct ArCamera {
    ArApi api;
    std::recursive_mutex mutex;
    AREngine_ARSession* session = nullptr;
    AREngine_ARConfig* config = nullptr;
    AREngine_ARFrame* frame = nullptr;
    std::thread loop;
    std::atomic<bool> running{false};
    std::atomic<bool> failed{false};
    std::string error;
    // surface / display
    uint64_t surfaceId = 0;
    OHNativeWindow* window = nullptr;
    uint32_t wantW = 0, wantH = 0; // real surface pixels from ArkTS (vp x density)
    uint32_t maxW = 0, maxH = 0;   // visible viewport pixels; buffer geometry cap
    std::atomic<int> displayDegrees{0};
    int sensorOffset = 90; // rear sensor orientation; on-device contract item
    // Residual preview orientation for this page's surface contract: rotate the
    // blit content 180 deg (both axes inverted = pure rotation, never a mirror).
    // On-device finding 2026-10-04: transpose chain renders 180 deg off here.
    float flipH = 1.f, flipV = 1.f;
    // GL (render thread)
    bool eglReady = false;
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLContext context = EGL_NO_CONTEXT;
    EGLSurface surface = EGL_NO_SURFACE;
    GLuint program = 0, oesTex = 0, vbo = 0;
    uint32_t surfW = 0, surfH = 0, lastGeoW = 0, lastGeoH = 0;
    bool texBound = false;
    // image contract (filled from the first CPU image)
    std::atomic<int> imgW{0}, imgH{0};
    // telemetry
    std::atomic<uint64_t> updates{0}, framesDrawn{0}, analysisFrames{0};
    std::atomic<uint64_t> pushed{0}, accepted{0}, rejected{0};
    std::atomic<int> lastTracking{-1}, lastPushStatus{0};
    std::atomic<bool> exceededMax{false};
    std::atomic<int64_t> lastTrackingFrame{0};
    int64_t lastAnalysisNs = 0;
    // sinks
    void* frameSink = nullptr;   // napi_threadsafe_function
};
ArCamera& camera() { static ArCamera* value = new ArCamera(); return *value; }

bool glCheck(const char* what) {
    GLenum e = glGetError();
    if (e == GL_NO_ERROR) return true;
    camera().error = std::string(what) + " GL error " + std::to_string(e);
    return false;
}
GLuint compile(GLenum type, const char* src) {
    GLuint s = glCreateShader(type);
    glShaderSource(s, 1, &src, nullptr);
    glCompileShader(s);
    GLint ok = 0; glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) { char log[512]; glGetShaderInfoLog(s, sizeof(log), nullptr, log); camera().error = std::string("shader: ") + log; return 0; }
    return s;
}
void glTeardown(ArCamera& g) {
    if (g.eglReady) {
        if (g.surface != EGL_NO_SURFACE) { eglDestroySurface(g.display, g.surface); g.surface = EGL_NO_SURFACE; }
        if (g.context != EGL_NO_CONTEXT) { eglDestroyContext(g.display, g.context); g.context = EGL_NO_CONTEXT; }
        eglMakeCurrent(g.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (g.program) { glDeleteProgram(g.program); g.program = 0; }
        if (g.oesTex) { glDeleteTextures(1, &g.oesTex); g.oesTex = 0; }
        if (g.vbo) { glDeleteBuffers(1, &g.vbo); g.vbo = 0; }
        if (g.display != EGL_NO_DISPLAY) { eglTerminate(g.display); g.display = EGL_NO_DISPLAY; }
        g.eglReady = false;
    }
    g.texBound = false;
}
void clampGeometry(ArCamera& g) {
    // The capture XComponent is intentionally oversized for cover-crop; its layout
    // px can far exceed the screen. Cap the buffer to the visible viewport (passed
    // as max px by ArkTS) preserving aspect so buffer allocation stays sane.
    if (g.wantW == 0 || g.wantH == 0) return;
    uint32_t maxW = g.maxW ? g.maxW : g.wantW, maxH = g.maxH ? g.maxH : g.wantH;
    const float scale = std::min(std::min(static_cast<float>(maxW) / g.wantW, static_cast<float>(maxH) / g.wantH), 1.0f);
    if (scale < 1.0f) {
        g.wantW = std::max(2u, static_cast<uint32_t>(g.wantW * scale));
        g.wantH = std::max(2u, static_cast<uint32_t>(g.wantH * scale));
    }
}

bool glInit(ArCamera& g) {
    if (g.eglReady) return true;
    if (!g.window) { g.error = "preview surface not attached"; ARLOG(LOG_ERROR, "glInit: no native window"); return false; }
    g.display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (g.display == EGL_NO_DISPLAY || !eglInitialize(g.display, nullptr, nullptr)) {
        g.error = "EGL init failed"; ARLOG(LOG_ERROR, "eglInitialize failed egl=0x%{public}x", eglGetError()); return false;
    }
    // A window created from a surfaceId has no buffer queue yet: set the real
    // pixel geometry (verified probe order) before creating the EGL surface.
    int32_t geoH = 0, geoW = 0;
    OH_NativeWindow_NativeWindowHandleOpt(g.window, GET_BUFFER_GEOMETRY, &geoH, &geoW);
    ARLOG(LOG_INFO, "glInit: default geometry %{public}dx%{public}d want %{public}ux%{public}u", geoW, geoH, g.wantW, g.wantH);
    if (g.wantW > 0 && g.wantH > 0) {
        // ArkUI may pre-set the oversized layout geometry; always clamp to the
        // visible viewport (cover-crop layout buffers must not exceed the screen).
        clampGeometry(g);
        const int32_t rc = OH_NativeWindow_NativeWindowHandleOpt(g.window, SET_BUFFER_GEOMETRY,
            static_cast<int32_t>(g.wantW), static_cast<int32_t>(g.wantH));
        ARLOG(LOG_INFO, "glInit: SET_BUFFER_GEOMETRY %{public}ux%{public}u rc=%{public}d", g.wantW, g.wantH, rc);
    } else {
        ARLOG(LOG_ERROR, "glInit: no ArkTS pixel hint");
    }
    // eglCreateWindowSurface can fail with EGL_BAD_MATCH when the config does not
    // match the window buffer format: request RGBA8888 and fall back through every
    // returned config until one actually creates a window surface (verified fix).
    const EGLint cfgAttrs[] = {EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE};
    EGLConfig cfgs[8]; EGLint num = 0;
    if (!eglChooseConfig(g.display, cfgAttrs, cfgs, 8, &num) || num < 1) {
        g.error = "eglChooseConfig(RGBA8888) failed"; ARLOG(LOG_ERROR, "eglChooseConfig failed egl=0x%{public}x num=%{public}d", eglGetError(), num);
        glTeardown(g); return false;
    }
    EGLConfig config = nullptr;
    for (int i = 0; i < num; i++) {
        g.surface = eglCreateWindowSurface(g.display, cfgs[i], reinterpret_cast<EGLNativeWindowType>(g.window), nullptr);
        if (g.surface != EGL_NO_SURFACE) { config = cfgs[i]; break; }
        ARLOG(LOG_WARN, "cfg[%{public}d] eglCreateWindowSurface failed egl=0x%{public}x", i, eglGetError());
    }
    if (!config || g.surface == EGL_NO_SURFACE) {
        g.error = "eglCreateWindowSurface failed for all configs"; ARLOG(LOG_ERROR, "no usable EGL config");
        glTeardown(g); return false;
    }
    const EGLint contextAttributes[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
    g.context = eglCreateContext(g.display, config, EGL_NO_CONTEXT, contextAttributes);
    if (g.context == EGL_NO_CONTEXT) { g.error = "eglCreateContext failed"; ARLOG(LOG_ERROR, "eglCreateContext failed egl=0x%{public}x", eglGetError()); glTeardown(g); return false; }
    if (!eglMakeCurrent(g.display, g.surface, g.surface, g.context)) { g.error = "EGL makeCurrent failed"; ARLOG(LOG_ERROR, "eglMakeCurrent failed egl=0x%{public}x", eglGetError()); glTeardown(g); return false; }
    EGLint w = 0, h = 0;
    eglQuerySurface(g.display, g.surface, EGL_WIDTH, &w);
    eglQuerySurface(g.display, g.surface, EGL_HEIGHT, &h);
    g.surfW = static_cast<uint32_t>(w); g.surfH = static_cast<uint32_t>(h);
    ARLOG(LOG_INFO, "egl surface ok %{public}ux%{public}u", g.surfW, g.surfH);
    const GLuint vs = compile(GL_VERTEX_SHADER, kVertSrc), fs = compile(GL_FRAGMENT_SHADER, kFragSrc);
    if (!vs || !fs) { ARLOG(LOG_ERROR, "shader compile: %{public}s", g.error.c_str()); glTeardown(g); return false; }
    g.program = glCreateProgram(); glAttachShader(g.program, vs); glAttachShader(g.program, fs);
    glLinkProgram(g.program); glDeleteShader(vs); glDeleteShader(fs);
    GLint ok = 0; glGetProgramiv(g.program, GL_LINK_STATUS, &ok);
    if (!ok) { char log[512]; glGetProgramInfoLog(g.program, sizeof(log), nullptr, log); g.error = std::string("link: ") + log; ARLOG(LOG_ERROR, "program link failed"); glTeardown(g); return false; }
    glGenTextures(1, &g.oesTex);
    glBindTexture(GL_TEXTURE_EXTERNAL_OES, g.oesTex);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    const float quad[] = {-1.f, -1.f, 0.f, 0.f, 1.f, -1.f, 1.f, 0.f, -1.f, 1.f, 0.f, 1.f, 1.f, 1.f, 1.f, 1.f};
    glGenBuffers(1, &g.vbo); glBindBuffer(GL_ARRAY_BUFFER, g.vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(quad), quad, GL_STATIC_DRAW);
    g.eglReady = true;
    ARLOG(LOG_INFO, "glInit complete");
    return true;
}
void glDraw(ArCamera& g) {
    if (!g.eglReady || !g.surfW || !g.surfH) return;
    glViewport(0, 0, static_cast<GLsizei>(g.surfW), static_cast<GLsizei>(g.surfH));
    glClearColor(0.f, 0.f, 0.f, 1.f); glClear(GL_COLOR_BUFFER_BIT);
    glUseProgram(g.program);
    // center-crop on the ROTATED image aspect; never stretch (verified probe contract)
    float scaleX = 1.f, scaleY = 1.f;
    if (g.imgW > 0 && g.imgH > 0) {
        const float contentAspect = static_cast<float>(g.imgH) / static_cast<float>(g.imgW);
        const float surfaceAspect = static_cast<float>(g.surfW) / static_cast<float>(g.surfH);
        if (contentAspect > surfaceAspect) scaleX = surfaceAspect / contentAspect;
        else scaleY = contentAspect / surfaceAspect;
    }
    glUniform2f(glGetUniformLocation(g.program, "uUvScale"), scaleX, scaleY);
    glUniform2f(glGetUniformLocation(g.program, "uUvOffset"), (1.f - scaleX) / 2.f, (1.f - scaleY) / 2.f);
    // Residual orientation correction, default off (verified chain); settable per device.
    glUniform2f(glGetUniformLocation(g.program, "uFlip"), g.flipH, g.flipV);
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_EXTERNAL_OES, g.oesTex);
    glUniform1i(glGetUniformLocation(g.program, "uTex"), 0);
    glBindBuffer(GL_ARRAY_BUFFER, g.vbo);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 16, reinterpret_cast<const void*>(0));
    glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 16, reinterpret_cast<const void*>(8));
    glEnableVertexAttribArray(0); glEnableVertexAttribArray(1);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    eglSwapBuffers(g.display, g.surface);
    ++g.framesDrawn;
}

// ---------- YUV_420_888 -> tight NV21, box-downscaled to <=960 on the long side ----------
bool packAnalysis(ArCamera& g, AREngine_ARImage* image, AnalysisFrame& out) {
    const ArApi& api = g.api;
    int32_t w = 0, h = 0, planes = 0;
    if (api.imageWidth(g.session, image, &w) != ARENGINE_SUCCESS || api.imageHeight(g.session, image, &h) != ARENGINE_SUCCESS ||
        api.planeCount(g.session, image, &planes) != ARENGINE_SUCCESS || w <= 0 || h <= 0 || planes < 2) return false;
    const uint8_t* data[3] = {nullptr, nullptr, nullptr};
    int32_t rowStride[3] = {0, 0, 0}, pixStride[3] = {0, 0, 0};
    for (int i = 0; i < planes && i < 3; i++) {
        api.planeData(g.session, image, i, &data[i], &rowStride[i]);
        api.planePixelStride(g.session, image, i, &pixStride[i]);
        api.planeRowStride(g.session, image, i, &rowStride[i]);
    }
    if (!data[0] || !data[1]) return false;
    const bool interleaved = (planes == 2) || (pixStride[1] == 2);
    const uint8_t* yP = data[0]; const int32_t yS = rowStride[0] > 0 ? rowStride[0] : w;
    const uint8_t* uP = data[1]; const int32_t uS = rowStride[1] > 0 ? rowStride[1] : w;
    const uint8_t* vP = (planes >= 3 && data[2]) ? data[2] : nullptr;
    const int32_t vS = (planes >= 3 && rowStride[2] > 0) ? rowStride[2] : w / 2;
    g.imgW = w; g.imgH = h;
    const int scale = static_cast<int>((std::max(w, h) + 959) / 960);
    const int dw = w / scale / 2 * 2, dh = h / scale / 2 * 2;
    if (dw <= 0 || dh <= 0) return false;
    out.width = dw; out.height = dh;
    out.nv21.assign(static_cast<size_t>(dw) * dh * 3 / 2, 128);
    uint8_t* dstY = out.nv21.data();
    uint8_t* dstC = dstY + static_cast<size_t>(dw) * dh;
    const auto sample = [&](const uint8_t* plane, int32_t stride, int32_t pstride, int x, int y) {
        return plane[static_cast<size_t>(y) * stride + static_cast<size_t>(x) * pstride];
    };
    for (int y = 0; y < dh; y++) {
        const int sy = y * scale;
        for (int x = 0; x < dw; x++) dstY[static_cast<size_t>(y) * dw + x] = sample(yP, yS, 1, x * scale, sy);
    }
    for (int y = 0; y < dh / 2; y++) {
        const int sy = (y * scale) & ~1; // even source row for chroma
        for (int x = 0; x < dw / 2; x++) {
            const int sx = (x * scale) & ~1;
            uint8_t u = 128, v = 128;
            if (interleaved) {
                // Root cause of the green recordings (device-proven 2026-10-04 by
                // uMean==vMean probes): the pair bytes sit ADJACENT (+1). Going through
                // the stride-multiplied sampler landed +4 bytes away, reading the next
                // pair's U as V. Read raw adjacent bytes; order (U,V) is proven by the
                // PLY f_dc ground truth.
                const int32_t ps = pixStride[1] > 0 ? pixStride[1] : 2;
                const size_t rowOff = static_cast<size_t>(sy) * uS + static_cast<size_t>(sx) * ps;
                u = uP[rowOff];
                v = uP[rowOff + 1];
            } else {
                u = sample(uP, uS, 1, sx / 2, sy / 2);
                v = vP ? sample(vP, vS, 1, sx / 2, sy / 2) : 128;
            }
            uint8_t* c = dstC + static_cast<size_t>(y) * dw + x * 2;
            c[0] = v; c[1] = u; // NV21 = V,U interleave
        }
    }
    return true;
}

void deliverAnalysis(ArCamera& g, AnalysisFrame&& frame) {
    if (!g.frameSink) return;
    auto* payload = new AnalysisFrame(std::move(frame));
    if (napi_call_threadsafe_function(static_cast<napi_threadsafe_function>(g.frameSink), payload, napi_tsfn_nonblocking) != napi_ok)
        delete payload;
}

// The one camera owner loop: preview blit + analysis frames + reconstruction push.
void arLoop(ArCamera* g) {
    const ArApi& api = g->api;
    // warm-up: GL init -> camera texture -> real surface geometry -> Resume -> first frame
    if (glInit(*g) && g->eglReady) {
        api.setCameraTexture(g->session, g->oesTex);
        g->texBound = true;
        if (g->surfW && g->surfH) {
            api.setDisplayGeometry(g->session, ARENGINE_POSE_TYPE_IDENTITY, static_cast<int32_t>(g->surfW), static_cast<int32_t>(g->surfH));
            g->lastGeoW = g->surfW; g->lastGeoH = g->surfH;
        }
    }
    api.sessionResume(g->session);
    int64_t analysisIntervalNs = 40 * 1000 * 1000;
    int64_t lastDiagNs = 0;
    bool glFailureLogged = false;
    while (g->running.load()) {
        if (!g->eglReady && !glFailureLogged) {
            glFailureLogged = true;
            ARLOG(LOG_ERROR, "arLoop: preview GL not ready (%{public}s); analysis continues", g->error.c_str());
        }
        const int64_t diagNow = steadyNs();
        if (diagNow - lastDiagNs > 5000000000LL) {
            lastDiagNs = diagNow;
            ARLOG(LOG_INFO, "arLoop: updates=%{public}llu drawn=%{public}llu analysis=%{public}llu track=%{public}d pushed=%{public}llu accepted=%{public}llu rejected=%{public}llu surf=%{public}ux%{public}u",
                (unsigned long long)g->updates.load(), (unsigned long long)g->framesDrawn.load(),
                (unsigned long long)g->analysisFrames.load(), g->lastTracking.load(),
                (unsigned long long)g->pushed.load(), (unsigned long long)g->accepted.load(),
                (unsigned long long)g->rejected.load(), g->surfW, g->surfH);
        }
        AREngine_ARStatus st = api.update(g->session, g->frame);
        if (st != ARENGINE_SUCCESS) { usleep(30 * 1000); continue; }
        ++g->updates;
        glDraw(*g);
        // tracking state via the frame camera
        AREngine_ARCamera* camera = nullptr;
        bool tracking = false;
        if (api.acquireCamera(g->session, g->frame, &camera) == ARENGINE_SUCCESS && camera) {
            AREngine_ARTrackingState state = ARENGINE_TRACKING_STATE_STOPPED;
            api.trackingState(g->session, camera, &state);
            tracking = state == ARENGINE_TRACKING_STATE_TRACKING;
            g->lastTracking = static_cast<int>(state);
            if (tracking) g->lastTrackingFrame.store(steadyNs());
            api.cameraRelease(camera);
        }
        // Branch D: reconstruction consumes every TRACKING frame while a job is capturing.
        if (tracking && !g->exceededMax.load()) {
            const int64_t now = steadyNs();
            const int pushSt = reconstructionPushAR(g->session, g->frame, now, tracking);
            ++g->pushed; g->lastPushStatus = pushSt;
            if (pushSt == 0) ++g->accepted;
            else if (pushSt == 1023700001) g->exceededMax = true; // SDK frame budget reached; stop pushing
            else if (pushSt != -1) ++g->rejected; // -1 = no active capturing job, not an error
        }
        // Branch B: throttled NV21 analysis frames for the original face pipeline.
        const int64_t now = steadyNs();
        if (g->frameSink && now - g->lastAnalysisNs >= analysisIntervalNs) {
            g->lastAnalysisNs = now;
            AREngine_ARImage* image = nullptr;
            if (api.acquireCameraImage(g->session, g->frame, &image) == ARENGINE_SUCCESS && image) {
                AnalysisFrame frame;
                frame.timestampNs = now;
                const int degrees = g->displayDegrees.load();
                frame.rotation = ((degrees + g->sensorOffset) % 360 + 360) % 360 / 90 * 90;
                if (packAnalysis(*g, image, frame)) { ++g->analysisFrames; deliverAnalysis(*g, std::move(frame)); }
                api.imageRelease(image);
            }
        }
        // surface geometry refresh after rotation/resize
        if (g->texBound && g->surfW && g->surfH && (g->surfW != g->lastGeoW || g->surfH != g->lastGeoH)) {
            api.setDisplayGeometry(g->session, ARENGINE_POSE_TYPE_IDENTITY, static_cast<int32_t>(g->surfW), static_cast<int32_t>(g->surfH));
            g->lastGeoW = g->surfW; g->lastGeoH = g->surfH;
        }
        usleep(15 * 1000); // ~60 Hz ceiling, verified probe cadence
    }
    api.sessionPause(g->session);
    glTeardown(*g);
}
}

Json arCameraOpen(void* napiEnv, void* arktsContext, const Json& request) {
    ArCamera& g = camera();
    std::lock_guard<std::recursive_mutex> lock(g.mutex);
    if (g.running.load()) return {{"ok", true}, {"message", "AR camera already open"}};
    if (!g.api.loaded) g.api = loadArApi();
    if (!g.api.complete())
        return {{"ok", false}, {"message", "此设备的 AR Engine 不可用，无法进行端侧建模采集"}};
    g.error.clear(); g.failed = false; g.exceededMax = false;
    g.pushed = g.accepted = g.rejected = g.updates = g.analysisFrames = 0;
    // WORLD SLAM support is authoritative per the on-device contract (rear camera only).
    const auto slam = g.api.check(ARENGINE_FEATURE_TYPE_SLAM);
    if (slam != ARENGINE_SUCCESS)
        return {{"ok", false}, {"message", "此设备不支持空间追踪（SLAM），无法端侧建模"}, {"slamStatus", static_cast<int>(slam)}};
    g.surfaceId = 0;
    if (request.contains("surfaceId")) {
        if (request["surfaceId"].is_number_unsigned()) g.surfaceId = request["surfaceId"].get<uint64_t>();
        else if (request["surfaceId"].is_string()) g.surfaceId = std::stoull(request["surfaceId"].get<std::string>());
    }
    g.wantW = g.wantH = 0;
    if (request.contains("width") && request["width"].is_number()) g.wantW = request["width"].get<uint32_t>();
    if (request.contains("height") && request["height"].is_number()) g.wantH = request["height"].get<uint32_t>();
    if (request.contains("maxWidth") && request["maxWidth"].is_number()) g.maxW = request["maxWidth"].get<uint32_t>();
    if (request.contains("maxHeight") && request["maxHeight"].is_number()) g.maxH = request["maxHeight"].get<uint32_t>();
    if (request.contains("previewFlipH") && request["previewFlipH"].is_number()) g.flipH = request["previewFlipH"].get<float>() != 0.f ? 1.f : 0.f;
    if (request.contains("previewFlipV") && request["previewFlipV"].is_number()) g.flipV = request["previewFlipV"].get<float>() != 0.f ? 1.f : 0.f;
    if (request.contains("sensorOffset") && request["sensorOffset"].is_number()) g.sensorOffset = request["sensorOffset"].get<int>();
    if (request.contains("displayDegrees") && request["displayDegrees"].is_number()) g.displayDegrees = request["displayDegrees"].get<int>();
    ARLOG(LOG_INFO, "open: surfaceId=%{public}llu px=%{public}ux%{public}u", (unsigned long long)g.surfaceId, g.wantW, g.wantH);
    // Session creation wants the napi env + ArkTS context on the JS thread; two documented
    // attempts, both recorded (verified probe pattern).
    AREngine_ARStatus created = g.api.sessionCreate(napiEnv, arktsContext, &g.session);
    if (created != ARENGINE_SUCCESS || !g.session) {
        created = g.api.sessionCreate(napiEnv, nullptr, &g.session);
        if (created != ARENGINE_SUCCESS || !g.session)
            return {{"ok", false}, {"message", "AR 会话创建失败"}, {"status", static_cast<int>(created)}};
    }
    auto guard = [&]() {
        if (g.frame) { g.api.frameDestroy(g.frame); g.frame = nullptr; }
        if (g.config) { g.api.configDestroy(g.config); g.config = nullptr; }
        if (g.session) { g.api.sessionDestroy(g.session); g.session = nullptr; }
    };
    // WORLD + LATEST + PREVIEW image stream (rear): the verified capture configuration.
    if (g.api.configCreate(g.session, &g.config) != ARENGINE_SUCCESS || !g.config) { guard(); return {{"ok", false}, {"message", "AR 配置创建失败"}}; }
    bool cfgOk = g.api.setArType(g.session, g.config, ARENGINE_TYPE_WORLD) == ARENGINE_SUCCESS &&
        g.api.setFocusMode(g.session, g.config, ARENGINE_FOCUS_MODE_AUTO) == ARENGINE_SUCCESS &&
        g.api.setUpdateMode(g.session, g.config, ARENGINE_UPDATE_MODE_LATEST) == ARENGINE_SUCCESS &&
        g.api.setPreviewMode(g.session, g.config, ARENGINE_PREVIEW_MODE_ENABLED) == ARENGINE_SUCCESS &&
        g.api.setImageStreamMode(g.session, g.config, ARENGINE_IMAGE_STREAM_MODE_PREVIEW) == ARENGINE_SUCCESS &&
        g.api.setLensFacing(g.session, g.config, ARENGINE_CAMERA_FACING_REAR) == ARENGINE_SUCCESS &&
        g.api.configure(g.session, g.config) == ARENGINE_SUCCESS;
    if (!cfgOk) { guard(); return {{"ok", false}, {"message", "AR 后置 WORLD 配置未获支持"}}; }
    if (g.api.frameCreate(g.session, &g.frame) != ARENGINE_SUCCESS || !g.frame) { guard(); return {{"ok", false}, {"message", "AR 帧创建失败"}}; }
    // Attach the preview surface now if known; the loop re-binds after resize as well.
    if (g.window) { OH_NativeWindow_DestroyNativeWindow(g.window); g.window = nullptr; }
    if (g.surfaceId) {
        const auto rc = OH_NativeWindow_CreateNativeWindowFromSurfaceId(g.surfaceId, &g.window);
        ARLOG(LOG_INFO, "CreateNativeWindowFromSurfaceId rc=%{public}d window=%{public}p", rc, (void*)g.window);
        if (rc != 0 || !g.window) {
            guard(); return {{"ok", false}, {"message", "预览表面绑定失败"}};
        }
    }
    g.running = true;
    if (g.loop.joinable()) g.loop.join();
    g.loop = std::thread(arLoop, &g);
    return {{"ok", true}, {"message", "后置 WORLD AR 相机已启动"}, {"sensorOffset", g.sensorOffset}};
}

Json arCameraCommand(const Json& request) {
    ArCamera& g = camera();
    const auto op = request.at("op").get<std::string>();
    std::lock_guard<std::recursive_mutex> lock(g.mutex);
    if (op == "probe") {
        if (!g.api.loaded) g.api = loadArApi();
        Json out{{"libraryLoaded", g.api.loaded}, {"symbols", g.api.complete()}};
        if (g.api.complete()) {
            const auto slam = g.api.check(ARENGINE_FEATURE_TYPE_SLAM);
            out["slamStatus"] = static_cast<int>(slam); out["slamSupported"] = slam == ARENGINE_SUCCESS;
        }
        return out;
    }
    if (op == "close") {
        if (g.running.load()) {
            g.running = false;
            if (g.loop.joinable()) g.loop.join();
        }
        if (g.frame) { g.api.frameDestroy(g.frame); g.frame = nullptr; }
        if (g.config) { g.api.configDestroy(g.config); g.config = nullptr; }
        if (g.session) { g.api.sessionStop(g.session); g.api.sessionDestroy(g.session); g.session = nullptr; }
        if (g.window) { OH_NativeWindow_DestroyNativeWindow(g.window); g.window = nullptr; }
        g.eglReady = false; g.texBound = false; g.surfW = g.surfH = g.lastGeoW = g.lastGeoH = 0;
        return {{"ok", true}};
    }
    if (op == "status") {
        Json out{{"open", g.running.load()}, {"failed", g.failed.load()}, {"error", g.error},
            {"surfaceWidth", g.surfW}, {"surfaceHeight", g.surfH}, {"imageWidth", g.imgW.load()}, {"imageHeight", g.imgH.load()},
            {"updates", g.updates.load()}, {"framesDrawn", g.framesDrawn.load()}, {"analysisFrames", g.analysisFrames.load()},
            {"trackingState", g.lastTracking.load()}, {"pushed", g.pushed.load()}, {"accepted", g.accepted.load()},
            {"rejected", g.rejected.load()}, {"lastPushStatus", g.lastPushStatus.load()}, {"exceededMax", g.exceededMax.load()},
            {"lastTrackingFrameNs", g.lastTrackingFrame.load()}, {"sensorOffset", g.sensorOffset},
            {"displayDegrees", g.displayDegrees.load()}};
        return out;
    }
    if (op == "surface") {
        // Real display surface pixels measured by EGL; the id rebind also handles page re-entry.
        if (!g.running.load() || !g.session) return {{"ok", false}, {"message", "AR 相机未打开"}};
        uint64_t id = g.surfaceId;
        if (request.contains("surfaceId")) {
            if (request["surfaceId"].is_number_unsigned()) id = request["surfaceId"].get<uint64_t>();
            else if (request["surfaceId"].is_string()) id = std::stoull(request["surfaceId"].get<std::string>());
            g.surfaceId = id;
        }
        if (request.contains("displayDegrees") && request["displayDegrees"].is_number())
            g.displayDegrees = request["displayDegrees"].get<int>();
        if (request.contains("width") && request["width"].is_number()) g.wantW = request["width"].get<uint32_t>();
        if (request.contains("height") && request["height"].is_number()) g.wantH = request["height"].get<uint32_t>();
        if (request.contains("maxWidth") && request["maxWidth"].is_number()) g.maxW = request["maxWidth"].get<uint32_t>();
        if (request.contains("maxHeight") && request["maxHeight"].is_number()) g.maxH = request["maxHeight"].get<uint32_t>();
        if (id && g.surfaceId == id && !g.window && OH_NativeWindow_CreateNativeWindowFromSurfaceId(id, &g.window) == 0 && g.window)
            g.texBound = false; // loop re-binds the camera texture on the new window
        if (g.window && g.wantW && g.wantH) {
            // Rotation/resize: re-apply the capped real pixel geometry so buffers and
            // SetDisplayGeometry follow the actual surface (verified probe behavior).
            clampGeometry(g);
            OH_NativeWindow_NativeWindowHandleOpt(g.window, SET_BUFFER_GEOMETRY,
                static_cast<int32_t>(g.wantW), static_cast<int32_t>(g.wantH));
            ARLOG(LOG_INFO, "surface: geometry -> %{public}ux%{public}u", g.wantW, g.wantH);
        }
        EGLint w = 0, h = 0;
        if (g.eglReady && eglQuerySurface(g.display, g.surface, EGL_WIDTH, &w) && eglQuerySurface(g.display, g.surface, EGL_HEIGHT, &h)) {
            g.surfW = static_cast<uint32_t>(w); g.surfH = static_cast<uint32_t>(h);
        }
        return {{"ok", true}, {"width", g.surfW}, {"height", g.surfH}};
    }
    throw std::runtime_error("Unknown ar camera operation: " + op);
}

void arCameraSetFrameSink(void* tsfn) {
    ArCamera& g = camera();
    if (g.frameSink && g.frameSink != tsfn)
        napi_release_threadsafe_function(static_cast<napi_threadsafe_function>(g.frameSink), napi_tsfn_release);
    g.frameSink = tsfn;
}
void* arCameraMakeFrameSink(void* napiEnv, void* napiFunction) {
    napi_threadsafe_function tsfn = nullptr;
    napi_value name = nullptr;
    napi_create_string_utf8(static_cast<napi_env>(napiEnv), "SELF AR frames", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(static_cast<napi_env>(napiEnv), static_cast<napi_value>(napiFunction),
            nullptr, name, 0, 2, nullptr, nullptr, nullptr, frameJsEvent, &tsfn) != napi_ok || !tsfn)
        return nullptr;
    return tsfn;
}
}
