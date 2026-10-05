# 只读审查报告：新拍视频误报"没有空间位姿数据"（2026-10-04 21:0x）

本轮未修改任何代码。证据来源：设备 hilog（hdc 实时抓取，migration/device-run*.log）+
源码走读（D 工程 6725f0f 版本）。

## 一、问题一：位姿数据能否保存、以后对记录重建？

**结论：可行，但当前版本尚未实现，且现在拍的片段尚不可重放。**

- 当前路线：拍摄期间 AR 引擎逐帧估算位姿（6DoF pose + 内参 + tracking 状态），
  通过 PushARFrame 实时喂给 SDK；MP4 只存像素。会话关闭后位姿即消失。
- 可重放采集（未来特性）需要拍摄时把以下内容一并落盘成"采集包"：
  每帧图像（或图像引用）、真实 PTS/时间戳、内参 fx/fy/cx/cy、畸变系数、
  6DoF 位姿（四元数+平移）、tracking 状态、以及坐标合同（传感器方向/裁切/镜像）。
  重建时用 SDK 的 PushFrame（显式图像+内参+位姿接口）离线重放。
- 边界（任务书要求）：重放路径未实现并独立验证前，不得声称"MP4 可重建"，
  不得只存 frames_info 文本+MP4 就宣称支持重放。
- 本报告不实施该特性，仅确认可行性与数据合同。

## 二、问题二：为什么"刚刚新拍的视频"也报"没有空间位姿数据"？

### 设备日志铁证（21:01–21:02）

```
21:01:32 SELF_LOCAL_RECON_CREATED 8c827c97...     ← 第1次拍摄，重建会话创建成功
21:01:32 SELF_CAMERA_CAPTURE_STARTED
（第1段录制期间……无 CAMERA_SAVED 记录留在缓冲窗口内）
21:02:05 SELF_RECON_BEGIN_FAILED_NONFATAL Error: 请先结束当前重建任务
21:02:05 SELF_CAMERA_CAPTURE_STARTED              ← 第2次拍摄照常开始（错误被"不弹窗"策略吞掉）
21:02:28 SELF_RECON_BEGIN_FAILED_NONFATAL Error: 请先结束当前重建任务
21:02:28 SELF_CAMERA_CAPTURE_STARTED              ← 第3次拍摄
21:02:30 SELF_CAMERA_SAVED capture-1791118948874.mp4
21:02:30 SELF_RECON_CLIP_NOT_REPLAYABLE {"name":"capture-1791118948874.mp4",
          "hasJob":false,"activeClip":"capture-1791118948874.mp4"}
```

`hasJob:false` 且 `activeClip` 与新拍文件名**完全一致**——证明这是"新拍但会话创建失败"，
不是"旧片段无位姿"。此时提示语义错误：真正发生的是**本次采集期间重建会话不存在，
位姿帧从未被推送**（推帧入口要求会话处于 Capturing 态，无会话时每帧返回 -1 静默跳过），
所以这条提示对本例"歪打正着"，但归因文案会误导排查方向。

### 直接根因（代码走读，ReconstructionClient.ets + LocalReconstructionService.ets）

`ReconstructionClient.create` 的实现（沿自 S 原工程）：

```ts
async create(root,jobId,memoryBudgetBytes){
  if(this.jobId)throw new Error('请先结束当前重建任务');   // 客户端侧守卫
  this.jobId=jobId;                                        // ← 请求发出【前】就登记 ID
  return this.request({op:'create',...});                  // 若此请求失败，ID 仍留在客户端
}
```

我在 LocalReconstructionService.beginCapture 里加的重试逻辑：

```ts
try{await this.client.create(...);}
catch(error){
  if(!String(error).includes('in flight'))throw error;     // 非'in flight'直接上抛
  await sleep(2000);
  await this.client.create(...);                           // ← 第二次调用撞上守卫
}                                                          //    "请先结束当前重建任务"
                                                          //    该串不含'in flight'→再上抛
```

时序还原：
1. 第1次拍摄结束后（提交或异常路径使 napi 串行门被多秒级 StartSession 类操作占用）；
2. 用户很快再次按下快门 → beginCapture：
   - quietClose → close 操作撞门（'in flight'）→ catch 里替换了新 client（这个是对的）；
   - create 第1次：新 client 上先登记 jobId → request 撞门 'in flight' → 进入重试；
   - 等 2s → create 第2次：**第1次已把 jobId 登记在 client 上** → 守卫抛
     "请先结束当前重建任务" → 不含 'in flight' → 上抛；
3. CameraCaptureView 的"不弹窗/不阻塞快门"策略（上一轮按用户要求所加）把该错误
   静默吞掉，拍摄照常进行——但整个录制期间没有任何重建会话在接收位姿帧；
4. 拍完提交 → service.currentJobId()==='' → 走入"不可重放"分支 → 显示
   "这段拍摄没有保存空间位姿数据……"。

即：**重试逻辑自伤**（create 失败后未清理 client 上预登记的 jobId），叠加
**串行门被长操作占用**（'in flight' 高发窗口），再叠加**静默吞错策略**，
三者合成该误报。

### 建议修复方向（供 GPT 分析，本轮未实施）

1. ReconstructionClient.create：请求成功后再登记 jobId（或失败时回滚清理）；
   或 beginCapture 每次重试均使用全新 client 实例。
2. beginCapture 的重试分类应把"请先结束当前重建任务"也视为可恢复（先 close 再建）。
3. 消息语义拆分：
   - 新拍片段 & hasJob=false → "本次采集未能建立重建会话（原因：…），原片已保留，
     可再拍一次"；
   - 真·旧片段 → 维持现"无位姿数据"说明。
4. 更结构性的方向：把 create 提前到拍摄页 open() 阶段（避开快门时刻的串行门竞争），
   或为 status/close 增设不占用同一串行门的通道。
5. CameraCaptureView 吞掉 beginCapture 失败时，应在拍摄界面给出非阻塞式状态提示
   （如底部一行小字"本段将不做端侧重建"），保持"绝不弹窗绝不中断"的同时不隐瞒。

## 三、关联事实（背景，非本问题根因）

- 'in flight' 门竞争的深层原因：HMS StartSession 在本机同步执行可达数秒
  （曾在旧版本观察到 74 秒级阻塞，移除未验证的 RegisterNGCallbackFunc 后
  常规约 2–5 秒），期间 napi reconstruct 单飞门（reconstructionPending）被占。
- "不弹窗/不终止"策略是上一轮按用户明确要求加入的（版本 2e54e78），
  本案例说明吞错需要配合"非阻塞提示"才完整。
