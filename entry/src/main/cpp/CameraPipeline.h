#pragma once
#include "vendor/json.hpp"
#include <vector>
#include <cstdint>
namespace self {
// CPU-only, device-local camera operations. Serialized independently of rendering.
nlohmann::json cameraProcess(const nlohmann::json& request, const std::vector<uint8_t>& rgba);
// Device-local face detection on an RGBA frame; normalized boxes + 5 landmarks.
// Shared by the live guidance path and offline replay framing analysis.
nlohmann::json detectFaces(const std::vector<uint8_t>& rgba, int width, int height);
}
