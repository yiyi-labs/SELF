# SELF鸿蒙端侧版：建模核心代码地图 + 设计说明 + 全部验证记录

日期：2026-10-05 13:20。HEAD：ac5f84c。

---

## 一、建模核心代码文件（完整路径）

### Native层（C++，编译进 libself_native.so）

| 文件 | 职责 |
|---|---|
| `entry/src/main/cpp/SpatialReconstruction.h` | 类声明、API函数指针表、状态机定义 |
| `entry/src/main/cpp/SpatialReconstruction.cpp` | **核心建模实现**：dlopen/dlsym SDK、会话生命周期、doCreate/doStart/doReplay、帧推送、进度轮询、PLY写出 |
| `entry/src/main/cpp/ARCameraSession.h` | AR相机接口声明 |
| `entry/src/main/cpp/ARCameraSession.cpp` | **AR采集+归档**：AREngine会话、GL预览、NV21分析流、同步采集包（writer/封存/自检）、人脸检测 |
| `entry/src/main/cpp/napi.cpp` | NAPI入口：reconstruct/camera/arCamera三个方法注册 |
| `entry/src/main/cpp/CameraPipeline.h/.cpp` | 遗留软编码录像+人脸检测（detectFaces公有接口） |

### ArkTS层（编译进HAP）

| 文件 | 职责 |
|---|---|
| `entry/src/main/ets/services/ReconstructionClient.ets` | SDK命令封装：probe/create/replay/push/start/status/pause/resume/close，带事务回滚 |
| `entry/src/main/ets/services/LocalReconstructionService.ets` | **服务编排**：采集包仓库（磁盘索引）、统一resolve入口、单所有者队列、重放/直播切换、验证重放、finalizer（PLY校验+入库+人像取景） |
| `entry/src/main/ets/pages/SelfMirrorPage.ets` | 主页面：submitCapture→resolve→build→trackReconstruction→pollReconstruction→finalize→activateGaussian |
| `entry/src/main/ets/pages/CameraCaptureView.ets` | 拍摄页：AR相机预览/鼻尖/录像/扇区，beginCapture/finishCapture |

### 构建链

| 文件 | 职责 |
|---|---|
| `entry/src/main/cpp/CMakeLists.txt` | 编译配置（不链SDK stub库，纯dlsym） |
| `entry/src/main/cpp/types/libself_native/Index.d.ts` | NAPI类型声明 |

---

## 二、设计说明（按数据流顺序）

### 2.1 采集阶段（拍摄中）

```
单一AREngine WORLD后置相机（ARCameraSession.cpp arLoop线程 ~60Hz）
├─ A. GPU纹理→XComponent预览（GL blit，center-crop UV）
├─ B. CPU图像→NV21≤960降采样→tsfn→ArkTS→原LocalFaceGuide管线（libfacedetection 5点+平滑）
├─ C. 同源分析流→软编码H264→录像MP4
└─ D. 同步采集包归档（每100ms一个候选帧）：
     ├─ 全分辨率NV21（1440×1080横向，紧密打包）
     ├─ 原始位姿（ARCamera_GetPose，raw7=[qx,qy,qz,qw,tx,ty,tz]，C2W）
     ├─ SDK内参（GetImageIntrinsics → fx/fy/cx/cy + distortion8[8]）
     ├─ 双时间戳（ARImage_GetTimestamp + ARFrame_GetTimestamp，ns字符串）
     └─ 人脸框（同源检测器，归一化坐标）
```

**归档提交协议**（writer线程）：
```
候选帧入有界队列(≤20) → 独立写盘线程：
  唯一临时文件(.tmp) → 完整写入+flush → 重开验证 → rename提交（拒绝覆写已提交帧）
  → 索引行(frame-index.jsonl，含FNV-1a哈希)
封存(archiveEnd)：
  → 等待writer完成 → 逐帧从磁盘重开文件核验长度+哈希
  → verified=committed=enqueued-dropped 且零错误 → SEALED
  → 否则 PARTIAL（带错误详情）
```

### 2.2 建模阶段（提交后）

```
用户点建模 → resolve()（内存绑定→磁盘索引→videoSha256核验）
→ build(pkg)（单所有者队列，同包去重）
→ 释放live会话（如有）→ 关闭AR相机
→ doReplay（新SDK会话）：
     读frame-index.jsonl → 逐帧读NV21 → NV21→BT.601 RGB
     → 方位适配（cw：图像90°CW+位姿q'=q⊗qz(-90°)+竖屏K原样）
     → PushFrame(DataFrame)（每帧独立owned buffer保留到会话销毁）
     → 全帧推完后 → StartSession(ModelWriteInfo→PLY路径, callback)
→ 进度轮询（5s间隔）→ 完成回调 → 状态saved
→ finalize：PLY校验→原子入库→view.json（人像取景）→星辰索引→查看器
```

### 2.3 关键设计决策

**为什么不直接用PushARFrame？**
任务书要求"先持久化采集，再排队重建"——数据独立性（重启可重建）。
live PushARFrame被保留为A/B对照腿。

**为什么用dlsym而不是直接链接？**
minAPI 19兼容（API 23+才有SpatialRecon），旧设备可启动（诚实降级）。

**DataFrame字段填充**（SpatialReconstruction.cpp doReplay）：
```cpp
HMS_SpatialRecon_DataFrame frame{};
frame.imageWidth = pushW;  // 1080（旋转后竖屏）
frame.imageHeight = pushH; // 1440
frame.focalX/principalX = intr.fx/cx（SDK报告的竖屏空间值，原样）
frame.distortionCoef[8] = intr.distortion8（原样）
frame.position[3] = pose.translation（C2W原始值）
frame.rotation[4] = pose.quatXYZW（C2W原始四元数，补偿后）
frame.timestamp = 原始ns（或rebase后）
frame.imageData = ownedFrames.back().data()（独立buffer）
frame.format = SPATIAL_RECON_IMAGEDATA_FORMAT_RGB
```

---

## 三、SDK头文件关键合同（本机API26）

```
文件：.../hms/native/sysroot/usr/include/spatial/spatial_recon_interface.h

HMS_SpatialRecon_DataFrame {
    float focalX, focalY;           // 像素单位焦距
    float principalX, principalY;   // 像素单位主点
    float distortionCoef[8];        // [k1,k2,p1,p2,k3,k4,k5,k6]
    int32_t imageWidth, imageHeight;
    float position[3];              // 相机位置（未说明C2W/W2C）
    float rotation[4];              // 四元数[x,y,z,w]（未说明方向）
    int64_t timestamp;              // 纳秒
    uint8_t *imageData;             // RGB指针（所有权未说明）
    HMS_SpatialReconImageDataFormat format; // 仅RGB枚举
};

PushFrame注意：帧必须按顺序推送；StartSession后不再接受推帧。
```

**头文件未说明的关键项**：
- imageData是同步深拷贝还是延迟读取
- position/rotation是C2W还是W2C
- 是否有最小帧数要求
- RGB是interleaved还是planar
- 是否需要去畸变图像

---

## 四、全部验证实验记录（按时间序）

### 实验环境
- 设备：Pura 80 Pro (LMR-AL00)，HarmonyOS 7.0.0.107，API26
- SDK：本机DevEco Studio安装的HMS native SDK
- 测试包：capture-packages/{id}/，NV21全分辨率+位姿+内参+哈希

### 实验结果汇总

| # | 时间 | 变量 | 帧数 | 结果 | 错误码 |
|---|---|---|---|---|---|
| 1 | 12:06 | cw+原时间+单缓冲 | 29 | PushFrame×29成功→StartSession完成回调失败 | 1023700007 |
| 2 | 12:10 | cw+rebase+单缓冲 | 29 | 同上 | 1023700007 |
| 3 | 13:05 | cw+rebase+owned buffer | 29 | 同上 | 1023700007 |
| 4 | 13:07 | ccw+rebase+owned buffer | 29 | 同上 | 1023700007 |
| 5 | 13:08 | none+rebase+owned buffer | 29 | 同上 | 1023700007 |
| 6 | 13:12 | cw+W2C+rebase+owned buffer | 19 | 同上 | 1023700007 |
| 7 | 13:16 | cw+C2W+rebase+owned buffer | 171 | 同上 | 1023700007 |

**共同模式**：所有PushFrame调用返回SUCCESS（SDK排队层接受），StartSession后~5秒完成回调返回STATUS_FAILED。

### 对照组（PushARFrame live路径）

| 时间 | 路径 | 帧率 | 结果 |
|---|---|---|---|
| 多次历史记录 | live PushARFrame | ~60Hz | ✅ 重建成功，PLY输出，模型入库 |
| 11:40 | live（同一次采集的数据） | ~60Hz | ✅ FINALIZED，110k-184k点 |

**结论**：同一场景同一采集会话中，PushARFrame成功、PushFrame失败。

---

## 五、已排除假说清单（附证据）

| 假说 | 排除方式 | 证据 |
|---|---|---|
| 时间戳过旧 | 原绝对时间与整包rebase同错 | 实验#1和#2 |
| 缓冲生命周期 | per-frame owned buffer仍失败 | 实验#3 |
| 方向cw/ccw/none | 三变体同错 | 实验#3/4/5 |
| C2W vs W2C | 位姿求逆仍失败 | 实验#6 |
| 帧数不足 | 171帧（10Hz密采样）仍失败 | 实验#7 |
| distortion8缺失 | 新包有完整字段仍失败 | 实验#6/7（84ae4b00/b639806686） |
| RGB格式错误 | NV21→BT.601标准转换+仅RGB枚举可用 | 头文件确认 |

## 六、剩余未排除假说

1. **PushFrame需要SDK内部追踪数据**（特征匹配/深度估计等），仅RGB+位姿不够做初始SfM
2. **RGB排列方式**：头文件说"three-channel"但未明确interleaved vs planar
3. **图像需预先去畸变**：D≠0时SDK可能要求已校正图像
4. **SDK内部最小帧率要求**：即使171帧（10Hz），可能需要更高连续帧率

---

## 七、当前代码状态

- 归档/封存/索引/resolve：✅ 完全工作
- 封存协议（逐帧验证+SEALED）：✅ 完全工作
- 自检（故障注入）：✅ 通过
- PushARFrame live：✅ 完全工作（历史验证）
- PushFrame重放：❌ 全部实验失败于1023700007
- 人像取景（射线定位）：已实现，待PushFrame成功后验证
- 查看器（360°环绕+缩放）：已实现，待PushFrame成功后验证

## 八、建议GPT分析方向

1. DataFrame的imageData是interleaved RGB还是planar？有没有官方示例代码可参考？
2. PushFrame是否要求图像已去畸变？
3. 有没有已知的PushFrame最小帧数/帧率要求？
4. PushARFrame与PushFrame在SDK内部处理上有什么本质区别？
5. 是否应该回退live主路径并准备华为最小复现？
