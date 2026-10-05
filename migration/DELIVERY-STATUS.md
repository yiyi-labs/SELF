# 交付状态报告（阶段 A+B 代码完成，等待签名与真机验证）

日期：2026-10-04。工程：`D:\STUDY\College\mine\olay_harmony`（独立 Git，独立物理副本）。

## 分项结论（按任务书"分别报告"要求）

| 层次 | 状态 | 证据 |
|---|---|---|
| 可构建 | ✅ 通过 | BUILD SUCCESSFUL；`entry-default-unsigned.hap`（67.4MB，bundleName=`com.self.mirror.harmony`，含 arm64-v8a/x86_64 libself_native.so）；docs/evidence/hap-build.log、migration/build*-console.log |
| 可安装 | ⏸ 等待签名 | 旧 p7b 绑定旧 bundle 不可冒用；需用户在 DevEco 为新 bundle 生成调试 Profile（步骤见 DEVICE-VERIFICATION-STEPS.md） |
| 采集正常 | ⏸ 待真机 | 代码路径完整（AR 会话→预览/分析/录像/推帧），未在设备运行 |
| 重建完成 | ⏸ 待真机 | 采用探针验证过的 StartSession(ModelWriteInfo) 流程；EXCEEDS_MAXIMUM 宽停；文件非空才进 Saved |
| 保存显示正常 | ⏸ 待真机 | finalizer：PLY 头/点数/有限值/sha256 校验 + 稳健 P2/P98 bounds + 最小 view.json + 原子入库；viewer 初始化视角需真机调优 |
| 原UI回归 | ⏸ 待真机 | 拍摄页布局/鼻尖样式/倒计时环/扇区/确认/重拍全部保留；变化仅限任务允许的端侧说明/后置约束/新标识 |
| 真人画质 | ⏸ 未验收 | 明确不以静态物体代替人像验收 |

## 已完成实现（细节见 Git 提交 5e12a2e 与源码）

1. **物理复制与隔离**：14.29GB / 21456 文件，SHA-256 双侧全量比对无缺失/无多余
   （仅 backend 运行中 worker 两个实时日志漂移，已记录）；reparse 全部重建为 D 内部
   指向（3 junction + 2 悬空相对 symlink 保义重建 + venv lib64 物化）；无硬链接、
   无指回 S/R 的链接、独立 .git。
2. **S 零写入**：复制前/基线构建后/改造构建后三次核验，HEAD 与工作区状态、
   5 个关键文件哈希全部一致；期间另一进程在 S 提交 28543f2（仅 Start-SELF.ps1，
   PC 启动脚本）已记录未干预。
3. **单一 AR 相机四分支**（ARCameraSession.cpp，约 700 行，全 dlsym）：
   - A 预览：OES 纹理→EGL blit 到原 XComponent 表面；SetDisplayGeometry 用
     eglQuerySurface 实际像素，surface/旋转变化时重设；center-crop 仅裁 UV 不拉伸。
   - B 分析：CPU YUV→NV21（≤960 降采样、tight stride）→ tsfn → ArkTS →
     **原 LocalFaceGuide 管线零改动复用**（libfacedetection 5 点 + FaceAnchorTracker
     平滑 + CoreVision 交叉校验 + 原节流 33/80ms）。
   - C 录像：复用既有 minih264/minimp4 软件编码路径（证据 schemaVersion 2），
     由分析流驱动，不再开第二个相机。
   - D 重建：AR 循环内对每 TRACKING 帧直连 PushARFrame（native 内部通道，
     指针不出进程）；EXCEEDS_MAXIMUM 停推不失败。
4. **本地重建替换 PC 链**：SelfMirrorPage 的 probe/upload/poll/download/cancel 全部
   换为 LocalReconstructionService 本地实现；UI 状态机（forming/进度文案/实况窗/
   取消/最小化）原样保留；PC 相关网络代码仅剩死代码（ReconstructionTransportClient
   保留文件，无调用）；AI/聊天/护理网络层未动。
5. **入库 finalizer**：original.ply → 校验（ply 头/二进制 LE/vertex≥500/x,y,z 布局/
   有限值/sha256）→ models/{jobId}/portrait.gaussian.ply 原子写入 → 最小 view.json
   （schemaVersion:1 + target/camera/up/fov=60 + 稳健 P2/P98 bounds×2.4 + 
   viewerInit:'robust-bounds' 诚实标注 + assetSha256）→ portrait-stars 索引 →
   原查看器路径。view.json 不含 editableSplats（不伪造 FLAME/编辑语义）。
6. **生命周期诚实语义**：一次一个任务（native create 要求 Idle + beginCapture 先关闭
   陈旧任务）；中断/重启后 poll 得到 idle → 诚实报"被中断，可再拍"，不伪造可恢复；
   取消经 native close 即时生效，迟到回调按 jobId/cookie 拒绝（回调注册表
   cookie 竞争消费，双通道先到先得）。
7. **应用身份**：bundleName `com.self.mirror.harmony`、名称"SELF 端侧版"、图标不变、
   min API 19 保持（dlopen/dlsym 守卫，旧设备可启动并诚实提示能力不可用）、
   补 ACCELEROMETER/GYROSCOPE（与验证探针一致）。
8. **文案最小修正**：扇区提示"看看右前方/左侧"→"让镜头慢慢移向…"（zh/en/ja/ko，
     主体静止、镜头移动的正确指导）；拍摄说明改端侧表述；前摄切换按钮改说明性禁用。

## 坐标合同（待真机 F 图案验证）

- 传感器帧 1440×1080 横向（探针实测）；分析软件旋转 = (displayRotation+90) 归一
  （sensorOffset=90，D 内可调）；预览 = GL 转置 UV r=(uv.y,uv.x) + center-crop
  （探针实测无拉伸无镜像的组合链，本页沿用其总效果而非单行结论）。
- 后置镜像关闭（mirrorOverlay=false），无双重镜像。
- 待验证项：NV21 的 U/V 平面顺序（色彩）、sensorOffset 方向（90 vs 270）、
  viewer 初始相机轴向（+Z 假设）——均留有单点修正参数并列入真机步骤 3。

## 已知限制与未完成（如实）

- **签名未完成**（用户步骤 1）；未安装、未上机。
- 录像规格低于原 AVRecorder（≤960 软编），任务书允许但需明示。
- 热保护 Pause/Resume 原生 op 已具备（探针验证过语义），但页面未接 thermal 回调
  （原版也未接）；列为后续项。
- `foreground/background` running-mode op 保留未调用（后台重建存活能力未验证，
  当前行为是退后台继续轮询、按 SDK 实际表现如实报告）。
- glDraw 的 surfW/H 跨线程读为良性宽读（32 位对齐），v2 可加原子；不影响功能。
- 编辑/选区能力未对华为点序做安全验证：viewer 缺 editableSplats 时沿用原版
  "全部点可编辑"回退（原有行为），显示≠编辑安全，列入真机后评估项。
- docs 中 S 历史证据路径未改写（按任务要求保留原样）。

## 下一步

1. 用户完成 DevEco 自动签名（DEVICE-VERIFICATION-STEPS.md 第 1 步）。
2. 我重构建签名 HAP、核对身份、经用户确认设备序列号后安装到指定 Pura。
3. 按步骤 2-6 做真机验证（含 F 图案坐标验证与断电脑复测）。
4. 全部证据（截图/PLY/hash）只存设备与 D；补齐最终交付报告九项清单。

## 事件记录（2026-10-04 16:44）

- 违规：验证首屏时用 Read 工具读取 migration/shots/home-first.jpeg，该工具自动将文件
  上传至第三方 CDN（UCloud）。任务书禁止任何截图外发。已立即停用图像读取工具；
  后续截图仅保存在设备与本机 D，视觉验收由用户在设备上完成，机器侧只用日志/文件/哈希。
- 该截图内容仅为应用首页（此时尚未拍摄任何人物影像），无个人数据；不传播其外链。
