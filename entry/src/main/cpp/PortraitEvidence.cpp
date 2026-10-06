#include "PortraitEvidence.h"
#include <atomic>
#include <algorithm>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <map>
#include <mutex>
#include <thread>
#include <set>
#include <cmath>

namespace self {
using Json = nlohmann::json;
class PortraitEvidenceWriter {
public:
    const std::string captureId, directory;
    struct Item { std::string stream; Json value; };
    std::mutex mutex;
    std::condition_variable signal;
    std::deque<Item> queue;
    std::thread thread;
    bool stopping = false, writing = false;
    std::atomic<uint64_t> queued{0}, written{0}, dropped{0}, errors{0}, highWater{0};
    PortraitEvidenceWriter(std::string capture, std::string dir) : captureId(std::move(capture)), directory(std::move(dir)) {
        std::filesystem::create_directories(directory);
        thread = std::thread([this] { run(); });
    }
    ~PortraitEvidenceWriter() { stop(); }
    void stop() {
        { std::lock_guard<std::mutex> lock(mutex); stopping = true; }
        signal.notify_all();
        if (thread.joinable()) thread.join();
    }
    bool append(const char* stream, Json value) {
        // A slow writer cannot stall AR, archive or detector callbacks.
        std::unique_lock<std::mutex> lock(mutex, std::try_to_lock);
        if (!lock.owns_lock() || stopping || queue.size() >= 128) { ++dropped; return false; }
        queue.push_back({stream, std::move(value)}); ++queued;
        if (queue.size() > highWater.load()) highWater = queue.size();
        lock.unlock(); signal.notify_one(); return true;
    }
    Json status() const {
        return {{"captureId", captureId}, {"queued", queued.load()}, {"written", written.load()},
            {"droppedOptional", dropped.load()}, {"writeErrors", errors.load()}, {"highWater", highWater.load()},
            {"capacity", 128}, {"schemaVersion", 1}};
    }
    void flush() {
        std::unique_lock<std::mutex> lock(mutex);
        signal.wait(lock, [this] { return queue.empty() && !writing; });
    }
private:
    void run() {
        std::map<std::string, std::ofstream> files;
        while (true) {
            std::deque<Item> batch;
            {
                std::unique_lock<std::mutex> lock(mutex);
                signal.wait(lock, [this] { return stopping || !queue.empty(); });
                if (stopping && queue.empty()) break;
                batch.swap(queue); writing = true;
            }
            for (const auto& item : batch) {
                try {
                    auto& file = files[item.stream];
                    if (!file.is_open()) file.open(directory + "/" + item.stream + ".jsonl", std::ios::app);
                    file << item.value.dump() << '\n';
                    if (!file) ++errors; else ++written;
                } catch (...) { ++errors; }
            }
            // Buffered batches, never per-frame fsync and never an AR-thread IO.
            for (auto& file : files) { file.second.flush(); if (!file.second) ++errors; }
            try {
                std::ofstream out(directory + "/queue-stats.json.tmp"); out << status().dump(); out.close();
                if (out) std::filesystem::rename(directory + "/queue-stats.json.tmp", directory + "/queue-stats.json");
            } catch (...) { ++errors; }
            { std::lock_guard<std::mutex> lock(mutex); writing = false; }
            signal.notify_all();
        }
    }
};
static std::shared_ptr<PortraitEvidenceWriter> current;
std::shared_ptr<PortraitEvidenceWriter> portraitEvidenceCurrent() { return std::atomic_load(&current); }
void portraitEvidenceBegin(const std::string& archiveDir, const std::string& captureId) {
    // Called from the existing start command, not the camera loop. A new capture
    // invalidates old tickets; already queued old data stays in its old directory.
    try {
        const auto root = std::filesystem::path(archiveDir).parent_path().parent_path();
        auto next = std::make_shared<PortraitEvidenceWriter>(captureId, (root / "portrait-evidence" / captureId).string());
        auto previous = std::atomic_exchange(&current, std::move(next));
        if (previous) previous->stop(); // never leave a join to the last AR-loop reference
    } catch (...) { std::atomic_store(&current, std::shared_ptr<PortraitEvidenceWriter>{}); }
}
bool portraitEvidenceAppend(const std::shared_ptr<PortraitEvidenceWriter>& writer, const char* stream, Json value) {
    return writer && writer->append(stream, std::move(value));
}
std::string portraitEvidenceCapture(const std::shared_ptr<PortraitEvidenceWriter>& writer) { return writer ? writer->captureId : ""; }
Json portraitEvidenceStatus() { auto w = portraitEvidenceCurrent(); auto out=w ? w->status() : Json{{"active", false}};
    out["implementationVersion"]="capture-reference-v1-20261006";return out; }
Json portraitEvidenceGuide(const Json& request) {
    auto w = portraitEvidenceCurrent();
    const auto& evidence = request.at("evidence");
    const auto& source = evidence.at("source");
    if (!w || source.value("captureId", "") != w->captureId) return {{"ok", false}, {"reason", "CROSS_CAPTURE"}};
    if (!source.contains("frameKey") || source.value("imageTimestampNs", "").empty())
        return {{"ok", false}, {"reason", "UNKNOWN_EXPOSURE"}};
    return {{"ok", w->append("guide-observations", evidence)}};
}
void portraitEvidenceFlush() { auto w = portraitEvidenceCurrent(); if (w) w->flush(); }

namespace {
bool validId(const std::string& id) { return !id.empty() && id.size()<=80 && id.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")==std::string::npos; }
Json readJson(const std::filesystem::path& path) {
    if(!std::filesystem::exists(path) || std::filesystem::file_size(path)>16*1024*1024) return nullptr;
    std::ifstream file(path); Json value; file>>value; return value;
}
std::vector<Json> readRows(const std::filesystem::path& path) {
    std::vector<Json> rows;
    if(!std::filesystem::exists(path)||std::filesystem::file_size(path)>32*1024*1024)return rows;
    std::ifstream file(path); std::string line;
    while(rows.size()<20000 && std::getline(file,line))if(!line.empty())rows.push_back(Json::parse(line));
    return rows;
}
bool verifiedImage(const std::filesystem::path& package, const Json& image) {
    const std::string relative=image.value("file","");
    if(relative.rfind("frames/f",0)!=0||relative.find("..")!=std::string::npos||relative.find('\\')!=std::string::npos)return false;
    const auto path=package/relative;
    const int64_t bytes=image.value("bytes",int64_t(0));
    if(bytes<=0||bytes>64*1024*1024||!std::filesystem::exists(path)||
        std::filesystem::is_symlink(path)||std::filesystem::file_size(path)!=static_cast<uint64_t>(bytes))return false;
    std::ifstream input(path,std::ios::binary); uint64_t hash=1469598103934665603ull;
    char buffer[65536]; int64_t read=0;
    while(input){input.read(buffer,sizeof(buffer)); const auto n=input.gcount();read+=n;
        for(std::streamsize i=0;i<n;++i){hash^=static_cast<uint8_t>(buffer[i]);hash*=1099511628211ull;}}
    return read==bytes && std::to_string(hash)==image.value("hash","");
}
bool numericArray(const Json& value, size_t count) {
    if(!value.is_array()||value.size()!=count)return false;
    for(const auto& n:value)if(!n.is_number()||!std::isfinite(n.get<double>()))return false;
    return true;
}
}
Json portraitCandidateIndex(const Json& request) {
    const auto captureId=request.at("captureId").get<std::string>(), jobId=request.at("jobId").get<std::string>();
    const auto root=std::filesystem::path(request.at("root").get<std::string>());
    if(!validId(captureId)||!validId(jobId)||!root.is_absolute()||std::filesystem::canonical(root)!=root)
        throw std::runtime_error("Invalid portrait input identity");
    const auto package=root/"capture-packages"/captureId, evidence=root/"portrait-evidence"/captureId;
    Json out{{"schemaVersion",1},{"inputVersion","capture-reference-v1"},{"captureId",captureId},{"reconstructionId",jobId},
        {"assetHash",request.at("assetHash")},{"clockContractId","unknown"},{"coordinateContractId","unverified"},
        {"matches",Json::array()},{"candidates",Json::array()},{"rejections",Json::object()}};
    auto reject=[&](const char* reason){auto& n=out["rejections"][reason];n=n.is_number()?n.get<int>()+1:1;};
    const auto refined=readJson(root/"self-reconstruction"/jobId/"portrait.refined.json");
    if(refined.is_null()||refined.value("reconstructionId","")!=jobId){out["status"]="REFINED_CAMERAS_UNAVAILABLE";return out;}
    const auto manifest=readJson(package/"manifest.json");
    if(manifest.is_null()||manifest.value("captureId","")!=captureId||manifest.value("state","")!="SEALED"){
        out["status"]="SOURCE_ARCHIVE_NOT_SEALED";return out;
    }
    const auto links=readRows(evidence/"exposure-links.jsonl"), submissions=readRows(evidence/"sdk-submissions.jsonl"),
        guides=readRows(evidence/"guide-observations.jsonl");
    // Derived input version only; no image rehash in the capture path. Newly
    // available metadata permits a bounded new attempt, unchanged inputs do not.
    uint64_t version=1469598103934665603ull;
    for(const auto& part:{refined.dump(),Json(links).dump(),Json(submissions).dump(),Json(guides).dump()})
        for(unsigned char c:part){version^=c;version*=1099511628211ull;}
    out["inputVersion"]="capture-reference-v2-ranked-"+std::to_string(version);
    if(links.empty()){out["status"]="EXPOSURE_LINKS_UNAVAILABLE";return out;}
    std::map<std::string,std::vector<Json>> byTime, byUpdate;
    std::map<std::string,std::vector<Json>> replayInputs;
    const bool replay=refined.value("inputKind","")=="rgb";
    if(replay){
        const auto inputs=readJson(root/"self-reconstruction"/jobId/"portrait.inputs.json");
        if(inputs.is_null()||inputs.value("reconstructionId","")!=jobId){out["status"]="SDK_INPUT_MAP_UNAVAILABLE";return out;}
        for(unsigned char c:inputs.dump()){version^=c;version*=1099511628211ull;}
        out["inputVersion"]="capture-reference-v2-ranked-"+std::to_string(version);
        for(const auto& input:inputs.at("frames"))if(input.value("captureId","")==captureId && input.value("status",-1)==0)
            replayInputs[input.value("archiveFrameId","")].push_back(input);
    }
    std::map<std::string,size_t> exposureCount;
    for(const auto& camera:refined.at("frames"))byTime[camera.at("timestampNs").get<std::string>()].push_back(camera);
    for(const auto& push:submissions)if(push.value("status",-1)==0 && push.value("captureId","")==captureId)
        byUpdate[push.value("worldEpochId","")+"/"+push.value("arUpdateSeq","")].push_back(push);
    for(const auto& row:links)++exposureCount[row.value("imageTimestampNs","")];
    std::vector<Json> matched;
    std::set<std::string> worldSegments;
    for(const auto& row:links)worldSegments.insert(row.value("worldEpochId","")+"/"+row.value("cameraId",""));
    if(worldSegments.size()!=1){out["status"]="MULTIPLE_CAMERA_WORLD_SEGMENTS";return out;}
    for(const auto& row:links) {
        if(row.value("captureId","")!=captureId||row.value("worldContinuity","")!="session-continuous"||row.value("trackingState",-1)!=0){reject("WORLD_OR_CAPTURE_UNKNOWN");continue;}
        const auto time=row.value("imageTimestampNs","");
        if(exposureCount[time]!=1){reject("DUPLICATE_EXPOSURE");continue;}
        std::string effectiveTime=time;
        Json inputMap=nullptr;
        if(replay){
            const auto& maps=replayInputs[row.value("archiveFrameId","")];
            if(maps.size()!=1||maps[0].value("sourceTimestampNs","")!=time||maps[0].at("sourceImage")!=row.at("imageRef")||
                maps[0].value("archiveEpoch",-2)!=row.value("archiveEpoch",-1)){reject("REPLAY_MAP_UNKNOWN_OR_AMBIGUOUS");continue;}
            effectiveTime=maps[0].at("effectiveTimestampNs").get<std::string>();inputMap=maps[0];
        }else{
            if(!row.contains("arTimestampNs")||!row["arTimestampNs"].is_string()||row["arTimestampNs"]!=time){reject("CLOCK_RELATION_UNKNOWN");continue;}
            const auto& pushes=byUpdate[row.value("worldEpochId","")+"/"+row.value("arUpdateSeq","")];
            if(pushes.size()!=1||pushes[0].value("cameraId","")!=row.value("cameraId","")||pushes[0]["arTimestampNs"]!=time){reject("SUBMISSION_UNKNOWN_OR_AMBIGUOUS");continue;}
        }
        const auto& cameras=byTime[effectiveTime];
        if(cameras.size()!=1){reject(cameras.empty()?"NO_REFINED_EXPOSURE":"DUPLICATE_REFINED_TIME");continue;}
        const auto& camera=cameras[0];
        if(!numericArray(camera.at("K"),4)||!numericArray(camera.at("D"),8)||!numericArray(camera.at("position"),3)||!numericArray(camera.at("quatXYZW"),4)||
            camera["K"][0].get<double>()<=0||camera["K"][1].get<double>()<=0){reject("INVALID_REFINED_CALIBRATION");continue;}
        double quatNorm=0;for(const auto& n:camera.at("quatXYZW"))quatNorm+=n.get<double>()*n.get<double>();
        if(std::abs(quatNorm-1)>0.001){reject("INVALID_REFINED_QUATERNION");continue;}
        if(row.value("imageState","")!="committed"||!verifiedImage(package,row.at("imageRef"))){reject("SOURCE_HASH_OR_COMMIT_INVALID");continue;}
        matched.push_back({{"source",row},{"refined",camera},{"sdkInput",inputMap}});
    }
    // At least three real exposures with a moving camera, not one coincident number.
    bool moved=false;
    for(size_t i=1;i<matched.size();++i)if(matched[i]["refined"]["position"]!=matched[0]["refined"]["position"]||
        matched[i]["refined"]["quatXYZW"]!=matched[0]["refined"]["quatXYZW"])moved=true;
    out["exactIntersectionCount"]=matched.size();
    if(matched.size()<3||!moved){out["status"]="CLOCK_MULTIFRAME_EVIDENCE_INSUFFICIENT";return out;}
    out["clockContractId"]=replay?"explicit-PushFrame-effective-time-v1":"observed-identical-image-ar-refined-v1";
    out["clockEvidence"]={{"exactExposures",matched.size()},{"movingCamera",moved},{"nearestMatching",false},
        {"sdkArgument",replay?"PushFrame DataFrame.timestamp; explicit rebase map":"PushARFrame(session,arSession,arFrame); no timestamp argument"}};
    for(const auto& match:matched)out["matches"].push_back({{"frameKey",match["source"]["frameKey"]},
        {"refinedIndex",match["refined"]["sdkFrameIndex"]},{"timestampNs",match["refined"]["timestampNs"]}});
    // Source ordering is archive commit order. Preserve an early reference and
    // spread remaining work across the exact intersection; never a nearby image.
    const size_t count=std::min<size_t>(8,matched.size());
    std::set<std::string> guideKeys;
    for(const auto& guide:guides)if(guide.contains("source")&&guide["source"].value("captureId","")==captureId&&
        guide.contains("observation")&&guide["observation"].is_array()&&guide["observation"].size()==1)
        guideKeys.insert(guide["source"].value("frameKey",""));
    std::set<size_t> selected;
    // Existing CoreVision values only rank exact-exposure candidates after
    // reconstruction; they do not establish a frontal source observation.
    std::map<std::string,double> rank;
    for(const auto& guide:guides){
        if(guide.value("kind","")!="corevision-raw"||!guide.contains("source")||
           guide["source"].value("captureId","")!=captureId||!guide.contains("observation")||
           !guide["observation"].is_array()||guide["observation"].size()!=1)continue;
        const auto& face=guide["observation"][0];
        if(!face.contains("pose")||!face.contains("probability")||!face["probability"].is_number()||face["probability"].get<double>()<.9)continue;
        const auto& pose=face["pose"];
        if(!pose.contains("yaw")||!pose["yaw"].is_number()||!pose.contains("pitch")||!pose["pitch"].is_number())continue;
        const double yaw=std::abs(pose["yaw"].get<double>()),pitch=std::abs(pose["pitch"].get<double>());
        if(!std::isfinite(yaw)||!std::isfinite(pitch)||yaw>35||pitch>30)continue;
        const auto key=guide["source"].value("frameKey","");const double score=yaw+pitch*.25;
        if(!rank.count(key)||score<rank[key])rank[key]=score;
    }
    std::vector<std::pair<double,size_t>> ranked;
    for(size_t i=0;i<matched.size();++i){const auto key=matched[i]["source"].value("frameKey","");
        if(rank.count(key))ranked.push_back({rank[key],i});}
    std::sort(ranked.begin(),ranked.end());
    for(const auto& candidate:ranked){if(selected.size()>=4)break;selected.insert(candidate.second);}
    if(selected.empty())for(size_t i=0;i<matched.size()&&selected.size()<2;++i)if(guideKeys.count(matched[i]["source"].value("frameKey","")))selected.insert(i);
    const size_t remaining=count-selected.size();
    for(size_t i=0;i<remaining;++i)selected.insert(i*(matched.size()-1)/std::max<size_t>(1,remaining-1));
    for(size_t i=0;i<matched.size()&&selected.size()<count;++i)selected.insert(i);
    for(const auto i:selected)out["candidates"].push_back(matched[i]);
    out["status"]="EXACT_INTERSECTION_READY";
    return out;
}
}
