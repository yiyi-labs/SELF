#include "SpatialReconstruction.h"
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
using self::SpatialReconApi;
using self::SpatialReconstruction;
using Json=nlohmann::json;
namespace self { Json detectFaces(const std::vector<uint8_t>&,int,int) { return Json::array(); } }
namespace {
HMS_SpatialReconCallbackFunc completion=nullptr;
int reads=0,destroys=0;bool failRead=false;std::string cameraPath;
auto code(int n) {return static_cast<HMS_SpatialReconStatus>(n);}
void check(bool ok,const char* why) {if(!ok)throw std::runtime_error(why);}
SpatialReconApi mock() {
  SpatialReconApi a;a.loaded=true;
  a.support=[](HMS_SpatialReconModelType){return code(0);};
  a.create=[](HMS_SpatialReconModelType,const char*,HMS_SpatialRecon_Session** s){*s=reinterpret_cast<HMS_SpatialRecon_Session*>(1);return code(0);};
  a.destroy=[](HMS_SpatialRecon_Session*){check(!std::filesystem::exists(cameraPath),"disk work before destroy");++destroys;return code(0);};
  a.push=[](HMS_SpatialRecon_Session*,HMS_SpatialRecon_DataFrame*){return code(0);};
  a.pushAR=[](HMS_SpatialRecon_Session*,AREngine_ARSession*,AREngine_ARFrame*){return code(0);};
  a.start=[](HMS_SpatialRecon_Session*,HMS_SpatialRecon_ModelWriteInfo* w,HMS_SpatialReconCallbackFunc cb){std::ofstream(w->modelFile)<<"mock-ply";completion=cb;return code(0);};
  a.callback=[](HMS_SpatialRecon_Session*,HMS_SpatialReconNGCallbackFunc,void*){return code(0);};
  a.progress=[](HMS_SpatialRecon_Session*,float* p,HMS_SpatialReconStage* s){*p=1;*s=SPATIAL_RECON_STAGE_FINISHED;return code(0);};
  a.save=[](HMS_SpatialRecon_Session*,HMS_SpatialRecon_ModelWriteInfo*,HMS_SpatialReconCallbackFunc){return code(0);};
  a.pause=[](HMS_SpatialRecon_Session*){return code(0);};a.resume=a.pause;
  a.mode=[](HMS_SpatialRecon_Session*,HMS_SpatialReconRunningMode){return code(0);};
  a.refined=[](HMS_SpatialRecon_Session*,int i,HMS_SpatialRecon_DataFrame* f){
    ++reads;if(failRead||i==2)return code(1023700007);
    f->timestamp=9007199254740993LL+i;f->imageWidth=1440;f->imageHeight=1080;
    f->focalX=800;f->focalY=801;f->principalX=720;f->principalY=540;
    f->position[0]=.123f;f->rotation[3]=1;f->distortionCoef[7]=.01f;
    f->imageData=reinterpret_cast<uint8_t*>(1);return code(0);
  };return a;
}
Json op(const char* name,const std::string& id){return {{"op",name},{"jobId",id}};}
}
int main(int argc,char** argv){
  if(argc!=2)return 2;const auto root=std::filesystem::canonical(argv[1]).string();
  Json tests=Json::array();int failed=0;
  for(const auto id:{"success","unavailable","failed-read","cancel"}){
    try{
      reads=destroys=0;failRead=std::string(id)=="failed-read";
      cameraPath=root+"/self-reconstruction/"+id+"/portrait.refined.json";
      auto a=mock();if(std::string(id)=="unavailable")a.refined=nullptr;
      SpatialReconstruction r(a);
      r.execute({{"op","create"},{"root",root},{"jobId",id},{"memoryBudgetBytes",1024}});
      for(int i=0;i<2;i++)r.pushARFrame(reinterpret_cast<AREngine_ARSession*>(1),reinterpret_cast<AREngine_ARFrame*>(2),10+i,true);
      if(std::string(id)=="cancel"){
        r.execute(op("cancel",id));check(reads==0&&destroys==1,"cancel queried refined metadata");
      }else{
        r.execute(op("start",id));completion(code(0));
        check(r.execute(op("status",id))["state"]=="saved-unverified","model success changed");
        check(r.execute(op("close",id))["state"]=="idle"&&destroys==1,"owner not released");
        Json saved;std::ifstream(cameraPath)>>saved;
        if(std::string(id)=="success"){
          check(reads==3&&saved["frames"].size()==2,"enumeration did not terminate");
          check(saved["frames"][0]["timestampNs"]=="9007199254740993","timestamp precision lost");
          check(saved["frames"][0]["quatXYZW"][3]==1,"numeric copy changed");
        }else check(saved["frames"].empty(),"optional failure invented cameras");
      }
      tests.push_back({{"name",id},{"passed",true}});
    }catch(const std::exception& e){++failed;tests.push_back({{"name",id},{"passed",false},{"error",e.what()}});}
  }
  std::cout<<Json({{"injectedSdk",true},{"passed",4-failed},{"failed",failed},{"tests",tests}}).dump()<<std::endl;
  return failed?1:0;
}
