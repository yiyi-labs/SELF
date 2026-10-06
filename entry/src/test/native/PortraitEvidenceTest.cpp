#include "PortraitEvidence.h"
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
using Json=nlohmann::json;
namespace {
void check(bool value,const char* why){if(!value)throw std::runtime_error(why);}
void write(const std::filesystem::path& path,const Json& value){std::filesystem::create_directories(path.parent_path());std::ofstream(path)<<value.dump();}
void rows(const std::filesystem::path& path,const std::vector<Json>& values){std::filesystem::create_directories(path.parent_path());std::ofstream out(path);for(auto& value:values)out<<value.dump()<<'\n';}
uint64_t hash(const std::string& bytes){uint64_t h=1469598103934665603ull;for(unsigned char b:bytes){h^=b;h*=1099511628211ull;}return h;}
}
int main(int argc,char** argv){
 if(argc!=2&&argc!=3)return 2;
 const auto root=std::filesystem::canonical(argv[1]);
 if(argc==3){
  const auto result=self::portraitCandidateIndex({{"root",(root/"exact-moving-intersection").string()},
      {"captureId","captureA"},{"jobId","jobA"},{"assetHash",std::string(64,'a')}});
  const bool passed=result["candidates"].size()==4&&result["candidates"][0]["source"]["imageTimestampNs"]=="9007199254740993";
  std::cout<<Json{{"newProcessDiskRecovery",true},{"passed",passed},{"sourceIdentity",result["candidates"][0]["source"]["frameKey"]}}.dump()<<std::endl;
  return passed?0:1;
 }
 int passed=0,failed=0;Json tests=Json::array();
 for(const auto name:{"exact-moving-intersection","duplicate-exposure","duplicate-refined","wrong-world","missing-image",
   "wrong-hash","nearby-time-rejected","different-ar-clock","rejected-push","source-not-committed","static-camera-clock-unproved",
   "mixed-world-segments","explicit-rebase","wrong-rebase","rank-exact-guides"}){
  try{
   const auto path=root/name;std::filesystem::create_directories(path);
   const auto package=path/"capture-packages"/"captureA",evidence=path/"portrait-evidence"/"captureA";
   write(package/"manifest.json",{{"captureId","captureA"},{"state","SEALED"}});
   std::vector<Json> links,pushes;Json cameras=Json::array();
   for(int i=0;i<(std::string(name)=="rank-exact-guides"?20:4);++i){
    const auto ts=std::to_string(9007199254740993LL+i*10000000LL),seq=std::to_string(i+1);
    const auto file="frames/f"+seq+".nv21";const std::string bytes="123456";
    std::filesystem::create_directories(package/"frames");std::ofstream(package/file,std::ios::binary)<<bytes;
    links.push_back({{"captureId","captureA"},{"archiveFrameId","f"+seq},{"archiveEpoch",0},{"frameKey","captureA/rear/world1/"+ts},{"imageTimestampNs",ts},{"arTimestampNs",ts},
      {"worldEpochId","world1"},{"cameraId","rear"},{"worldContinuity","session-continuous"},{"trackingState",0},
      {"arUpdateSeq",seq},{"imageState","committed"},{"imageRef",{{"file",file},{"bytes",6},{"hash",std::to_string(hash(bytes))}}}});
    pushes.push_back({{"captureId","captureA"},{"worldEpochId","world1"},{"cameraId","rear"},{"arUpdateSeq",seq},{"arTimestampNs",ts},{"status",0}});
    cameras.push_back({{"sdkFrameIndex",20+i},{"timestampNs",ts},{"K",{800,801,720,540}},{"D",{0,0,0,0,0,0,0,0}},
      {"position",{i,2,3}},{"quatXYZW",{0,.70710678,0,.70710678}}});
   }
   const std::string id=name;
   if(id=="rank-exact-guides"){
    std::vector<Json> guides;
    for(const int index:{13,14,15,16})guides.push_back({{"kind","corevision-raw"},{"source",{{"captureId","captureA"},{"frameKey",links[index]["frameKey"]}}},
      {"observation",Json::array({{{"probability",.99},{"pose",{{"yaw",index-13},{"pitch",20}}}}})}});
    auto nearby=guides[0];nearby["source"]["frameKey"]=links[10]["frameKey"].get<std::string>()+"1";
    nearby["observation"][0]["pose"]={{"yaw",0},{"pitch",0}};guides.push_back(nearby);
    auto cross=nearby;cross["source"]={{"captureId","captureB"},{"frameKey",links[10]["frameKey"]}};guides.push_back(cross);
    rows(evidence/"guide-observations.jsonl",guides);
   }
   if(id=="duplicate-exposure")for(auto row:std::vector<Json>(links))links.push_back(row);
   if(id=="duplicate-refined")for(auto row:Json(cameras))cameras.push_back(row);
   if(id=="wrong-world")for(auto& row:links)row["worldContinuity"]="unknown-after-tracking-loss";
   if(id=="missing-image")for(auto& row:links)row["imageRef"]["file"]="frames/f999.nv21";
   if(id=="wrong-hash")for(auto& row:links)row["imageRef"]["hash"]="0";
   if(id=="nearby-time-rejected")for(auto& row:cameras)row["timestampNs"]=std::to_string(std::stoll(row["timestampNs"].get<std::string>())+1);
   if(id=="different-ar-clock")for(auto& row:links)row["arTimestampNs"]="123";
   if(id=="rejected-push")for(auto& row:pushes)row["status"]=-1;
   if(id=="source-not-committed")for(auto& row:links)row["imageState"]="pending";
   if(id=="static-camera-clock-unproved")for(auto& row:cameras)row["position"]={1,2,3};
   if(id=="mixed-world-segments")links[3]["worldEpochId"]="world2";
   const bool replay=id=="explicit-rebase"||id=="wrong-rebase";
   if(replay){Json inputs=Json::array();for(size_t i=0;i<links.size();++i){
       const auto effective=std::to_string(1790000000000000000LL+i*10000000LL);
       inputs.push_back({{"captureId","captureA"},{"archiveFrameId",links[i]["archiveFrameId"]},{"archiveEpoch",0},
           {"sourceImage",links[i]["imageRef"]},{"sourceTimestampNs",links[i]["imageTimestampNs"]},
           {"effectiveTimestampNs",id=="wrong-rebase"?"100":effective},{"status",0}});
       cameras[i]["timestampNs"]=effective;
   }write(path/"self-reconstruction"/"jobA"/"portrait.inputs.json",{{"reconstructionId","jobA"},{"frames",inputs}});}
   rows(evidence/"exposure-links.jsonl",links);rows(evidence/"sdk-submissions.jsonl",pushes);
   write(path/"self-reconstruction"/"jobA"/"portrait.refined.json",{{"reconstructionId","jobA"},{"inputKind",replay?"rgb":"ar"},{"frames",cameras}});
   const auto result=self::portraitCandidateIndex({{"root",path.string()},{"captureId","captureA"},{"jobId","jobA"},{"assetHash",std::string(64,'a')}});
   if(id=="exact-moving-intersection"||id=="explicit-rebase"){
    check(result["candidates"].size()==4,"exact intersection missing");
    check(result["candidates"][0]["refined"]["sdkFrameIndex"]==20,"SDK index was treated as source frame index");
    check(result["candidates"][0]["source"]["imageTimestampNs"]=="9007199254740993","nanosecond identity lost");
    check(result["coordinateContractId"]=="unverified","clock equality invented a PLY basis");
   }else if(id=="rank-exact-guides"){
    check(result["candidates"].size()==8,"analysis budget changed");
    for(const int index:{13,14,15,16}){
     bool found=false;for(const auto& candidate:result["candidates"])if(candidate["source"]["frameKey"]==links[index]["frameKey"])found=true;
     check(found,"late exact frontal guide was omitted");
    }
    for(const auto& candidate:result["candidates"])check(candidate["source"]["frameKey"]!=links[10]["frameKey"],"nearby/cross-capture guide selected unrelated frame");
   }else check(result["candidates"].empty(),"unproven relation accepted");
   ++passed;tests.push_back({{"name",name},{"pass",true}});
  }catch(const std::exception& e){++failed;tests.push_back({{"name",name},{"pass",false},{"error",e.what()}});}
 }
 try{
   const auto package=root/"writer"/"capture-packages"/"captureA";
   self::portraitEvidenceBegin(package.string(),"captureA");auto writer=self::portraitEvidenceCurrent();
   check(self::portraitEvidenceAppend(writer,"guide-observations",{{"frameKey","captureA/rear/world/9007199254740993"},{"pose",{1,2,3}}}),"queue rejected first record");
   self::portraitEvidenceFlush();
   Json restored;std::ifstream(root/"writer"/"portrait-evidence"/"captureA"/"guide-observations.jsonl")>>restored;
   check(restored["frameKey"]=="captureA/rear/world/9007199254740993" && restored["pose"][0]==1,"disk identity mismatch");
   ++passed;tests.push_back({{"name","real-writer-disk-roundtrip"},{"pass",true}});
 }catch(const std::exception& e){++failed;tests.push_back({{"name","real-writer-disk-roundtrip"},{"pass",false},{"error",e.what()}});}
 std::cout<<Json{{"passed",passed},{"failed",failed},{"syntheticData",true},{"tests",tests}}.dump()<<std::endl;
 return failed?1:0;
}
