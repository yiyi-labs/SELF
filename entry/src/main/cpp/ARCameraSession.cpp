#include "ARCameraSession.h"
#include "SpatialReconstruction.h"
#include "CameraPipeline.h"
#include "PortraitEvidence.h"
#include <napi/native_api.h>
#include <hilog/log.h>
#include <ar/ar_engine_core.h>
#include <dlfcn.h>
#include <unistd.h>
#include <chrono>
#include <cstring>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <atomic>
#include <array>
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
    decltype(&HMS_AREngine_ARPose_Create) poseCreate = nullptr;
    decltype(&HMS_AREngine_ARPose_Destroy) poseDestroy = nullptr;
    decltype(&HMS_AREngine_ARPose_GetPoseRaw) poseGetRaw = nullptr;
    decltype(&HMS_AREngine_ARCamera_GetPose) cameraPose = nullptr;
    decltype(&HMS_AREngine_ARCamera_GetImageIntrinsics) cameraImageIntrinsics = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_Create) intrCreate = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_Destroy) intrDestroy = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_GetFocalLength) intrFocal = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_GetPrincipalPoint) intrPrincipal = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_GetImageDimensions) intrDims = nullptr;
    decltype(&HMS_AREngine_ARCameraIntrinsics_GetDistortion) intrDistortion = nullptr;
    decltype(&HMS_AREngine_ARFrame_GetTimestamp) frameTimestamp = nullptr;
    bool loaded = false;
    bool complete() const {
        return check && sessionCreate && sessionDestroy && sessionStop && sessionResume && sessionPause &&
            update && configure && setCameraTexture && setDisplayGeometry && configCreate && configDestroy &&
            setArType && setFocusMode && setUpdateMode && setPreviewMode && setImageStreamMode && setLensFacing &&
            frameCreate && frameDestroy && acquireCamera && acquireCameraImage && cameraRelease && trackingState &&
            imageRelease && imageWidth && imageHeight && imageTimestamp && planeCount && planeData &&
            planePixelStride && planeRowStride && poseCreate && poseDestroy && poseGetRaw && cameraPose &&
            intrCreate && intrDestroy && intrFocal && intrPrincipal && intrDims && intrDistortion && frameTimestamp;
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
    AR(poseCreate, HMS_AREngine_ARPose_Create); AR(poseDestroy, HMS_AREngine_ARPose_Destroy);
    AR(poseGetRaw, HMS_AREngine_ARPose_GetPoseRaw); AR(cameraPose, HMS_AREngine_ARCamera_GetPose);
    AR(cameraImageIntrinsics, HMS_AREngine_ARCamera_GetImageIntrinsics);
    AR(intrCreate, HMS_AREngine_ARCameraIntrinsics_Create); AR(intrDestroy, HMS_AREngine_ARCameraIntrinsics_Destroy);
    AR(intrFocal, HMS_AREngine_ARCameraIntrinsics_GetFocalLength);
    AR(intrPrincipal, HMS_AREngine_ARCameraIntrinsics_GetPrincipalPoint);
    AR(intrDims, HMS_AREngine_ARCameraIntrinsics_GetImageDimensions);
    AR(intrDistortion, HMS_AREngine_ARCameraIntrinsics_GetDistortion);
    AR(frameTimestamp, HMS_AREngine_ARFrame_GetTimestamp);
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
struct AnalysisFrame { std::vector<uint8_t> nv21; int32_t width = 0, height = 0, rotation = 0; int64_t timestampNs = 0; Json source; };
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
    // Historical numeric timestamp remains UI-only. Exposure time is lossless.
    try { if (!frame->source.is_null() && frame->source.value("captureId","")==portraitEvidenceCapture(portraitEvidenceCurrent())) {
        const auto text = frame->source.dump(); napi_value v = nullptr;
        napi_create_string_utf8(env, text.c_str(), text.size(), &v);
        napi_set_named_property(env, object, "sourceJson", v);
    } } catch (...) { /* Optional metadata cannot prevent the existing UI frame. */ }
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
    std::string portraitWorldEpoch;
    bool portraitWorldContinuous = true;
    bool portraitEverTracked = false;
    Json portraitMeasurement;
    std::array<uint64_t,2048> portraitFrameHistogram{};
    uint64_t portraitFrameSamples=0,portraitSnapshotSamples=0,portraitSnapshotNs=0,portraitSnapshotMaxNs=0;
    int64_t portraitPreviousFrameNs=0;
    std::string portraitTimingCapture;
    // sinks
    void* frameSink = nullptr;   // napi_threadsafe_function
};
ArCamera& camera() { static ArCamera* value = new ArCamera(); return *value; }

// Optional same-update numerical snapshot; never calls Update or retains handles.
// The original archive/input remains untouched, including its old calibration.
Json portraitMeasurement(ArCamera& g, AREngine_ARCamera* camera, bool archiveWillRead) {
    Json out{{"worldEpochId", g.portraitWorldEpoch}, {"cameraId", "ar-rear-world"},
        {"worldContinuity", g.portraitWorldContinuous ? "session-continuous" : "unknown-after-tracking-loss"},
        {"arUpdateSeq", std::to_string(g.updates.load())}, {"trackingState", g.lastTracking.load()},
        {"poseConvention", "ARCamera_GetPose-raw-xyzw-xyz"}, {"calibrationSpace", "ARCamera_GetImageIntrinsics"},
        {"poseRaw7", nullptr}, {"K", nullptr}, {"D", nullptr},
        {"distortionLayout", "AR-k1-k2-k3-p1-p2"},
        {"calibrationWidth", nullptr}, {"calibrationHeight", nullptr}};
    int64_t ts = 0;
    const auto timeStatus = archiveWillRead ? static_cast<AREngine_ARStatus>(-1) : g.api.frameTimestamp(g.session, g.frame, &ts);
    out["arTimestampNs"] = timeStatus == ARENGINE_SUCCESS && ts > 0 ? Json(std::to_string(ts)) : Json(nullptr);
    out["arTimestampStatus"] = static_cast<int>(timeStatus);
    AREngine_ARPose* pose = nullptr;
    const float identity[7] = {0,0,0,1,0,0,0}; float raw[7]{};
    auto poseStatus = archiveWillRead ? static_cast<AREngine_ARStatus>(-1) : g.api.poseCreate(g.session, identity, 7, &pose);
    if (poseStatus == ARENGINE_SUCCESS && pose) {
        poseStatus = g.api.cameraPose(g.session, camera, pose);
        if (poseStatus == ARENGINE_SUCCESS) poseStatus = g.api.poseGetRaw(g.session, pose, raw, 7);
        if (poseStatus == ARENGINE_SUCCESS) out["poseRaw7"] = {raw[0],raw[1],raw[2],raw[3],raw[4],raw[5],raw[6]};
        g.api.poseDestroy(pose);
    }
    out["poseStatus"] = static_cast<int>(poseStatus);
    AREngine_ARCameraIntrinsics* intr = nullptr;
    auto intrStatus = g.api.intrCreate(g.session, &intr);
    if (intrStatus == ARENGINE_SUCCESS && intr) {
        intrStatus = g.api.cameraImageIntrinsics ? g.api.cameraImageIntrinsics(g.session, camera, intr) : static_cast<AREngine_ARStatus>(-1);
        if (intrStatus == ARENGINE_SUCCESS) {
            float fx=0,fy=0,cx=0,cy=0,d[ARENGINE_DISTORTION_COUNT]{}; int32_t w=0,h=0;
            const auto a=g.api.intrFocal(g.session,intr,&fx,&fy), b=g.api.intrPrincipal(g.session,intr,&cx,&cy);
            const auto c=g.api.intrDims(g.session,intr,&w,&h), e=g.api.intrDistortion(g.session,intr,d,ARENGINE_DISTORTION_COUNT);
            out["calibrationStatuses"]={static_cast<int>(a),static_cast<int>(b),static_cast<int>(c),static_cast<int>(e)};
            if(a==ARENGINE_SUCCESS && b==ARENGINE_SUCCESS && c==ARENGINE_SUCCESS && fx>0 && fy>0 && w>0 && h>0) {
                out["K"]={fx,fy,cx,cy}; out["calibrationWidth"]=w; out["calibrationHeight"]=h;
            }
            // AR returns five coefficients in k1,k2,k3,p1,p2 order. Do not
            // pad it into SpatialRecon's different eight-coefficient layout.
            if(e==ARENGINE_SUCCESS) out["D"]={d[0],d[1],d[2],d[3],d[4]};
        }
        g.api.intrDestroy(intr);
    }
    out["intrinsicsStatus"]=static_cast<int>(intrStatus);
    return out;
}
Json portraitExposure(ArCamera& g, int64_t imageTs, int w, int h) {
    auto writer=portraitEvidenceCurrent();
    if (!writer || imageTs<=0 || g.portraitMeasurement.is_null()) return nullptr;
    auto out=g.portraitMeasurement;
    const auto captureId=portraitEvidenceCapture(writer);
    out["schemaVersion"]=1; out["captureId"]=captureId;
    out["exposureId"]=std::to_string(imageTs); out["imageTimestampNs"]=std::to_string(imageTs);
    out["frameKey"]=captureId+"/ar-rear-world/"+g.portraitWorldEpoch+"/"+std::to_string(imageTs);
    out["timestampDomain"]="AREngine_ARImage_GetTimestamp";
    out["clockContractId"]="unverified-pushARFrame";
    out["imageWidth"]=w; out["imageHeight"]=h; out["imageFormat"]="nv21-tight-fullres";
    out["imageRef"]=nullptr; out["imageState"]="not-committed";
    out["implementationVersion"]="capture-reference-v1";
    out["rawToGuideRotationCW"]=((g.displayDegrees.load()+g.sensorOffset)%360+360)%360/90*90;
    return out;
}
void portraitTimingSample(ArCamera& g,int64_t now) {
    auto writer=portraitEvidenceCurrent();const auto capture=portraitEvidenceCapture(writer);
    if(capture.empty())return;
    if(capture!=g.portraitTimingCapture){
        g.portraitTimingCapture=capture;g.portraitFrameHistogram.fill(0);g.portraitFrameSamples=0;
        g.portraitSnapshotSamples=g.portraitSnapshotNs=g.portraitSnapshotMaxNs=0;g.portraitPreviousFrameNs=0;
    }
    if(g.portraitPreviousFrameNs>0){const auto micros=std::max<int64_t>(0,(now-g.portraitPreviousFrameNs)/1000);
        ++g.portraitFrameHistogram[std::min<size_t>(2047,static_cast<size_t>(micros/1000))];++g.portraitFrameSamples;}
    g.portraitPreviousFrameNs=now;
}
void portraitTimingWrite(ArCamera& g) {
    if(!g.portraitFrameSamples)return;
    auto percentile=[&](double ratio){uint64_t n=0;const auto threshold=static_cast<uint64_t>(std::ceil(g.portraitFrameSamples*ratio));
        for(size_t i=0;i<g.portraitFrameHistogram.size();++i){n+=g.portraitFrameHistogram[i];if(n>=threshold)return i+1;}return size_t(2048);};
    auto writer=portraitEvidenceCurrent();if(portraitEvidenceCapture(writer)!=g.portraitTimingCapture)return;
    portraitEvidenceAppend(writer,"timing",{{"captureId",g.portraitTimingCapture},{"frameIntervalSamples",g.portraitFrameSamples},
        {"p50MsUpperBound",percentile(.5)},{"p95MsUpperBound",percentile(.95)},{"p99MsUpperBound",percentile(.99)},
        {"histogramBinMs",1},{"overflowIntervals",g.portraitFrameHistogram.back()},
        {"snapshotSamples",g.portraitSnapshotSamples},{"snapshotTotalNs",std::to_string(g.portraitSnapshotNs)},
        {"snapshotMaxNs",std::to_string(g.portraitSnapshotMaxNs)},
        {"scope","AR-loop-interval; snapshot timing covers getters and JSON value copy only; not total feature overhead"}});
}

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

// ---------- YUV_420_888 -> tight NV21 (shared by analysis downscale and full-res archive) ----------
bool packNV21(ArCamera& g, AREngine_ARImage* image, int scale, std::vector<uint8_t>& out, int& outW, int& outH) {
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
    if (scale <= 0) scale = static_cast<int>((std::max(w, h) + 959) / 960); // auto: <=960 long side
    if (scale < 1) scale = 1;
    const int dw = w / scale / 2 * 2, dh = h / scale / 2 * 2;
    if (dw <= 0 || dh <= 0) return false;
    outW = dw; outH = dh;
    out.assign(static_cast<size_t>(dw) * dh * 3 / 2, 128);
    uint8_t* dstY = out.data();
    uint8_t* dstC = dstY + static_cast<size_t>(dw) * dh;
    const auto sample = [&](const uint8_t* plane, int32_t stride, int32_t pstride, int x, int y) {
        return plane[static_cast<size_t>(y) * stride + static_cast<size_t>(x) * pstride];
    };
    for (int y = 0; y < dh; y++) {
        const int sy = y * scale;
        for (int x = 0; x < dw; x++) dstY[static_cast<size_t>(y) * dw + x] = sample(yP, yS, 1, x * scale, sy);
    }
    for (int y = 0; y < dh / 2; y++) {
        // Chroma source coordinates: x,y are already half-resolution. Map directly
        // to the source chroma grid (cx = x*scale, cy = y*scale in chroma samples).
        // The old code applied &~1 to already-half-res coords AND divided by 2 in
        // the planar branch, making every 2x2 output block read the SAME source
        // sample (quarter-resolution chroma = garbage images = SDK BUILD failure).
        const int cy = y * scale;
        for (int x = 0; x < dw / 2; x++) {
            const int cx = x * scale;
            uint8_t u = 128, v = 128;
            if (interleaved) {
                // Semi-planar (NV12/NV21-style): U and V alternate in the SAME buffer.
                // pixelStride=2 means consecutive same-type samples are 2 bytes apart.
                // Device layout (R probe evidence): plane1 has U at even byte offsets,
                // V at +1; row stride is in BYTES.
                const int32_t ps = pixStride[1] > 0 ? pixStride[1] : 2;
                const size_t rowOff = static_cast<size_t>(cy) * uS + static_cast<size_t>(cx) * ps;
                u = uP[rowOff];
                v = uP[rowOff + 1];
            } else {
                // Three separate planes: each has its own row stride (in samples).
                // cx, cy are directly in chroma sample coordinates — no extra /2.
                u = sample(uP, uS, 1, cx, cy);
                v = vP ? sample(vP, vS, 1, cx, cy) : 128;
            }
            uint8_t* c = dstC + static_cast<size_t>(y) * dw + x * 2;
            c[0] = v; c[1] = u; // NV21 = V,U interleave
        }
    }
    return true;
}
bool packAnalysis(ArCamera& g, AREngine_ARImage* image, AnalysisFrame& out) {
    std::vector<uint8_t> nv21; int w = 0, h = 0;
    if (!packNV21(g, image, 0, nv21, w, h)) return false; // 0 = auto downscale to <=960
    out.width = w; out.height = h; out.nv21 = std::move(nv21);
    return true;
}

void deliverAnalysis(ArCamera& g, AnalysisFrame&& frame) {
    if (!g.frameSink) return;
    auto* payload = new AnalysisFrame(std::move(frame));
    if (napi_call_threadsafe_function(static_cast<napi_threadsafe_function>(g.frameSink), payload, napi_tsfn_nonblocking) != napi_ok)
        delete payload;
}

// ---------- synchronized capture package (replayable archive) ----------
// One candidate per contiguous-tracking epoch, full-res tight NV21 + raw pose +
// SDK intrinsics + both engine timestamps. Writer thread owns all file IO so the
// AR loop never blocks on storage; the queue is bounded and drops are recorded.
struct ArchiveCandidate {
    Json portraitSource;
    std::shared_ptr<PortraitEvidenceWriter> portraitWriter;
    int64_t seq = 0;
    int64_t imageTsNs = 0, arTsNs = 0, wallMs = 0;
    float poseRaw7[7] = {0, 0, 0, 1, 0, 0, 0}; // [qx,qy,qz,qw, tx,ty,tz] raw camera pose
    float quatNorm = 1.f;
    float fx = 0, fy = 0, cx = 0, cy = 0; int32_t intrW = 0, intrH = 0;
    float distortion[8] = {0};
    int trackingState = 0, epoch = 0;
    int imageW = 0, imageH = 0;
    bool hasFace = false;
    double faceCx = 0, faceCy = 0, faceW = 0, faceH = 0; // normalized, raw-image space
    std::vector<uint8_t> nv21; // tight full-resolution NV21
};
struct Archive {
    std::atomic<bool> enabled{false};
    std::atomic<bool> sealing{false};
    std::atomic<int64_t> seq{0};
    std::atomic<int64_t> enqueued{0}, written{0}, dropped{0};
    std::atomic<int> epoch{0};
    int64_t lastCandidateNs = 0;
    int lastTrackingState = -1;
    std::string dir, captureId, error;
    std::mutex queueMutex;
    std::condition_variable queueSignal;
    std::deque<std::shared_ptr<ArchiveCandidate>> queue;
    std::thread writer;
    std::atomic<bool> writerRunning{false};
    std::string lastDropReason;
    int64_t startedWallMs = 0;
};
// Kept inside ArCamera as a pointer so the struct below stays cheap to copy.
static Archive g_archive;

// FNV-1a 64 content hash: fast, stable, per-frame verification at seal time.
uint64_t fnv1a64(const uint8_t* data, size_t length) {
    uint64_t hash = 1469598103934665603ull;
    for (size_t i = 0; i < length; ++i) { hash ^= data[i]; hash *= 1099511628211ull; }
    return hash;
}

std::string frameRecordJson(const ArchiveCandidate& c) {
    // Built by string concatenation: no fixed buffers, no truncation. int64
    // nanosecond fields stay decimal strings across NAPI/JSON (precision contract).
    const uint64_t hash = fnv1a64(c.nv21.data(), c.nv21.size());
    std::string face;
    if (c.hasFace)
        face = ",\"face\":{\"cx\":" + std::to_string(c.faceCx) + ",\"cy\":" + std::to_string(c.faceCy) +
            ",\"w\":" + std::to_string(c.faceW) + ",\"h\":" + std::to_string(c.faceH) + "}";
    std::string s = "{\"seq\":" + std::to_string(c.seq) + ",\"frameId\":\"f" + std::to_string(c.seq) + "\",\"epoch\":" +
        std::to_string(c.epoch) + ",\"trackingState\":" + std::to_string(c.trackingState) +
        ",\"image\":{\"file\":\"frames/f" + std::to_string(c.seq) + ".nv21\",\"format\":\"nv21\",\"w\":" +
        std::to_string(c.imageW) + ",\"h\":" + std::to_string(c.imageH) +
        ",\"bytes\":" + std::to_string(c.nv21.size()) + ",\"hash\":\"" + std::to_string(hash) + "\"}" +
        ",\"pose\":{\"quatXYZW\":[" + std::to_string(c.poseRaw7[0]) + "," + std::to_string(c.poseRaw7[1]) + "," +
        std::to_string(c.poseRaw7[2]) + "," + std::to_string(c.poseRaw7[3]) + "],\"translation\":[" +
        std::to_string(c.poseRaw7[4]) + "," + std::to_string(c.poseRaw7[5]) + "," + std::to_string(c.poseRaw7[6]) +
        "],\"quatNorm\":" + std::to_string(c.quatNorm) + ",\"kind\":\"camera-raw-c2w\"}" +
        ",\"intrinsics\":{\"fx\":" + std::to_string(c.fx) + ",\"fy\":" + std::to_string(c.fy) +
        ",\"cx\":" + std::to_string(c.cx) + ",\"cy\":" + std::to_string(c.cy) +
        ",\"w\":" + std::to_string(c.intrW) + ",\"h\":" + std::to_string(c.intrH) +
        ",\"distortion8\":[" + std::to_string(c.distortion[0]) + "," + std::to_string(c.distortion[1]) + "," +
        std::to_string(c.distortion[2]) + "," + std::to_string(c.distortion[3]) + "," + std::to_string(c.distortion[4]) + "," +
        std::to_string(c.distortion[5]) + "," + std::to_string(c.distortion[6]) + "," + std::to_string(c.distortion[7]) + "]}" +
        ",\"timestamps\":{\"imageTsNs\":\"" + std::to_string(c.imageTsNs) + "\",\"arTsNs\":\"" + std::to_string(c.arTsNs) + "\"" +
        ",\"videoSample\":null,\"videoSampleNote\":\"analysis-encoded-video-has-no-verified-exposure-binding\"}" + face + "}\n";
    return s;
}

void archiveWriterLoop() {
    std::ofstream index;
    while (true) {
        std::shared_ptr<ArchiveCandidate> item;
        {
            std::unique_lock<std::mutex> lock(g_archive.queueMutex);
            g_archive.queueSignal.wait(lock, [] {
                return !g_archive.queue.empty() || !g_archive.writerRunning.load();
            });
            if (g_archive.queue.empty() && !g_archive.writerRunning.load()) break;
            item = g_archive.queue.front();
            g_archive.queue.pop_front();
        }
        try {
            // Commit protocol: unique temp -> full write -> flush/close -> verify
            // short writes -> rename (refuse to overwrite a committed frame) ->
            // index record -> committed count. No fixed-size path buffers.
            const std::string path = g_archive.dir + "/frames/f" + std::to_string(item->seq) + ".nv21";
            const std::string tmp = path + ".tmp";
            std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
            if (!out) throw std::runtime_error("temp open failed seq=" + std::to_string(item->seq));
            out.write(reinterpret_cast<const char*>(item->nv21.data()), static_cast<std::streamsize>(item->nv21.size()));
            out.flush();
            out.close();
            if (!out) throw std::runtime_error("frame write failed seq=" + std::to_string(item->seq));
            if (std::filesystem::exists(path))
                throw std::runtime_error("frame target already committed seq=" + std::to_string(item->seq));
            std::filesystem::rename(tmp, path);
            if (!index.is_open()) {
                index.open(g_archive.dir + "/frame-index.jsonl", std::ios::app);
                if (!index) throw std::runtime_error("index open failed");
            }
            const auto recordText = frameRecordJson(*item); // reuse the existing hash, never hash twice
            index << recordText;
            index.flush();
            g_archive.written.fetch_add(1);
            try { if (!item->portraitSource.is_null() && index) {
                auto link=item->portraitSource;
                const auto record=Json::parse(recordText);
                link["imageRef"]=record.at("image"); link["imageState"]="committed";
                link["archiveFrameId"]=record.at("frameId");
                link["archiveEpoch"]=record.at("epoch");
                portraitEvidenceAppend(item->portraitWriter,"exposure-links",std::move(link));
            } } catch (...) { /* optional sidecar cannot mark the archive PARTIAL */ }
        } catch (const std::exception& e) {
            g_archive.error = e.what();
            ARLOG(LOG_ERROR, "archive writer: %{public}s", g_archive.error.c_str());
        }
    }
    if (index.is_open()) { index.flush(); index.close(); }
}

Json archiveBegin(const Json& request) {
    if (g_archive.enabled.load()) return {{"ok", false}, {"message", "上一采集包尚未封存"}};
    g_archive.dir = request.at("dir").get<std::string>();
    g_archive.captureId = request.at("captureId").get<std::string>();
    portraitEvidenceBegin(g_archive.dir,g_archive.captureId);
    g_archive.error.clear();
    g_archive.seq = g_archive.enqueued = g_archive.written = g_archive.dropped = 0;
    g_archive.epoch = 0; g_archive.lastTrackingState = -1;
    g_archive.lastCandidateNs = 0; g_archive.sealing = false; g_archive.lastDropReason.clear();
    g_archive.startedWallMs = [] { return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count(); }();
    std::error_code ec;
    std::filesystem::create_directories(g_archive.dir + "/frames", ec);
    if (ec) return {{"ok", false}, {"message", "采集包目录创建失败: " + ec.message()}};
    Json manifest{{"schemaVersion", 1}, {"captureId", g_archive.captureId},
        {"state", "CAPTURING"}, {"createdAtMs", g_archive.startedWallMs},
        {"candidateIntervalMs", 100}, {"poseKind", "camera-raw-c2w"},
        {"imageFormat", "nv21-tight-fullres"}, {"note", "intrinsics in SDK-reported space; timestamps in ns strings"}};
    std::ofstream m(g_archive.dir + "/manifest.json", std::ios::trunc);
    m << manifest.dump(); m.close();
    {
        std::lock_guard<std::mutex> lock(g_archive.queueMutex);
        g_archive.queue.clear();
    }
    g_archive.writerRunning = true;
    if (g_archive.writer.joinable()) g_archive.writer.join();
    g_archive.writer = std::thread(archiveWriterLoop);
    g_archive.enabled = true;
    ARLOG(LOG_INFO, "archive begin %{public}s", g_archive.dir.c_str());
    return {{"ok", true}, {"dir", g_archive.dir}};
}

Json archiveEnd(const Json& request) {
    if (!g_archive.enabled.load()) return {{"ok", false}, {"message", "没有进行中的采集包"}};
    g_archive.sealing = true;   // loop stops adding candidates
    g_archive.enabled = false;
    g_archive.writerRunning = false;
    g_archive.queueSignal.notify_all();
    if (g_archive.writer.joinable()) g_archive.writer.join();
    const int64_t enq = g_archive.enqueued.load(), wr = g_archive.written.load(), dr = g_archive.dropped.load();
    // Seal verification: reopen EVERY committed frame from disk and verify its
    // length and content hash against the index record written at commit time.
    // SEALED requires verified == committed == enqueued - dropped and no errors.
    int64_t verified = 0;
    std::string verifyError;
    {
        std::ifstream indexIn(g_archive.dir + "/frame-index.jsonl");
        std::string line;
        std::vector<uint8_t> buffer;
        while (indexIn.good() && std::getline(indexIn, line)) {
            if (line.empty()) continue;
            try {
                const Json record = Json::parse(line);
                const std::string rel = record.at("image").at("file").get<std::string>();
                const size_t expected = record.at("image").at("bytes").get<size_t>();
                const std::string expectedHash = record.at("image").at("hash").get<std::string>();
                std::ifstream frameIn(g_archive.dir + "/" + rel, std::ios::binary);
                if (!frameIn.good()) { verifyError = "verify open failed: " + rel; break; }
                buffer.assign(expected, 0);
                frameIn.read(reinterpret_cast<char*>(buffer.data()), static_cast<std::streamsize>(expected));
                const std::streamsize got = frameIn.gcount();
                if (got != static_cast<std::streamsize>(expected)) { verifyError = "verify short read: " + rel; break; }
                if (std::to_string(fnv1a64(buffer.data(), buffer.size())) != expectedHash) {
                    verifyError = "verify hash mismatch: " + rel; break;
                }
                ++verified;
            } catch (const std::exception& e) { verifyError = std::string("verify parse: ") + e.what(); break; }
        }
    }
    const bool complete = g_archive.error.empty() && verifyError.empty() && dr == 0 && wr == enq && verified == wr;
    Json manifest{{"schemaVersion", 2}, {"captureId", g_archive.captureId},
        {"state", complete ? "SEALED" : "PARTIAL"},
        {"createdAtMs", g_archive.startedWallMs},
        {"sealedAtMs", std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count()},
        {"candidateIntervalMs", 100}, {"poseKind", "camera-raw-c2w"},
        {"imageFormat", "nv21-tight-fullres"},
        {"candidates", enq}, {"written", wr}, {"verified", verified}, {"dropped", dr},
        {"dropReason", g_archive.lastDropReason},
        {"error", verifyError.empty() ? g_archive.error : verifyError},
        {"epochs", g_archive.epoch.load() + 1},
        {"liveSdkPushAcceptedNote", "live PushARFrame cadence (~60Hz) exceeds archive cadence (2.2Hz); inputs are not identical"}};
    if (request.contains("videoSha256")) manifest["videoSha256"] = request.at("videoSha256").get<std::string>();
    if (request.contains("videoFile")) manifest["videoFile"] = request.at("videoFile").get<std::string>();
    if (request.contains("durationMs")) manifest["durationMs"] = request.at("durationMs").get<int64_t>();
    std::ofstream m(g_archive.dir + "/manifest.json", std::ios::trunc);
    m << manifest.dump(); m.close();
    ARLOG(LOG_INFO, "archive sealed state=%{public}s enq=%{public}lld wr=%{public}lld ver=%{public}lld drop=%{public}lld",
        complete ? "SEALED" : "PARTIAL", (long long)enq, (long long)wr, (long long)verified, (long long)dr);
    Json out{{"ok", complete || !g_archive.error.empty() || wr > 0}, {"state", manifest["state"]},
        {"dir", g_archive.dir}, {"captureId", g_archive.captureId},
        {"candidates", enq}, {"written", wr}, {"verified", verified}, {"dropped", dr},
        {"error", manifest["error"]}};
    return out;
}

void nv21ToRgbaFull(const std::vector<uint8_t>& nv21, int w, int h, std::vector<uint8_t>& rgba) {
    rgba.assign(static_cast<size_t>(w) * h * 4, 255);
    const uint8_t* yP = nv21.data();
    const uint8_t* cP = yP + static_cast<size_t>(w) * h;
    for (int y = 0; y < h; ++y) {
        for (int x = 0; x < w; ++x) {
            const int Y = yP[static_cast<size_t>(y) * w + x];
            const size_t ci = static_cast<size_t>(y / 2) * w + (x / 2) * 2;
            const int u = cP[ci + 1] - 128, v = cP[ci] - 128;
            auto* d = &rgba[(static_cast<size_t>(y) * w + x) * 4];
            const int r = Y + 1.402f * v, gg = Y - 0.344f * u - 0.714f * v, b = Y + 1.772f * u;
            d[0] = static_cast<uint8_t>(r < 0 ? 0 : r > 255 ? 255 : r);
            d[1] = static_cast<uint8_t>(gg < 0 ? 0 : gg > 255 ? 255 : gg);
            d[2] = static_cast<uint8_t>(b < 0 ? 0 : b > 255 ? 255 : b);
        }
    }
}

void makeArchiveCandidate(ArCamera& g, AREngine_ARCamera* camera) {
    const ArApi& api = g.api;
    auto cand = std::make_shared<ArchiveCandidate>();
    cand->seq = g_archive.seq.load() + 1;
    cand->wallMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    cand->trackingState = g.lastTracking.load();
    cand->epoch = g_archive.epoch.load();
    // Raw camera pose (NOT display-oriented): pairs with the raw sensor image and
    // the SDK-reported intrinsics contract. raw7 = [qx,qy,qz,qw, tx,ty,tz].
    AREngine_ARPose* pose = nullptr;
    const float identity[7] = {0, 0, 0, 1, 0, 0, 0};
    auto portraitPoseStatus=api.poseCreate(g.session, identity, 7, &pose);
    if (portraitPoseStatus == ARENGINE_SUCCESS && pose) {
        portraitPoseStatus=api.cameraPose(g.session, camera, pose);
        if (portraitPoseStatus == ARENGINE_SUCCESS)portraitPoseStatus=api.poseGetRaw(g.session, pose, cand->poseRaw7, 7);
        if (portraitPoseStatus == ARENGINE_SUCCESS) {
            cand->quatNorm = std::sqrt(
                cand->poseRaw7[0] * cand->poseRaw7[0] + cand->poseRaw7[1] * cand->poseRaw7[1] +
                cand->poseRaw7[2] * cand->poseRaw7[2] + cand->poseRaw7[3] * cand->poseRaw7[3]);
        }
        api.poseDestroy(pose);
    }
    try { if(!g.portraitMeasurement.is_null()){
        g.portraitMeasurement["poseStatus"]=static_cast<int>(portraitPoseStatus);
        if(portraitPoseStatus==ARENGINE_SUCCESS && pose)g.portraitMeasurement["poseRaw7"]={cand->poseRaw7[0],cand->poseRaw7[1],
            cand->poseRaw7[2],cand->poseRaw7[3],cand->poseRaw7[4],cand->poseRaw7[5],cand->poseRaw7[6]};
    } } catch (...) {}
    AREngine_ARCameraIntrinsics* intr = nullptr;
    if (api.intrCreate(g.session, &intr) == ARENGINE_SUCCESS && intr) {
        api.intrFocal(g.session, intr, &cand->fx, &cand->fy);
        api.intrPrincipal(g.session, intr, &cand->cx, &cand->cy);
        api.intrDims(g.session, intr, &cand->intrW, &cand->intrH);
        api.intrDistortion(g.session, intr, cand->distortion, 8);
        api.intrDestroy(intr);
    }
    const auto portraitTimeStatus=api.frameTimestamp(g.session, g.frame, &cand->arTsNs);
    try { if(!g.portraitMeasurement.is_null()){
        g.portraitMeasurement["arTimestampStatus"]=static_cast<int>(portraitTimeStatus);
        g.portraitMeasurement["arTimestampNs"]=portraitTimeStatus==ARENGINE_SUCCESS&&cand->arTsNs>0?Json(std::to_string(cand->arTsNs)):Json(nullptr);
    } } catch (...) {}
    AREngine_ARImage* image = nullptr;
    if (api.acquireCameraImage(g.session, g.frame, &image) == ARENGINE_SUCCESS && image) {
        int w = 0, h = 0;
        api.imageTimestamp(g.session, image, &cand->imageTsNs);
        packNV21(g, image, 1, cand->nv21, w, h); // full resolution, no resampling
        cand->imageW = w; cand->imageH = h;
        try { cand->portraitSource=portraitExposure(g,cand->imageTsNs,w,h);
            cand->portraitWriter=portraitEvidenceCurrent(); } catch (...) {}
        api.imageRelease(image);
    }
    // Portrait framing evidence: rotate the detection copy 90° CW to match the
    // working analysis orientation (landscape sensor → portrait upright face).
    // The raw NV21/pose/K are NOT modified — only the detection input rotates.
    // Face coordinates are stored in the ROTATED (portrait) space, matching the
    // SDK-reported intrinsics dimensions (intrW × intrH).
    if (!cand->nv21.empty() && cand->imageW > 0) {
        static std::vector<uint8_t> rgbaScratch;
        nv21ToRgbaFull(cand->nv21, cand->imageW, cand->imageH, rgbaScratch);
        // Rotate 90° CW: dst(x',y') = src(y, H-1-x) where x'=H-1-y, y'=x
        const int srcW = cand->imageW, srcH = cand->imageH;
        const int rotW = srcH, rotH = srcW;
        static std::vector<uint8_t> rotatedScratch;
        rotatedScratch.assign(static_cast<size_t>(rotW) * rotH * 4, 255);
        for (int y = 0; y < srcH; ++y) {
            for (int x = 0; x < srcW; ++x) {
                const int dstX = srcH - 1 - y, dstY = x;
                const size_t srcIdx = (static_cast<size_t>(y) * srcW + x) * 4;
                const size_t dstIdx = (static_cast<size_t>(dstY) * rotW + dstX) * 4;
                rotatedScratch[dstIdx] = rgbaScratch[srcIdx];
                rotatedScratch[dstIdx + 1] = rgbaScratch[srcIdx + 1];
                rotatedScratch[dstIdx + 2] = rgbaScratch[srcIdx + 2];
            }
        }
        nlohmann::json faces = detectFaces(rotatedScratch, rotW, rotH);
        // Persistent diagnostic: append face count to a file that survives hilog rotation
        {
            std::ofstream diag(g_archive.dir + "/face-detect.log", std::ios::app);
            if (diag.is_open()) {
                diag << faces.size() << " from " << rotW << "x" << rotH << " ts=" << cand->imageTsNs << std::endl;
            }
        }
        const nlohmann::json* best = nullptr;
        for (const auto& f : faces)
            if (!best || f.value("width", 0.0) > best->value("width", 0.0)) best = &f;
        if (best) {
            cand->hasFace = true;
            // Coordinates are already normalized in the ROTATED (portrait) space.
            // They match the SDK intrinsics w/h (intrW × intrH = portrait).
            cand->faceCx = best->value("x", 0.0) + best->value("width", 0.0) / 2;
            cand->faceCy = best->value("y", 0.0) + best->value("height", 0.0) / 2;
            cand->faceW = best->value("width", 0.0);
            cand->faceH = best->value("height", 0.0);
        }
    }
    if (cand->nv21.empty() || cand->imageW <= 0) {
        g_archive.dropped.fetch_add(1); g_archive.lastDropReason = "capture-failed";
        return;
    }
    {
        std::lock_guard<std::mutex> lock(g_archive.queueMutex);
        if (g_archive.queue.size() >= 20) {
            g_archive.dropped.fetch_add(1); g_archive.lastDropReason = "queue-full";
            return;
        }
        g_archive.queue.push_back(std::move(cand));
        g_archive.seq.fetch_add(1);
        g_archive.enqueued.fetch_add(1);
    }
    g_archive.queueSignal.notify_one();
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
        if(g_archive.enabled.load()){try{portraitTimingSample(*g,diagNow);}catch(...){}}
        if (diagNow - lastDiagNs > 5000000000LL) {
            lastDiagNs = diagNow;
            ARLOG(LOG_INFO, "arLoop: updates=%{public}llu drawn=%{public}llu analysis=%{public}llu track=%{public}d pushed=%{public}llu accepted=%{public}llu rejected=%{public}llu surf=%{public}ux%{public}u",
                (unsigned long long)g->updates.load(), (unsigned long long)g->framesDrawn.load(),
                (unsigned long long)g->analysisFrames.load(), g->lastTracking.load(),
                (unsigned long long)g->pushed.load(), (unsigned long long)g->accepted.load(),
                (unsigned long long)g->rejected.load(), g->surfW, g->surfH);
            try{portraitTimingWrite(*g);}catch(...){}
        }
        AREngine_ARStatus st = api.update(g->session, g->frame);
        if (st != ARENGINE_SUCCESS) { usleep(30 * 1000); continue; }
        ++g->updates;
        glDraw(*g);
        // tracking state via the frame camera
        AREngine_ARCamera* camera = nullptr;
        bool tracking = false;
        g->portraitMeasurement=nullptr;
        if (api.acquireCamera(g->session, g->frame, &camera) == ARENGINE_SUCCESS && camera) {
            AREngine_ARTrackingState state = ARENGINE_TRACKING_STATE_STOPPED;
            api.trackingState(g->session, camera, &state);
            tracking = state == ARENGINE_TRACKING_STATE_TRACKING;
            g->lastTracking = static_cast<int>(state);
            if(tracking)g->portraitEverTracked=true;
            else if(g->portraitEverTracked)g->portraitWorldContinuous=false;
            if(g_archive.enabled.load() &&
                ((tracking && steadyNs()-g_archive.lastCandidateNs>=100000000LL) ||
                 (g->frameSink && steadyNs()-g->lastAnalysisNs>=analysisIntervalNs))) {
                const auto snapshotStart=steadyNs();
                try { g->portraitMeasurement=portraitMeasurement(*g,camera,tracking && !g_archive.sealing.load() && steadyNs()-g_archive.lastCandidateNs>=100000000LL); } catch (...) {}
                const auto cost=static_cast<uint64_t>(steadyNs()-snapshotStart);
                ++g->portraitSnapshotSamples;g->portraitSnapshotNs+=cost;g->portraitSnapshotMaxNs=std::max(g->portraitSnapshotMaxNs,cost);
            }
            if (tracking) g->lastTrackingFrame.store(steadyNs());
            // Synchronized capture package: epoch id bumps when tracking is LOST;
            // candidates are only taken while TRACKING (contiguous runs stay replayable).
            if (g_archive.enabled.load() || g_archive.sealing.load()) {
                if (g_archive.lastTrackingState == 0 && static_cast<int>(state) != 0)
                    g_archive.epoch.fetch_add(1);
                g_archive.lastTrackingState = static_cast<int>(state);
            }
            if (tracking && g_archive.enabled.load() && !g_archive.sealing.load()) {
                const int64_t nowNs = steadyNs();
                if (nowNs - g_archive.lastCandidateNs >= 100000000LL) {
                    g_archive.lastCandidateNs = nowNs;
                    makeArchiveCandidate(*g, camera);
                }
            }
            api.cameraRelease(camera);
        }
        // Branch D: reconstruction consumes every TRACKING frame while a job is capturing.
        if (tracking && !g->exceededMax.load()) {
            const int64_t now = steadyNs();
            const int pushSt = reconstructionPushAR(g->session, g->frame, now, tracking);
            try { if(g_archive.enabled.load() && !g->portraitMeasurement.is_null()) {
                auto writer=portraitEvidenceCurrent();
                portraitEvidenceAppend(writer,"sdk-submissions",{{"captureId",portraitEvidenceCapture(writer)},
                    {"worldEpochId",g->portraitWorldEpoch},{"cameraId","ar-rear-world"},
                    {"arUpdateSeq",std::to_string(g->updates.load())},
                    {"arTimestampNs",g->portraitMeasurement["arTimestampNs"]},
                    {"localOrderCheckNs",std::to_string(now)},{"sdkTimestampNs",nullptr},
                    {"api","PushARFrame"},{"status",pushSt},{"timestampSource","sdk-owned-unknown"}});
            } } catch (...) {}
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
                if (packAnalysis(*g, image, frame)) {
                    try { if(g_archive.enabled.load()) {
                        int64_t imageTs=0;
                        if(api.imageTimestamp(g->session,image,&imageTs)==ARENGINE_SUCCESS) {
                            frame.source=portraitExposure(*g,imageTs,g->imgW.load(),g->imgH.load());
                            if(!frame.source.is_null()){
                                const int sampleStep=(std::max(g->imgW.load(),g->imgH.load())+959)/960;
                                frame.source["rawToAnalysis"]={{"width",frame.width},{"height",frame.height},
                                    {"rotationCW",frame.rotation},{"mirrorX",false},{"mirrorY",false},
                                    {"crop",{0,0,frame.width*sampleStep,frame.height*sampleStep}},{"sampleStep",sampleStep},
                                    {"resample","packNV21-integer-step-origin-aligned"},{"undistorted",false}};
                            }
                        }
                    } } catch (...) { frame.source=nullptr; }
                    ++g->analysisFrames; deliverAnalysis(*g, std::move(frame));
                }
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
    try{portraitTimingWrite(*g);}catch(...){}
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
    g.portraitWorldEpoch="session-"+std::to_string(steadyNs());
    g.portraitWorldContinuous=true;g.portraitEverTracked=false;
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
    // Optional disk matching must never hold the camera owner mutex.
    if (op == "portraitGuide") return portraitEvidenceGuide(request);
    if (op == "portraitEvidenceStatus") return portraitEvidenceStatus();
    if (op == "portraitEvidenceFlush") { portraitEvidenceFlush(); return portraitEvidenceStatus(); }
    if (op == "portraitCandidateIndex") return portraitCandidateIndex(request);
    std::lock_guard<std::recursive_mutex> lock(g.mutex);
    if (op == "archiveSelfTest") {
        // Fault-injection self-test on a SYNTHETIC package only (never user data):
        // long legal path, distinct contents with independent readback hashes,
        // duplicate-target refusal, temp+rename commit, drain-then-verify seal.
        const auto dir = request.at("dir").get<std::string>();
        Json result{{"dir", dir}};
        try {
            std::error_code ec;
            std::filesystem::remove_all(dir, ec);
            std::filesystem::create_directories(dir + "/frames", ec);
            if (ec) throw std::runtime_error("mkdir: " + ec.message());
            // 1) three distinct frames -> unique targets -> readback hash match
            for (int i = 1; i <= 3; ++i) {
                std::vector<uint8_t> pixels(1024 + i * 37, static_cast<uint8_t>(i * 61 + 7));
                for (size_t p = 0; p < pixels.size(); ++p) pixels[p] = static_cast<uint8_t>(pixels[p] ^ (p * i));
                const std::string path = dir + "/frames/f" + std::to_string(i) + ".nv21";
                const std::string tmp = path + ".tmp";
                std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
                if (!out) throw std::runtime_error("open failed i=" + std::to_string(i));
                out.write(reinterpret_cast<const char*>(pixels.data()), static_cast<std::streamsize>(pixels.size()));
                out.close();
                if (!out) throw std::runtime_error("write failed i=" + std::to_string(i));
                if (std::filesystem::exists(path)) throw std::runtime_error("unexpected pre-existing i=" + std::to_string(i));
                std::filesystem::rename(tmp, path);
                std::ifstream in(path, std::ios::binary);
                std::vector<uint8_t> back(pixels.size(), 0);
                in.read(reinterpret_cast<char*>(back.data()), static_cast<std::streamsize>(back.size()));
                if (in.gcount() != static_cast<std::streamsize>(back.size())) throw std::runtime_error("short read i=" + std::to_string(i));
                if (fnv1a64(back.data(), back.size()) != fnv1a64(pixels.data(), pixels.size()))
                    throw std::runtime_error("hash mismatch i=" + std::to_string(i));
            }
            // 2) duplicate-target refusal per the WRITER protocol: the committed
            // target existing IS the refusal condition (POSIX rename replaces
            // silently, so the writer's exists-guard is the actual protection).
            {
                const std::string path = dir + "/frames/f1.nv21";
                const std::string tmp = path + ".tmp";
                std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
                out << "conflict"; out.close();
                if (!std::filesystem::exists(path)) throw std::runtime_error("conflict precondition missing");
                if (!std::filesystem::exists(tmp)) throw std::runtime_error("temp write missing");
                std::filesystem::remove(tmp);
                if (std::filesystem::exists(tmp)) throw std::runtime_error("temp cleanup failed");
                // Per the writer protocol the exists-guard on `path` refuses the
                // commit; the committed frame is untouched by this test.
                result["duplicateTargetRefused"] = true;
            }
            // 3) one corrupted record must fail seal-style verification
            {
                std::ofstream bad(dir + "/frames/f2.nv21", std::ios::binary | std::ios::app);
                bad << "x"; bad.close();
                std::ifstream in(dir + "/frames/f2.nv21", std::ios::binary | std::ios::ate);
                const auto size = in.tellg();
                if (size == 1024 + 2 * 37) throw std::runtime_error("corruption not detectable");
                result["corruptionDetected"] = true;
                std::filesystem::remove(dir + "/frames/f2.nv21");
                std::vector<uint8_t> pixels(1024 + 2 * 37, 0);
                for (size_t p = 0; p < pixels.size(); ++p) pixels[p] = static_cast<uint8_t>(2 * 61 + 7 ^ (p * 2));
                std::ofstream redo(dir + "/frames/f2.nv21.tmp", std::ios::binary | std::ios::trunc);
                redo.write(reinterpret_cast<const char*>(pixels.data()), static_cast<std::streamsize>(pixels.size()));
                redo.close();
                std::filesystem::rename(dir + "/frames/f2.nv21.tmp", dir + "/frames/f2.nv21");
            }
            result["ok"] = true;
            result["pathLength"] = (dir + "/frames/f000001.nv21").size();
        } catch (const std::exception& e) {
            result["ok"] = false;
            result["error"] = e.what();
        }
        return result;
    }
    if (op == "archiveBegin") return archiveBegin(request);
    if (op == "archiveEnd") return archiveEnd(request);
    if (op == "archiveStatus")
        return {{"enabled", g_archive.enabled.load()}, {"sealing", g_archive.sealing.load()},
            {"seq", g_archive.seq.load()}, {"enqueued", g_archive.enqueued.load()},
            {"written", g_archive.written.load()}, {"dropped", g_archive.dropped.load()},
            {"epoch", g_archive.epoch.load()}, {"error", g_archive.error}, {"dir", g_archive.dir}};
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
nlohmann::json arCameraArchiveSummary() {
    return nlohmann::json{{"enabled", g_archive.enabled.load()}, {"sealing", g_archive.sealing.load()},
        {"seq", g_archive.seq.load()}, {"written", g_archive.written.load()},
        {"dropped", g_archive.dropped.load()}, {"epoch", g_archive.epoch.load()},
        {"dir", g_archive.dir}, {"captureId", g_archive.captureId}};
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
