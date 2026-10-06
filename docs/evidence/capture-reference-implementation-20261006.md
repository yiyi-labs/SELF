# 拍摄轻量记录与采后原片分析：当前生产接线

本轮起点 HEAD：`b9df2d239fe19217f70afea0d48838d3bb1d66e1`。沿用已有备份和回退状态，没有再次 restore。只修改 olay_harmony。此文记录代码与验收边界，不代表正脸定位已经完成真机闭环。

## 官方与本机声明

- [华为 GetRefinedFrame](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-spatial-recon-interface-h#hms_spatialrecon_getrefinedframe)：2026-10-06 再次打开官网并读取正文，确认返回优化相机内外参、索引从 0 开始、imageData 为 null。
- 本机 `sdk/default/hms/native/sysroot/usr/include/spatial/spatial_recon_interface.h`：GetRefinedFrame 的时间戳不因建模优化而改变。该详细注释不是网页原文。
- 本机 `ar/ar_engine_core.h`：GetPoseRaw 前四项为四元数，后三项为平移；ImageIntrinsics 必须先由 `ARCamera_GetImageIntrinsics(session,camera,intrinsics)` 填充。
- 本机 `@hms.ai.face.faceDetector.d.ts`：probability 为 0—1；pose 含 yaw/pitch/roll，单位为角度；points 保持厂商五点顺序；block 为 -1 未启用、0 无遮挡、1 遮挡。未混用 Android API。

## 字段真实来源和时刻

| 字段 | 对象、时刻与实现 |
|---|---|
| captureId | 原 `LocalReconstructionService.beginCapture` 生成 UUID，经原 `archiveBegin` 传入；侧车使用相同 ID |
| cameraId | 原单后置 WORLD AR 路径，应用标识 `ar-rear-world`，不是厂商返回的 cameraId |
| worldEpochId | 原 `arCameraOpen` 创建会话时生成 session 标识；不把短暂 tracking loss 当成新世界。失去 tracking 后连续性标为 unknown，匹配拒绝其后记录 |
| exposureId / imageTimestampNs | 原 `AREngine_ARImage` 在释放前调用 `ARImage_GetTimestamp`；以 int64 十进制字符串跨 NAPI/JSON |
| arTimestampNs | 同一次 `ARSession_Update` 的原 `ARFrame_GetTimestamp`；归档帧复用已有 getter 返回值 |
| arUpdateSeq | 原 `g.updates`；仅表示 Update，不冒充曝光 ID |
| rawPose | 同次 Update 的原 camera；归档时复用原 pose/getRaw 数值，其他原分析帧在合法 camera 生命周期读取；回调不读当前 pose |
| K/D/标定尺寸 | 同次 Update 的 camera 经 `GetImageIntrinsics` 填充新临时内参对象，再复制 getter 返回值及状态。失败为 null；不改旧归档 K、不改 SDK 输入 |
| 分析图引用 | 原 `AnalysisFrame.nv21`，原 NAPI ArrayBuffer；票据只持 JSON 数值，不额外持图、不再转全图 |
| 归档图引用 | 原 writer 完成 NV21 rename 和 index flush 后，复用原 `frameRecordJson` 的文件名、bytes、FNV hash；此前 source 的 imageRef 为 null |
| guide 原观测 | `LocalFaceGuide.processBytes` 原 `native.camera` 返回的 faces，以及原 `faceDetector.detect` 返回的 Face。记录发生在 UI mutation/tracker smoothing 之前 |
| guide ticket | `consumeBytes` 在首个异步分析前绑定 sourceJson；回调闭包带同一个 ticket。按 generation/capture/serial/5s deadline 拒绝取消、跨拍摄、乱序和过晚结果 |
| localOrderCheckNs | 原 `reconstructionPushAR` 封装参数 steadyNs，只用于本地递增检查。实际华为 `PushARFrame(session,ar,frame)` 没有 timestamp 参数 |
| 实际 PushFrame 时间 | 读取真正 `DataFrame.timestamp`，记录 source timestamp、rebase base/origin、archiveFrameId、图像引用和提交返回码；不改时间计算或推帧 |
| refined camera | 原唯一 owner 的 Saved→close 路径，优先已有 sidecar；否则 Destroy 前有限枚举，只复制 K/D/W/H/position/quat/time，Destroy 后落盘 |
| 模型绑定 | `finalize` 复用该 PLY 的已有 SHA256，写 portrait.input.json；captureId 从当前 build 绑定 pkgDir 的 manifest 读取，不用 currentClip 或最新 capture |

## 新增行为

1. `portrait-evidence/<captureId>/` 下写 exposure-links、sdk-submissions、guide-observations、timing 和 queue-stats。原 SEALED manifest/frame-index、图像、视频、位姿和 PLY 不被回填。
2. ArkTS guide 队列和 native writer 队列容量均为 128。native 用 try-lock，满/争用只丢可选记录；writer 批量刷缓冲，不做逐帧 fsync。guide 丢弃/拒绝与 native 队列高水位/丢弃/写失败分别计数。
3. 原检测调用数、节流值、像素 pack、软件旋转、相机配置、SDK 推帧调用和原 UI 平滑保持。当前工程原归档已有全图转换与本地检测，这个既有负载没有在本轮新增，也没有擅自移除。
4. AR loop 增加固定直方图统计帧间隔 P50/P95/P99；1ms 桶，上溢单独计数。snapshot timing 仅计新增 getter/值复制，不冒充全功能增量开销。
5. 采后 matcher 不持 camera owner mutex。仅接受同 capture、唯一 camera/world、已提交原图、正确原图 hash、唯一准确时间及有效优化相机。无 nearest 时间、无 SDK 索引当视频帧号。PushARFrame 要求至少三张运动相机下的 imageTs=arTs=refinedTs 精确交集；PushFrame 使用实际 rebase 映射。
6. 先形成交集，再选最多 8 张；原 guide 只在 exact FrameKey 命中时作为早期候选提示，其余在交集中均匀选取，绝不把 A 观测配到附近 B。
7. 原 Session 关闭后、原等待页面内串行调用静态 CoreVision。最多一张分析 PixelMap，无新拍摄/重建时才准入；native 返回后才释放 PixelMap，不用 Promise 超时冒充取消。可选视觉消费者共享批次所有权。
8. 原片副本旋转/缩放均记录；脸框保存四角逆变换，五点保留身份。仅单脸且 angle/score/脸宽符合门槛的图进入最多 3 个参考。
9. 源报告绑定 assetHash、reconstructionId、captureId、派生输入版本；相同输入不重复原片识别，新资料版本可有限重试。未命中静默保留模型。
10. 停止调用旧 `portraitFocus` 场景密度峰/整圈相机平均/0.35×faceH 后推方法。现有模型空间有界回退及水平相机约束保持；没有 source→PLY 证据时不声称由原片恢复了头心。

## 当前还没有通过的层（本节原记录，后续真机进展见末尾）

- `PortraitSourcePreparation` 的结果是原图、优化相机和候选观测；`coordinateContractId` 明确为 unverified。当前没有把它当作已验证三维头心写入 profile。
- 源相机按真实 K 重现最终 PLY、局部脸区可信深度、源参考到默认正面近景的生产闭环尚未接通。需先取得一组新记录并完成非原点、有旋转相机的实测投影，不能猜 CV/GL 基底或投票镜像。
- 现存第一份模型没有 portrait.refined.json；其已有 attempt 是 LOCAL_SUPPORT_UNKNOWN。没有重新建模、没有伪造旧相机、没有声称旧模型已经成功近景。
- 第二份旧模型 f2babfce… 经用户确认主动删除，仍在 deletedIds，不恢复它来凑“两模型通过”。
- 尚未有新真人拍摄/建模/释放/再拍摄的实测记录；P50/P95/P99 同条件基线对照、内存/热状态、首帧可见与缓存重开 0 新识别尚未真机验收。

## 已执行验证

- 57 项 JS/ArkTS 测试通过。新增测试加载实际 LocalFaceGuide/CaptureReferenceRepository 生产源，注入原 native analysis 回调延迟与乱序，覆盖 A/B pose、跨拍摄、取消、过期、队列过载、退休 capture 重入与像素变换。SDK 是替身，因此这是主机逻辑验证。
- 15 项 C++ 生产 matcher/writer 主机测试通过：准确交集、重复冲突、跨世界、缺图、错 hash、邻近时间拒绝、不同 clock、拒绝推帧、未提交图像、静止机位、多世界、真实 rebase 映射及错映射、实际磁盘写读。
- 另启独立进程从测试磁盘恢复相同 FrameKey 和高于 JS 安全整数范围的时间戳，结果一致。
- 指定 Pura 拒绝直接执行 /data/local/tmp 下独立测试二进制（Permission denied）。没有绕过系统限制；这组测试不计真机通过。
- 原构建链多次 BUILD SUCCESSFUL；中间两次音频准备遇到 Windows 文件占用，重跑原链成功，未改音频算法或构建链。
- 手势/编辑既有测试通过；没有为了旧 guide 长时间丢脸脚本的既有失败修改 tracker。

测试产物位于本工程 artifacts/capture-reference-*。包含用户私有数据的旧产物仍在忽略目录，未提交、未上传。

## 装机与继续条件

- 采集证据层提交：`8797095`。
- 最终原链构建日志：`artifacts/capture-reference-build-20261006-8.log`，BUILD SUCCESSFUL。
- 指定设备：`4VH0225A23002572`；bundle：`com.self.mirror.harmony`。
- 已安装 `entry-default-signed.hap`，返回 `install bundle successfully`；没有卸载、清数据或修改签名配置。
- 该 HAP SHA256：`a2b51930c024aa8980818070ca7efedf13eb584732a9ee8d0c1a0e44a7c2283b`。
- 用户解锁后启动成功；设备日志 10-06 19:17:38.955 输出 `SELF_PORTRAIT_EVIDENCE_RUNTIME {"active":false,"implementationVersion":"capture-reference-v1-20261006"}`，确认实际运行新 native 版本。此前锁屏启动失败已解除，没有重装或清数据。
- 解锁后只读检查尚无 `portrait-evidence` 目录，说明尚未取得本版的新拍摄证据；运行版本核对不计作拍摄、空间对应或性能验收。
- 解锁后还需一次正常真人拍摄与建模，才能取得实际 GetRefinedFrame 与新侧车；随后才能验证真实空间对应、源参考驱动的局部近景和性能，不重复要求用户拍摄试猜方向。

## 解锁后真机验证与源相机接入

实际新拍摄完成于设备时间 19:21，建模在约 19:24 成功。沿原 owner 正常释放，取得 28 组 GetRefinedFrame 数值；原包封存 35 张图，85 次 SDK 输入被接受。17 张原图与返回相机有唯一、准确的时间戳交集，剩余 18 张没有返回相机，不使用邻近帧补配。派生队列高水位 1、丢弃 0、写失败 0。采后实际分析 8 张原片，选出 1 张近正脸。

首次自动准备没有留下源分析结果，后续通过仅 debug 可用的既有资料分析入口补齐；未重建、未改原封存包。新增准入状态日志以捕获自动链的实际阻断条件。首次等待页面自动链还需下一轮正常拍摄实测，不能用手动补分析掩盖该项未验收。

本机实际坐标核验：

- API26 AR GetDistortion 仅定义 5 项，顺序 k1,k2,k3,p1,p2；新增记录改为真实 5 项和显式 layout，不再尾填 3 个零。原归档与 SDK 输入未修改。
- 原图 1440×1080，AR 标定 1080×1440，SDK 参考图 720×960。原图顺时针旋转 90° 后缩放，与同时间 SDK 图的灰度相关度 0.9983；额外套用 AR 去畸变反而仅 0.8980。生产只支持这次实证的旋转/缩放、优化 D 全零合同；其他情况拒绝。
- SDK 输入 frames_info 与 17 个同曝光 AR pose 的代数交叉核验表明，记录符合 `Xc=R*Xw+t`，`C=-R^T*t`。相机中心最大残差约 1.82e-6；坐标基底差异最大约 1.80e-6。这里只把该文件用于开发核验，生产相机仍来自 GetRefinedFrame。
- 实际 PLY loader 与实体没有位置变换。按优化 R/t 逆变换恢复原相机，锁定版 PlayCanvas 的本地渲染与 SDK 参考图整体相关度 0.9647、脸部相关度 0.9801。直接把 t 当相机中心不成立。
- 手机生产渲染再次独立复核源图五点，误差 0.56—3.58 像素。此后才调平相机、进行静态多视图深度求解与独立视图复核。没有 16 镜像投票、场景密度峰、固定脸距或全相机平均。

19:46 真机源参考取景成功：6 次模型检测、约 5.99 秒；局部 PLY 支持、五官纹理和最终可见性通过。最终 yaw 9.41°、pitch 6.52°、block 0，五点重投影最大 2.77 像素。相机 up=[0,1,0]、front 的竖直分量为 0。根据已通过的水平参考保留观察高度，并将其限制在实际三维眼口支持高度内，避免眼鼻均值抬高相机后失去正面。

profile 绑定 assetHash、派生输入版本、适配器版本、原 FrameKey、refined index。19:47 再次打开直接命中 profile，日志为 `FOCUS_SKIP profiled`，没有新检测，原图分析也未重跑。图像/PLY/pose/截图仅保留本地忽略目录，未提交或上传。

本次取景是有实测支持的 **face-only** 近景：导航包围区高度上限 0.55、宽度上限 0.82；未证明完整头部边界，不能把它报告成“完整头高 0.67 已验收”。旧保留作品的水平近景、自动新建等待链和同条件性能基线仍未通过。已删除作品继续保持删除状态。

主机回归 61 项通过（包含非原点旋转源相机、真实 PlayCanvas view 与非等焦/偏心 K 的投影及反投影、准确时间拒绝、参考高度、原手势/编辑）。原构建链成功，手机使用原签名覆盖安装；最新构建日志 `artifacts/capture-reference-source-camera-build-20261006-2.log`。真机及本地私有证据位于 `artifacts/portrait-device-ddd60991-20261006-1925/`。

该已装机 HAP SHA256：`8d51aad42fd558f34a3890b184e89f3c64796d69697dd87667a21692a614fcfa`。本轮源记录修正提交 `22db0fa`；源相机与近景/缓存提交 `01c2e69`。旧字幕及其他非本轮修改仍保持在工作区。

当前采集帧间隔 P50/P95/P99 上界为 243/280/282ms，新增数值 getter/复制平均约 0.145ms、最大约 0.338ms。这不是完整功能开销；缺少同条件旧版对照、内存和热状态比较，不能宣称性能验收通过。
