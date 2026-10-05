# 交接审查文档：采集端记录 ↔ 历史重建 完整规约与当前进度

日期：2026-10-05 12:15。当前 HEAD：build47（方位变体已编译，**未装机**——按用户指示停在装机前，等待 GPT 审查方案）。

## 一、当前进度总览（事实，非推断）

### 已验证通过 ✅
1. **封存协议**（真机证据 11:40/11:47/11:51/11:54 四包）：
   `written=verified=候选数`（逐帧磁盘重开+长度+FNV哈希核验），SEALED 授予条件全满足；
   故障注入自检通过（长路径/独立哈希/防覆写/损坏检测）。
2. **磁盘仓库+统一解析**：跨进程索引扫描（manifest为源）、videoSha256 身份核验、
   历史/拍摄/重试同一 `resolve()` 入口。
3. **会话生命周期**：陈旧 Capturing 自动释放、归档竞态重试、单所有者队列、
   同包去重、`buildSettled` 释放。
4. **PushFrame 喂帧**：29 帧全部推送成功（`PushFrame` 返回 SUCCESS ×29，
   无一被拒——图像尺寸/格式/RGB/时序顺序均被 SDK 接受）。

### 当前卡点 ❌（唯一）
`StartSession` 后 SDK 完成回调返回 **1023700007 (STATUS_FAILED)**，~5 秒内失败。
已排除：时间戳新旧（原绝对时间与整包 rebase 均同错）。
未排除：**图像/位姿/内参的空间方位合同**（详见第四节）。

## 二、采集端归档规约（writer 侧，每帧 frame-index.jsonl 一行）

| 字段 | 值与来源 | 单位/约定 |
|---|---|---|
| seq/frameId | 候选序号（450ms 间隔，TRACKING 门控） | 1,2,3... |
| epoch | tracking 丢失时 +1 | 连续 TRACKING 段编号 |
| image.file | `frames/f{seq}.nv21` | 包内相对路径 |
| image.format | `nv21`（紧密，tight） | 无 padding |
| image.w/h | **1440×1080（横向，原始传感器方向）** | packNV21 scale=1 |
| image.bytes/hash | 长度 + FNV-1a64 | 封存时逐帧核验 |
| pose.quatXYZW | `ARCamera_GetPose`（**原始相机位姿，非显示向**）raw7[0..3] | C2W，世界系 |
| pose.translation | raw7[4..6] | 同上，米制（AR 系） |
| intrinsics.fx/fy/cx/cy | `ARCameraIntrinsics_GetFocalLength/PrincipalPoint` | **SDK 报告空间（实测竖屏 1080×1440）** |
| intrinsics.w/h | `GetImageDimensions` = **1080×1440（竖屏）** | 与 image.w/h 不同空间！ |
| distortion8 | `GetDistortion` 8 项 | SDK 序（k1,k2,p1,p2,k3,k4,k5,k6 假设） |
| timestamps.imageTsNs/arTsNs | `ARImage_GetTimestamp`/`ARFrame_GetTimestamp` | ns，字符串防精度丢失 |
| face.cx/cy/w/h | 同源检测器（NV21→RGBA→libfacedetection） | image 归一化坐标（横向空间） |

**参照事实（R 探针实测）**：AR 相机图像 1440×1080 横向；GetImageIntrinsics 返回
fx≈1022, cx≈531.6(≈1080/2), cy≈728.8(≈1440/2)——**K 在竖屏空间**。

## 三、重建端重放规约（reader 侧，doReplay 当前实现）

1. 读 manifest（须 SEALED/PARTIAL）+ frame-index.jsonl，逐帧读 NV21；
2. **NV21→BT.601 有限范围 RGB**（1.164/1.596/0.813/0.391/2.018 系数）；
3. 方位判定：`rotate = (intrW≠imageW) && (intrW==imageH) && (intrH==imageW)`
   → 当前 1440×1080 图 + 1080×1440 K ⇒ **rotate=true**；
4. rotate=true 时（'cw' 变体，装机版）：
   - 图像 90°CW：`dst(x_p,y_p)`，`x_p=x, y_p=h-1-y`（即 dst 索引 `[x][h-1-y]`）
   - 位姿：`q' = q ⊗ qz(-90°)`，位置不变
   - K：**原样使用竖屏报告值**（图像已旋入竖屏空间）
   - 推送尺寸 1080×1440
5. rotate='none' 变体（build47 未装机）：横向原图+原位姿+K 交换到横向空间
   （fx↔fy, cx'=h-cy, cy'=cx）
6. rotate='ccw' 变体（build47 未装机）：反向旋转+qz(+90°)
7. 时间戳：rebase=true（t-t0+now0 整包平移）为当前默认
8. distortion：原样（缺字段包容错为 0）
9. 帧按索引顺序推送（SDK 要求顺序）；每帧 PushFrame 成功后才继续

## 四、核心未决问题（需要 GPT 判定）

**DataFrame 的图像↔K↔位姿 三者空间合同到底是什么？**

已知事实：
- A. **PushARFrame（live，已验证成功）**：传原生 ARSession+ARFrame，SDK 内部
  自取图像+位姿+内参——不暴露合同。
- B. PushFrame 接受我们全部 29 帧（尺寸 1080×1440、RGB、时序）——输入层不拒。
- C. StartSession 后 ~5s 完成回调 1023700007——**构建初始化阶段失败**。

候选解释（按怀疑度）：
1. **位姿四元数补偿方向错**（cw 应为 ccw，或根本不该补偿——SDK 可能期望
   显示向位姿 `GetDisplayOrientedPose` 而非原始向）；
2. **K 应在横向空间**且图像不旋转（'none' 变体）；
3. **SDK 期望显示向位姿+竖屏图**（即用 GetDisplayOrientedPose 归档，旋转
   补偿已含其中，无需 q⊗qz）；
4. RGB 色彩/范围错（BT.601 limited vs full）——不太可能导致几何失败；
5. 29 帧覆盖/视差不足（12 秒环绕，live 同数据可建——R 实测 1604 帧采 60 关键帧，
   我们 2.2Hz×12s=26 帧或可，但比 live 少得多）；
6. distortion8 语义/顺序不匹配（该包缺字段被置 0——11:54 包在 01f0d3a 前封存）。

**注意**：11:54 的 9afc25f3 包 distortion8 缺失（置 0）。**最新代码封存的新包
带真实 distortion8**。做决定性实验建议用新拍包（但需用户配合）或先用
12:01 前的 3a18f7e8（同样缺 distortion8）。**所有现存可重放包都缺 distortion8**。

## 五、两侧同步性检查（用户关切点）

采集端记录 ↔ 重放端读取当前**字段级完全对齐**（同一 JSON 合同，writer 写什么
reader 读什么，无静默丢弃）。唯一的空间转换发生在 reader 的 rotate 分支——
这是**有意的显示空间适配**，但方向未经设备验证（即第四节问题）。

## 六、建议的实验矩阵（供 GPT 排序，我可自动化执行）

用 9afc25f3（29 帧）依次试，每轮 ~40 秒：
| # | 图像 | 位姿 | K | 时间 | 备注 |
|---|---|---|---|---|---|
| 1 | 竖屏CW | 原始q | 竖屏原值 | rebase | 已测：失败 |
| 2 | 竖屏CCW | 原始q | 竖屏原值 | rebase | build47 待测 |
| 3 | 横向原图 | 原始q | 横向交换 | rebase | build47 待测 |
| 4 | 竖屏CW | 显示向q† | 竖屏原值 | rebase | 需改采集/重算† |
| 5 | 同#1 | 同#1 | 同#1 | 原绝对时间 | 已测：失败 |

†显示向位姿当前未归档（只有原始向）。若 GPT 认为应加，可在**重放端用
q_display = q_pose_display_offset ⊗ q_raw 推算**（显示偏移=绕重力轴的设备
rotation，本机 portrait=90°CW），不需要改采集端——两侧合同保持同步。

## 七、设备自动化验证能力（已就绪）

uitest dumpLayout+uiInput click 全流程导航（设置→采集记录→建模）已跑通，
每轮实验约 40 秒，无需用户持机。终态日志 SELF_RECON_TERMINAL 携带完整
SDK 错误码。

## 八、请 GPT 决定

1. 实验矩阵的执行顺序（或补充新变体）；
2. 显示向位姿是否应进入归档合同（采集端加字段 vs 重放端推算）；
3. distortion8 缺失包是否应先排除（等一个带完整字段的新包再定论）；
4. 若全部方位变体失败，是否回退主路径为 PushARFrame live（归档继续保留，
   重放作为后续任务）。


## 勘误（2026-10-05 12:30，本轮实施时发现）

1. **第三节 vs 第六节矩阵矛盾**：第三节正确描述了代码实际（CW 加补偿 q'=q⊗qz(-90°)）；
   第六节矩阵行 #1 的"原始q"是**文档笔误**——12:06 和 12:10 两次失败实验实际都用了
   补偿 q。矩阵行 #4"显示向q"从未测试。

2. **新发现的更可能根因**（优先级高于方向假说）：doReplay 循环中复用单一
   std::vector<uint8_t> 作为 RGB 缓冲——每帧 assign() 覆写 + data() 传指针。
   SDK 头文件不保证 PushFrame 同步深拷贝 imageData。若延迟读取，全部 29 帧
   内容=最后一帧（零视差）→ 构建初始化必然失败（1023700007）。
   原 S 工程 live PushFrame 路径专门保留了逐帧缓冲（frames_ 成员，
   注释"RGB ownership is unspecified by PushFrame documentation:
   retain exact buffers until DestroySession"），重放路径遗漏了此关键设计。
   **修复**：改为 per-frame owned buffer（ownedFrames vector-of-vectors），
   保留到会话销毁。此修复与方向无关——即使方向也错，缓冲修复仍是必要前提。
