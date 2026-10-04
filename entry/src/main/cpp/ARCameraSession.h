#pragma once
#include "vendor/json.hpp"
#include <cstdint>

namespace self {
// Device-local AREngine WORLD camera owner for the SELF capture page.
// One AR session feeds four same-source branches:
//   A. GPU OES camera texture -> EGL blit onto the XComponent preview surface
//   B. CPU YUV image -> downscaled NV21 -> ArkTS analysis callback (original face pipeline)
//   C. recording is driven by the ArkTS analysis loop itself (native.camera software encoder)
//   D. every TRACKING frame is handed to the local SpatialRecon session via PushARFrame
// All HMS symbols are resolved with dlopen/dlsym at runtime; no SDK stub library is
// linked, so libself_native still loads on devices without AR/SpatialRecon (API 19+).
nlohmann::json arCameraCommand(const nlohmann::json& request);
// Must run on the JS thread: AREngine session creation wants the napi env + ArkTS context.
nlohmann::json arCameraOpen(void* napiEnv, void* arktsContext, const nlohmann::json& request);
// Registered by napi.cpp; delivers {bytes, width, height, rotation, timestampNs} frames.
void arCameraSetFrameSink(void* threadsafeFunction);
// Creates the threadsafe function for the ArkTS frame callback (JS thread only).
void* arCameraMakeFrameSink(void* napiEnv, void* napiFunction);
// Sealed capture-package summary returned by archiveEnd.
nlohmann::json arCameraArchiveSummary();
}
