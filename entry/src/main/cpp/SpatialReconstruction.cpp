#include "SpatialReconstruction.h"
#include "CameraPipeline.h"
#include <hilog/log.h>
#include <dlfcn.h>
#include <cmath>
#include <chrono>
#include <climits>
#include <filesystem>
#include <fstream>
#include <map>
#include <limits>
#include <stdexcept>
#include <sys/statvfs.h>

namespace self {
namespace {
using Json = nlohmann::json;
// Opaque monotonic cookies, never object addresses. Late callbacks cannot refer to a new job.
struct CallbackRegistry {
    std::mutex mutex;
    std::map<uintptr_t, std::function<void(int)>> callbacks;
    uintptr_t next = 1;
};
CallbackRegistry& registry() {
    // Survives static destruction if an SDK destroy fails during process teardown.
    static auto* value = new CallbackRegistry; return *value;
}
// Cookie for the StartSession completion callback (no user-data parameter).
std::atomic<uintptr_t> startCookie{0};
void startTrampoline(HMS_SpatialReconStatus status) {
    const uintptr_t cookie = startCookie.exchange(0);
    if (cookie) SpatialReconstruction::deliver(cookie, status);
}
void check(bool value, const std::string& message) { if (!value) throw std::runtime_error(message); }
int64_t timestamp(const Json& j) {
    // JS doubles cannot represent all nanosecond timestamps. Require an integer decimal string.
    const auto s = j.at("timestampNs").get<std::string>();
    check(!s.empty() && s.size() <= 19 && s.find_first_not_of("0123456789") == std::string::npos, "Invalid timestampNs");
    size_t used = 0; auto n = std::stoll(s, &used); check(n > 0 && used == s.size(), "Invalid timestampNs"); return n;
}
float number(const Json& j, const char* name) {
    check(j.contains(name) && j[name].is_number(), std::string("Missing calibrated ") + name);
    float f = j[name].get<float>(); check(std::isfinite(f), std::string("Invalid ") + name); return f;
}
template<size_t N> void array(const Json& j, const char* key, float (&out)[N]) {
    const auto& a = j.at(key); check(a.is_array() && a.size() == N, std::string("Invalid ") + key);
    for (size_t i = 0; i < N; ++i) { check(a[i].is_number(), "Non-numeric calibration"); out[i] = a[i].get<float>(); check(std::isfinite(out[i]), "Non-finite calibration"); }
}
void storage(const std::string& path, size_t minimum) {
    struct statvfs s{}; check(statvfs(path.c_str(), &s) == 0, "Cannot inspect reconstruction storage");
    check(static_cast<uint64_t>(s.f_bavail) * s.f_frsize >= minimum, "Insufficient storage; quality was not reduced");
}
}

bool SpatialReconApi::complete() const { return support && create && destroy && push && pushAR && start && progress && callback && save && mode && pause && resume; }
SpatialReconApi SpatialReconApi::load() {
    SpatialReconApi a;
    // Keep the optional runtime loaded for the process lifetime: SDK callbacks can be asynchronous.
    static void* library = dlopen("libspatial_recon_ndk.z.so", RTLD_NOW | RTLD_LOCAL);
    a.loaded = library != nullptr; if (!library) return a;
#define RESOLVE(field, symbol) a.field = reinterpret_cast<decltype(a.field)>(dlsym(library, #symbol))
    RESOLVE(support, HMS_SpatialRecon_IsSupport); RESOLVE(create, HMS_SpatialRecon_CreateSession);
    RESOLVE(destroy, HMS_SpatialRecon_DestroySession); RESOLVE(push, HMS_SpatialRecon_PushFrame);
    RESOLVE(pushAR, HMS_SpatialRecon_PushARFrame); RESOLVE(start, HMS_SpatialRecon_StartSession);
    RESOLVE(progress, HMS_SpatialRecon_GetProgress); RESOLVE(callback, HMS_SpatialRecon_RegisterNGCallbackFunc);
    RESOLVE(save, HMS_SpatialRecon_SaveResultToFile); RESOLVE(mode, HMS_SpatialRecon_SetRunningMode);
    RESOLVE(pause, HMS_SpatialRecon_PauseSession); RESOLVE(resume, HMS_SpatialRecon_ResumeSession);
    RESOLVE(refined, HMS_SpatialRecon_GetRefinedFrame);
#undef RESOLVE
    return a;
}
SpatialReconstruction::SpatialReconstruction(SpatialReconApi api) : api_(api) {}
SpatialReconstruction::~SpatialReconstruction() {
    try { release(); } catch (...) {
        // Do not free memory still potentially borrowed by a failed SDK destroy.
        // This exceptional quarantine lasts until process exit and does not fake successful cleanup.
        (void)new std::vector<std::vector<uint8_t>>(std::move(frames_));
        (void)new std::vector<std::unique_ptr<HMS_SpatialRecon_DataFrame>>(std::move(frameDescriptors_));
        (void)write_.release(); (void)writePath_.release();
    }
}
Json SpatialReconstruction::probe() const {
    const int code = api_.complete() ? api_.support(SPATIAL_RECON_MODEL_TYPE_GS) : -1;
    return {{"libraryLoaded", api_.loaded}, {"api26Symbols", api_.complete()}, {"status", code}, {"available", code == 0},
        {"nativeSessionImplemented", true}, {"captureIntegrated", true}, {"gsAcceptanceVerified", false}, {"pipelineImplemented", true},
        {"qualityPolicy", "preserve-source-no-decimation-no-early-success"},
        {"message", code == 0 ? "设备支持空间重建；端侧采集与PLY输出链路已接通，个人画质以真机验收为准。" : "当前设备未通过空间重建能力检查；不会用示例面容代替你的建模结果。"}};
}
void SpatialReconstruction::ok(HMS_SpatialReconStatus s, const char* action) {
    if (s != SPATIAL_RECON_STATUS_SUCCESS) throw std::runtime_error(std::string(action) + " failed (" + std::to_string(s) + ")");
}
void SpatialReconstruction::require(State state, const char* action) const { check(state_ == state, std::string("Invalid reconstruction stage for ") + action); }
void SpatialReconstruction::completed(HMS_SpatialReconStatus status, void* data) {
    const uintptr_t id = reinterpret_cast<uintptr_t>(data);
    auto& r = registry(); std::lock_guard<std::mutex> lock(r.mutex);
    auto it = r.callbacks.find(id); if (it == r.callbacks.end()) return;
    it->second(status); r.callbacks.erase(id);
}
void SpatialReconstruction::deliver(uintptr_t cookie, HMS_SpatialReconStatus status) {
    completed(status, reinterpret_cast<void*>(cookie));
}
void SpatialReconstruction::clearCompletion() {
    if (callbackId_) { auto& r = registry(); std::lock_guard<std::mutex> lock(r.mutex); r.callbacks.erase(callbackId_); }
    startCookie.store(0);
    callbackId_ = 0; completion_.reset();
}
void SpatialReconstruction::registerCompletion() {
    clearCompletion(); completion_ = std::make_shared<Completion>();
    {
        auto& r = registry(); std::lock_guard<std::mutex> lock(r.mutex);
        check(r.next != std::numeric_limits<uintptr_t>::max(), "Callback generation exhausted");
        callbackId_ = r.next++;
        std::weak_ptr<Completion> weak = completion_;
        r.callbacks.emplace(callbackId_, [weak](int result) { if (auto state = weak.lock()) state->result.store(result, std::memory_order_release); });
    }
    // Verified path: completion comes through the StartSession callback only.
    // RegisterNGCallbackFunc was never device-validated and blocked StartSession
    // for ~74s in the 2026-10-04 run; it is deliberately NOT registered.
    startCookie.store(callbackId_);
}
void SpatialReconstruction::refresh() {
    if (!session_) return;
    if (state_ == State::Building || state_ == State::Paused || state_ == State::Saving) {
        float p = 0; HMS_SpatialReconStage stage = SPATIAL_RECON_STAGE_UNKNOWN;
        auto s = api_.progress(session_, &p, &stage);
        if (s == SPATIAL_RECON_STATUS_SUCCESS || s == SPATIAL_RECON_STATUS_STAGE_BUILDING) {
            if (std::isfinite(p) && p >= 0 && p <= 1) progress_ = p;
            sdkStage_ = stage;
        }
    }
    if (!completion_) return;
    const int result = completion_->result.load(std::memory_order_acquire); if (result < 0) return;
    clearCompletion();
    if (result != 0) { state_ = State::Failed; error_ = "SDK completion failed (" + std::to_string(result) + ")"; return; }
    if (state_ == State::Building || state_ == State::Paused) {
        // Verified StartSession(writeInfo) flow: completion means the PLY was fully written.
        // SDK success is still not geometric/visual validation; only a nonempty file advances.
        std::error_code ec; auto size = std::filesystem::file_size(outputPath_, ec);
        if (ec || size == 0) { state_ = State::Failed; error_ = "SDK completion without a nonempty model"; }
        else state_ = State::Saved;
    } else if (state_ == State::Saving) {
        std::error_code ec; auto size = std::filesystem::file_size(outputPath_, ec);
        if (ec || size == 0) { state_ = State::Failed; error_ = "SDK save returned success without a nonempty model"; }
        else state_ = State::Saved;
    }
}
Json SpatialReconstruction::copyRefinedCameras() const {
    Json result = {{"schemaVersion", 1}, {"reconstructionId", jobId_},
        {"inputKind", inputKind_}, {"coordinateContractId", "sdk-raw-unverified"},
        {"timestampUnit", "ns-int64-decimal"}, {"frames", Json::array()}, {"truncated", false}};
    if (!api_.refined || !session_ || state_ != State::Saved) {
        result["status"] = "unavailable"; return result;
    }
    const auto started = std::chrono::steady_clock::now();
    const size_t bound = std::min<size_t>(4096, frameCount_ + 1);
    result["enumerationBound"] = bound;
    for (size_t i = 0; i < bound; ++i) {
        if (std::chrono::steady_clock::now() - started > std::chrono::milliseconds(250)) {
            result["truncated"] = true; result["status"] = "soft-budget"; break;
        }
        HMS_SpatialRecon_DataFrame f{};
        const auto rc = api_.refined(session_, static_cast<int>(i), &f);
        result["terminalIndex"] = i; result["terminalStatus"] = static_cast<int>(rc);
        if (rc != SPATIAL_RECON_STATUS_SUCCESS) { result["status"] = "enumerated"; break; }
        // Copy values only. imageData is neither retained nor dereferenced.
        result["frames"].push_back({{"sdkFrameIndex", i}, {"timestampNs", std::to_string(f.timestamp)},
            {"width", f.imageWidth}, {"height", f.imageHeight},
            {"K", {f.focalX, f.focalY, f.principalX, f.principalY}},
            {"D", {f.distortionCoef[0], f.distortionCoef[1], f.distortionCoef[2], f.distortionCoef[3],
                   f.distortionCoef[4], f.distortionCoef[5], f.distortionCoef[6], f.distortionCoef[7]}},
            {"position", {f.position[0], f.position[1], f.position[2]}},
            {"quatXYZW", {f.rotation[0], f.rotation[1], f.rotation[2], f.rotation[3]}}});
        if (i + 1 == bound) { result["truncated"] = true; result["status"] = "enumeration-bound"; }
    }
    return result;
}
void SpatialReconstruction::release() {
    clearCompletion();
    // Retain buffers if destruction fails: SDK may still hold their pointers.
    if (session_) {
        const auto result = api_.destroy(session_);
        if (result != SPATIAL_RECON_STATUS_SUCCESS) { state_ = State::Failed; error_ = "Destroy failed; resources retained (" + std::to_string(result) + ")"; throw std::runtime_error(error_); }
        session_ = nullptr;
    }
    write_.reset(); writePath_.reset();
    frameDescriptors_.clear(); frames_.clear(); replayFrames_.clear();
    portraitInputTimes_=Json::array();
    bytes_ = frameCount_ = 0; width_ = height_ = 0;
    timestamp_ = 0; // reset: replay uses epoch ns, live uses steady ns — don't cross-contaminate
    pushStopped_ = false;
    state_ = State::Idle; progress_ = 0; sdkStage_ = SPATIAL_RECON_STAGE_UNKNOWN;
    jobId_.clear(); error_.clear(); workPath_.clear(); outputPath_.clear(); inputKind_.clear();
}
Json SpatialReconstruction::status() const {
    static const char* names[] = {"idle", "capturing", "building", "paused", "reconstructed", "saving", "saved-unverified", "failed"};
    return {{"jobId", jobId_}, {"state", names[static_cast<int>(state_)]}, {"sdkStage", sdkStage_}, {"progress", progress_},
        {"frames", frameCount_}, {"retainedRgbBytes", bytes_}, {"width", width_}, {"height", height_},
        {"pushStopped", pushStopped_},
        {"error", error_}, {"modelPath", state_ == State::Saved ? outputPath_ : ""}, {"acceptedForPortrait", false},
        {"qualityReduced", false}};
}
void SpatialReconstruction::push(const Json& j, std::vector<uint8_t> rgb) {
    require(State::Capturing, "push frame"); check(inputKind_.empty() || inputKind_ == "rgb", "Cannot mix AR and calibrated RGB frames");
    check(j.value("tracking", false), "Tracking unavailable; reacquire before capture");
    check(j.value("poseSource", "") == "ar-engine", "Synthetic/landmark poses are not reconstruction input");
    HMS_SpatialRecon_DataFrame frame{};
    check(j.at("width").is_number_integer() && j.at("height").is_number_integer(), "Integer image dimensions required");
    frame.imageWidth = j.at("width").get<int>(); frame.imageHeight = j.at("height").get<int>();
    check(frame.imageWidth > 0 && frame.imageHeight > 0, "Invalid image dimensions");
    const uint64_t size = uint64_t(frame.imageWidth) * frame.imageHeight * 3;
    check(size == rgb.size(), "RGB length mismatch");
    check(!width_ || (frame.imageWidth == width_ && frame.imageHeight == height_), "Capture resolution changed; restart without rescaling");
    check(size <= memoryBudget_ && bytes_ <= memoryBudget_ - size, "Memory budget reached; quality was not reduced");
    frame.timestamp = timestamp(j); check(frame.timestamp > timestamp_, "Duplicate or out-of-order frame");
    frame.focalX = number(j, "focalX"); frame.focalY = number(j, "focalY");
    frame.principalX = number(j, "principalX"); frame.principalY = number(j, "principalY");
    check(frame.focalX > 0 && frame.focalY > 0 && frame.principalX >= 0 && frame.principalX < frame.imageWidth && frame.principalY >= 0 && frame.principalY < frame.imageHeight, "Invalid calibrated intrinsics");
    array(j, "distortion", frame.distortionCoef); array(j, "position", frame.position); array(j, "rotation", frame.rotation);
    float norm = 0; for (float f : frame.rotation) norm += f * f;
    check(std::abs(norm - 1.0f) <= 0.001f, "Non-unit camera quaternion; calibration was not silently changed");
    storage(workPath_, size);
    frames_.push_back(std::move(rgb)); frame.imageData = frames_.back().data();
    frameDescriptors_.push_back(std::make_unique<HMS_SpatialRecon_DataFrame>(frame));
    const auto result = api_.push(session_, frameDescriptors_.back().get());
    try { if(portraitInputTimes_.size()<4096)portraitInputTimes_.push_back({{"api","PushFrame"},
        {"effectiveTimestampNs",std::to_string(frame.timestamp)},{"sourceTimestampNs",j.at("timestampNs")},
        {"sourceFrameKey",nullptr},{"status",static_cast<int>(result)}}); } catch (...) {}
    if (result != SPATIAL_RECON_STATUS_SUCCESS) {
        // A rejected frame is not a completed capture; fail the job and keep ownership until destroy.
        bytes_ += size; state_ = State::Failed; error_ = "Push frame failed (" + std::to_string(result) + ")"; throw std::runtime_error(error_);
    }
    bytes_ += size; ++frameCount_; timestamp_ = frame.timestamp; width_ = frame.imageWidth; height_ = frame.imageHeight; inputKind_ = "rgb";
}
HMS_SpatialReconStatus SpatialReconstruction::pushARFrame(AREngine_ARSession* ar, AREngine_ARFrame* frame, int64_t time, bool tracking) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (state_ != State::Capturing) return SPATIAL_RECON_STATUS_STAGE_NOT_INITIALIZED; // no active capture, not an error
    if (!ar || !frame || !tracking || time <= timestamp_) return SPATIAL_RECON_STATUS_INVALID_FRAME_DATA;
    if (!(inputKind_.empty() || inputKind_ == "ar")) return SPATIAL_RECON_STATUS_INVALID_FRAME_DATA;
    const auto result = api_.pushAR(session_, ar, frame);
    if (result == SPATIAL_RECON_STATUS_EXCEEDS_MAXIMUM) {
        // Verified on-device: the SDK stops accepting frames by budget; the capture itself stays valid.
        pushStopped_ = true; return result;
    }
    if (result != SPATIAL_RECON_STATUS_SUCCESS) {
        state_ = State::Failed; error_ = "Push AR frame failed (" + std::to_string(result) + ")"; return result;
    }
    ++frameCount_; timestamp_ = time; inputKind_ = "ar";
    return result;
}
void SpatialReconstruction::doCreate(const Json& j) {
    require(State::Idle, "create"); check(api_.complete(), "API26 SpatialRecon runtime unavailable");
    ok(api_.support(SPATIAL_RECON_MODEL_TYPE_GS), "Device support");
    const auto root = j.at("root").get<std::string>(); const auto id = j.at("jobId").get<std::string>();
    check(!id.empty() && id.size() <= 80 && id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-") == std::string::npos, "Invalid job ID");
    check(!root.empty() && root.front() == '/' && root.find("/../") == std::string::npos, "Invalid app files directory");
    auto canonical = std::filesystem::canonical(root); check(canonical == std::filesystem::path(root), "Root must be canonical without symlinks");
    const auto base = canonical / "self-reconstruction";
    if (!std::filesystem::exists(base)) std::filesystem::create_directory(base);
    check(!std::filesystem::is_symlink(base) && std::filesystem::is_directory(base), "Invalid job storage");
    const auto work = base / id; check(!std::filesystem::exists(work), "Job already exists; refusing to overwrite a capture");
    const int64_t budget = j.at("memoryBudgetBytes").get<int64_t>();
    check(budget > 0 && budget <= 1024LL * 1024 * 1024, "Invalid explicit memory budget");
    storage(base.string(), 64 * 1024 * 1024); std::filesystem::create_directory(work);
    jobId_ = id; workPath_ = work.string(); memoryBudget_ = budget;
    HMS_SpatialRecon_Session* session = nullptr;
    const auto result = api_.create(SPATIAL_RECON_MODEL_TYPE_GS, work.c_str(), &session);
    if (result != SPATIAL_RECON_STATUS_SUCCESS || !session) {
        session_ = session; state_ = State::Failed;
        throw std::runtime_error("Create reconstruction failed (" + std::to_string(result) + ")");
    }
    session_ = session; state_ = State::Capturing;
}
void SpatialReconstruction::doStart() {
    require(State::Capturing, "start");
    check(frameCount_ >= 2, "Multiple tracked views required (pushed frames=" + std::to_string(frameCount_) +
        "; tracking was never achieved or frames were rejected during capture)");
    // Verified pipeline: StartSession with a ModelWriteInfo writes the PLY itself
    // on completion (single-step build+save, as proven by the reference probe run).
    outputPath_ = workPath_ + "/original.ply";
    check(!std::filesystem::exists(outputPath_), "Output already exists");
    storage(workPath_, 64 * 1024 * 1024);
    write_ = std::make_unique<HMS_SpatialRecon_ModelWriteInfo>();
    writePath_ = std::make_unique<std::string>(outputPath_);
    write_->longitude = 0.0f; write_->latitude = 0.0f; write_->audioFile = nullptr;
    write_->modelFile = writePath_->c_str();
    write_->modelFormat = SPATIAL_RECON_OUTPUT_FORMAT_PLY;
    registerCompletion(); state_ = State::Building; progress_ = 0;
    const auto result = api_.start(session_, write_.get(), startTrampoline);
    if (result != SPATIAL_RECON_STATUS_SUCCESS) {
        clearCompletion(); state_ = State::Failed;
        error_ = "Start failed (" + std::to_string(result) + ")"; throw std::runtime_error(error_);
    }
}
// Offline replay of a sealed capture package: PushFrame with the archived image,
// intrinsics and raw pose per frame, in original order. This is the persistent
// rebuild path (survives app exit / device restart); PushARFrame stays the
// verified control path.
void SpatialReconstruction::doReplay(const Json& j) {
    // Only release a Capturing session when explicitly entering replay — the
    // live path (start) never calls doReplay. This is only reached from the
    // replay op, meaning the caller already decided not to use the live session.
    if (state_ == State::Capturing) {
        release();
    }
    require(State::Idle, "replay");
    const auto packageDir = j.at("packageDir").get<std::string>();
    const bool rebaseTime = j.value("rebaseTimestamps", false);
    const std::string orientation = j.value("orientation", "cw"); // cw|ccw|none
    const std::string workRoot = (std::filesystem::canonical(j.at("root").get<std::string>()) /
        "self-reconstruction" / j.at("jobId").get<std::string>()).string();
    std::ifstream manifestIn(packageDir + "/manifest.json");
    check(manifestIn.good(), "Capture package manifest missing");
    Json manifest; manifestIn >> manifest;
    const auto state = manifest.value("state", "");
    check(state == "SEALED" || state == "PARTIAL", "Capture package not sealed (state=" + state + ")");
    std::ifstream indexIn(packageDir + "/frame-index.jsonl");
    check(indexIn.good(), "Capture package frame index missing");
    std::vector<std::string> lines; std::string line;
    while (std::getline(indexIn, line)) if (!line.empty()) lines.push_back(line);
    check(lines.size() >= 2, "Capture package has too few frames (" + std::to_string(lines.size()) + ")");
    doCreate(j);
    int64_t t0 = 0, base = 0;
    if (rebaseTime) { t0 = 0; base = std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count(); }
    // Member replayFrames_ (NOT a local): buffers must survive doReplay's return
    // because StartSession is ASYNC — the SDK may read imageData after this
    // function exits. Locals were destroyed on return = dangling pointers.
    replayFrames_.clear();
    int64_t lastTs = 0;
    // Portrait framing evidence: run the same device-local face detector on each
    // replayed frame and persist normalized boxes + the frame's own pose/K sidecar.
    // This gives the finalizer REAL camera observations to anchor the viewer.
    std::ofstream facesOut(workRoot + "/replay-faces.jsonl", std::ios::trunc);
    for (size_t i = 0; i < lines.size(); ++i) {
        Json record = Json::parse(lines[i]);
        const int w = record.at("image").at("w").get<int>();
        const int h = record.at("image").at("h").get<int>();
        const auto file = packageDir + "/" + record.at("image").at("file").get<std::string>();
        std::ifstream nv21In(file, std::ios::binary);
        check(nv21In.good(), "Archive frame missing: " + file);
        std::vector<uint8_t> nv21(static_cast<size_t>(w) * h * 3 / 2);
        nv21In.read(reinterpret_cast<char*>(nv21.data()), static_cast<std::streamsize>(nv21.size()));
        check(nv21In.gcount() == static_cast<std::streamsize>(nv21.size()), "Archive frame truncated: " + file);
        const Json& pose = record.at("pose");
        const Json& intr = record.at("intrinsics");
        float quat[4] = {pose.at("quatXYZW")[0].get<float>(), pose.at("quatXYZW")[1].get<float>(),
            pose.at("quatXYZW")[2].get<float>(), pose.at("quatXYZW")[3].get<float>()};
        const float trans[3] = {pose.at("translation")[0].get<float>(), pose.at("translation")[1].get<float>(),
            pose.at("translation")[2].get<float>()};
        const int intrW = intr.at("w").get<int>(); const int intrH = intr.at("h").get<int>();
        // The SDK reports intrinsics in its own (portrait) image space. When the
        // archived raw sensor image is landscape, rotate the image 90 deg CW into
        // that space and rotate the camera basis to match - never just swap w/h.
        bool rotate = intrW != w && intrW == h && intrH == w && orientation != "none";
        int pushW = w, pushH = h;
        if (rotate) {
            pushW = h; pushH = w;
            // CW: q' = q * qz(-90deg); CCW: q' = q * qz(+90deg).
            // Camera rotates about its own center: position unchanged.
            const float sign = orientation == "ccw" ? 1.f : -1.f;
            const float rz = sign * 0.70710678118f, rw = 0.70710678118f;
            const float qx = quat[0], qy = quat[1], qz = quat[2], qw = quat[3];
            quat[0] = qx * rw + qy * rz;
            quat[1] = -qx * rz + qy * rw;
            quat[2] = qw * rz + qz * rw;
            quat[3] = qw * rw - qz * rz;
        }
        replayFrames_.emplace_back(static_cast<size_t>(pushW) * pushH * 3, 0);
        uint8_t* rgb = replayFrames_.back().data();
        const uint8_t* yPlane = nv21.data();
        const uint8_t* cPlane = yPlane + static_cast<size_t>(w) * h;
        // NV21 -> BT.601 limited-range RGB, then optional 90-deg CW rotation into the
        // SDK intrinsics (portrait) space: dst(x_p,y_p) with x_p=h-1-y, y_p=x.
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                const int yy = yPlane[static_cast<size_t>(y) * w + x];
                const size_t cIdx = static_cast<size_t>(y / 2) * w + (x / 2) * 2;
                const int u = cPlane[cIdx + 1] - 128, v = cPlane[cIdx] - 128;
                const int r = static_cast<int>(1.164f * (yy - 16) + 1.596f * v);
                const int g = static_cast<int>(1.164f * (yy - 16) - 0.813f * v - 0.391f * u);
                const int b = static_cast<int>(1.164f * (yy - 16) + 2.018f * u);
                uint8_t* dst;
                if (rotate && orientation == "cw") dst = rgb + (static_cast<size_t>(x) * pushW + (h - 1 - y)) * 3;
                else if (rotate) dst = rgb + (static_cast<size_t>(pushH - 1 - x) * pushW + y) * 3;
                else dst = rgb + (static_cast<size_t>(y) * w + x) * 3;
                dst[0] = static_cast<uint8_t>(r < 0 ? 0 : r > 255 ? 255 : r);
                dst[1] = static_cast<uint8_t>(g < 0 ? 0 : g > 255 ? 255 : g);
                dst[2] = static_cast<uint8_t>(b < 0 ? 0 : b > 255 ? 255 : b);
            }
        }
        // Portrait framing evidence: detect on this exact replayed image (pushed
        // space: intrinsics + adjusted pose + face box all share one contract).
        if (facesOut.good()) {
            static std::vector<uint8_t> rgbaScratch;
            rgbaScratch.assign(static_cast<size_t>(pushW) * pushH * 4, 255);
            for (size_t p = 0; p < static_cast<size_t>(pushW) * pushH; ++p) {
                rgbaScratch[p * 4] = rgb[p * 3];
                rgbaScratch[p * 4 + 1] = rgb[p * 3 + 1];
                rgbaScratch[p * 4 + 2] = rgb[p * 3 + 2];
            }
            Json detected = detectFaces(rgbaScratch, pushW, pushH);
            Json best = Json::value_t::null;
            for (const auto& f : detected)
                if (best.is_null() || f.value("width", 0.0) > best.value("width", 0.0)) best = f;
            if (!best.is_null()) {
                facesOut << Json{{"frame", i},
                    {"cx", best.value("x", 0.0) + best.value("width", 0.0) / 2},
                    {"cy", best.value("y", 0.0) + best.value("height", 0.0) / 2},
                    {"w", best.value("width", 0.0)}, {"h", best.value("height", 0.0)},
                    {"quatXYZW", Json::array({quat[0], quat[1], quat[2], quat[3]})},
                    {"translation", Json::array({trans[0], trans[1], trans[2]})},
                    {"fx", intr.at("fx").get<float>()}, {"fy", intr.at("fy").get<float>()},
                    {"cx0", intr.at("cx").get<float>()}, {"cy0", intr.at("cy").get<float>()},
                    {"imgW", pushW}, {"imgH", pushH}}.dump() << "\n";
            }
        }
        HMS_SpatialRecon_DataFrame frame{};
        frame.imageWidth = pushW; frame.imageHeight = pushH;
        float kfx = intr.at("fx").get<float>(), kfy = intr.at("fy").get<float>();
        float kcx = intr.at("cx").get<float>(), kcy = intr.at("cy").get<float>();
        if (!rotate && pushW > pushH && intrW < intrH) {
            // Raw-landscape variant: transform the reported portrait K into the
            // landscape raster (swap focal/principal with axis remap).
            const float tfx = kfy, tfy = kfx;
            const float tcx = static_cast<float>(h) - kcy, tcy = kcx;
            kfx = tfx; kfy = tfy; kcx = tcx; kcy = tcy;
        }
        frame.focalX = kfx; frame.focalY = kfy;
        frame.principalX = kcx; frame.principalY = kcy;
        // distortion8 is absent in records sealed by the brief string-record build
        // (2026-10-05 11:40-11:51): treat as zero distortion for those packages.
        const Json& dist = intr.contains("distortion8") ? intr.at("distortion8") : Json::array({0.f,0.f,0.f,0.f,0.f,0.f,0.f,0.f});
        for (int d = 0; d < 8; ++d) frame.distortionCoef[d] = d < static_cast<int>(dist.size()) ? dist[d].get<float>() : 0.f;
        frame.position[0] = trans[0]; frame.position[1] = trans[1]; frame.position[2] = trans[2];
        frame.rotation[0] = quat[0]; frame.rotation[1] = quat[1]; frame.rotation[2] = quat[2]; frame.rotation[3] = quat[3];
        int64_t ts = std::stoll(record.at("timestamps").at("imageTsNs").get<std::string>());
        if (rebaseTime) { if (t0 == 0) t0 = ts; ts = base + (ts - t0); }
        check(ts > lastTs, "Archive timestamps out of order at frame " + std::to_string(i));
        lastTs = ts;
        frame.timestamp = ts;
        frame.imageData = replayFrames_.back().data();
        frame.format = SPATIAL_RECON_IMAGEDATA_FORMAT_RGB;
        // First-frame telemetry: exact values sent to the SDK (diagnostic only).
        if (i == 0) {
            OH_LOG_Print(LOG_APP, LOG_INFO, 0xD00F1E, "SelfRecon", "B1 first frame: W=%{public}d H=%{public}d fx=%.6f fy=%.6f cx=%.6f cy=%.6f "
                "quat=[%.6f,%.6f,%.6f,%.6f] pos=[%.6f,%.6f,%.6f] ts=%{public}lld D0=%.8f rgb0=[%{public}d,%{public}d,%{public}d]",
                pushW, pushH, kfx, kfy, kcx, kcy,
                quat[0], quat[1], quat[2], quat[3],
                trans[0], trans[1], trans[2],
                (long long)ts, frame.distortionCoef[0],
                replayFrames_.back()[0], replayFrames_.back()[1], replayFrames_.back()[2]);
        }
        const auto pushResult = api_.push(session_, &frame);
        try { if(portraitInputTimes_.size()<4096)portraitInputTimes_.push_back({{"api","PushFrame"},
            {"captureId",manifest.value("captureId","")},{"archiveFrameId",record.at("frameId")},
            {"archiveEpoch",record.value("epoch",-1)},{"sourceImage",record.at("image")},
            {"sourceTimestampNs",record.at("timestamps").at("imageTsNs")},{"effectiveTimestampNs",std::to_string(frame.timestamp)},
            {"rebase",rebaseTime},{"rebaseOriginNs",std::to_string(t0)},{"rebaseBaseNs",std::to_string(base)},
            {"rawToSdkRotation",rotate?orientation:"none"},{"K",{kfx,kfy,kcx,kcy}},
            {"width",pushW},{"height",pushH},{"status",static_cast<int>(pushResult)}}); } catch (...) {}
        if (pushResult != SPATIAL_RECON_STATUS_SUCCESS) {
            state_ = State::Failed;
            error_ = "Replay push failed at frame " + std::to_string(i) + " (" + std::to_string(pushResult) + ")";
            throw std::runtime_error(error_);
        }
        ++frameCount_; timestamp_ = ts; inputKind_ = "rgb-replay";
    }
    doStart();
}

Json SpatialReconstruction::execute(const Json& j, std::vector<uint8_t> rgb) {
    std::lock_guard<std::mutex> lock(mutex_); const auto op = j.at("op").get<std::string>();
    if (op == "probe") return probe();
    if (op == "close" && state_ == State::Idle) return status();
    if (op == "create") {
        doCreate(j);
    } else if (op == "replay") {
        doReplay(j);
    } else {
        check(!jobId_.empty() && j.value("jobId", "") == jobId_, "Stale reconstruction job"); refresh();
        if (op == "push") push(j, std::move(rgb));
        else if (op == "start") {
            doStart();
        } else if (op == "save") {
            require(State::Reconstructed, "save"); storage(workPath_, 64 * 1024 * 1024);
            outputPath_ = workPath_ + "/original.ply"; check(!std::filesystem::exists(outputPath_), "Output already exists");
            write_ = std::make_unique<HMS_SpatialRecon_ModelWriteInfo>(); writePath_ = std::make_unique<std::string>(outputPath_);
            write_->modelFile = writePath_->c_str(); write_->modelFormat = SPATIAL_RECON_OUTPUT_FORMAT_PLY;
            registerCompletion(); state_ = State::Saving; progress_ = 0;
            const auto result = api_.save(session_, write_.get(), nullptr);
            if (result != SPATIAL_RECON_STATUS_SUCCESS) { clearCompletion(); state_ = State::Failed; error_ = "Save failed (" + std::to_string(result) + ")"; throw std::runtime_error(error_); }
        } else if (op == "pause") { require(State::Building, "pause"); ok(api_.pause(session_), "Pause"); state_ = State::Paused; }
        else if (op == "resume") { require(State::Paused, "resume"); ok(api_.resume(session_), "Resume"); state_ = State::Building; }
        else if (op == "cancel") {
            // Verified mid-build op is Pause; destroy follows so a stuck SDK cannot
            // keep the user waiting on cancel.
            if (state_ == State::Building || state_ == State::Paused) {
                const auto pauseResult = api_.pause(session_);
                (void)pauseResult; // pause is best-effort before destroy
            }
            release();
        }
        else if (op == "foreground") {
            check(state_ == State::Building || state_ == State::Paused, "Running mode only applies during reconstruction");
            ok(api_.mode(session_, j.at("value").get<bool>() ? SPATIAL_RECON_RUNNING_FOREGROUND_MODE : SPATIAL_RECON_RUNNING_BACKGROUND_MODE), "Set running mode");
        } else if (op == "close") {
            // The existing owner mutex serializes this short read after success.
            // Always follow the original destroy path before disk work; optional
            // metadata failures never change MODEL_READY or keep a session alive.
            const auto path = workPath_ + "/portrait.refined.json";
            const auto inputPath=workPath_+"/portrait.inputs.json";
            Json cameras;
            Json inputTimes;
            try { if(!portraitInputTimes_.empty())inputTimes={{"schemaVersion",1},{"reconstructionId",jobId_},
                {"frames",portraitInputTimes_},{"truncated",portraitInputTimes_.size()>=4096}}; } catch (...) {}
            if (state_ == State::Saved) {
                bool existing=false;
                try {
                    std::ifstream prior(path);
                    if(prior.good()){
                        Json saved; prior>>saved;
                        existing=saved.value("reconstructionId","")==jobId_ && saved.contains("frames") &&
                            saved["frames"].is_array() && !saved["frames"].empty();
                    }
                } catch (...) {}
                if(!existing){try { cameras=copyRefinedCameras(); } catch (...) {}}
            }
            release();
            if(!inputTimes.is_null()){
                try { const auto temp=inputPath+".tmp"; {std::ofstream out(temp);out<<inputTimes.dump();out.close();
                    if(!out)throw std::runtime_error("Optional input map write failed");}std::filesystem::rename(temp,inputPath); } catch (...) {}
            }
            if (!cameras.is_null()) {
                try {
                    const auto temporary = path + ".tmp";
                    { std::ofstream out(temporary, std::ios::binary); out << cameras.dump(); out.flush();
                      if (!out) throw std::runtime_error("Optional camera write failed"); }
                    std::filesystem::rename(temporary, path);
                } catch (...) { /* quiet optional failure */ }
            }
        }
        else check(op == "status", "Unknown reconstruction operation");
    }
    refresh(); return status();
}
// ONE process-wide session: NAPI commands and the native AR frame loop must share it.
// (Two function-local statics here silently dropped every pushed frame on-device.)
static SpatialReconstruction& reconstructionSession() {
    static SpatialReconstruction session; return session;
}
Json reconstructionProcess(const Json& j, std::vector<uint8_t> rgb) {
    return reconstructionSession().execute(j, std::move(rgb));
}
int reconstructionPushAR(AREngine_ARSession* ar, AREngine_ARFrame* frame, int64_t time, bool tracking) {
    const auto status = reconstructionSession().pushARFrame(ar, frame, time, tracking);
    // The AR loop treats "no active capture" as benign; other codes are real statuses.
    return status == SPATIAL_RECON_STATUS_STAGE_NOT_INITIALIZED ? -1 : static_cast<int>(status);
}
}
