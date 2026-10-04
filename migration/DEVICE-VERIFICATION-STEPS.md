# 新应用签名与真机验证步骤（需要你操作的部分）

D 工程（`D:\STUDY\College\mine\olay_harmony`）已可编译出 **unsigned** HAP（bundleName
`com.self.mirror.harmony`，应用名“SELF 端侧版”）。安装到 Pura 需要新的调试签名材料；
旧 `default_olay_*.p7b` 只授权 `com.self.mirror`，按任务边界不能冒用。

## 第 1 步：为新 bundle 生成调试签名（唯一人工步骤，约 1 分钟）

1. 用 DevEco Studio 打开工程目录 `D:\STUDY\College\mine\olay_harmony`
   （注意是 olay_harmony，不是原工程 olay）。
2. File → Project Structure → Signing Configs。
3. 勾选 **Automatically generate signature**（需处于华为账号登录态），点 OK。
   - DevEco 会向 AGC 为 `com.self.mirror.harmony` 申请调试 Profile，
     并把新的 signingConfigs 写回本工程 `build-profile.json5`（只改 D 工程文件）。
   - 新材料落在 `C:\Users\30243\.ohos\config\`（新文件，不覆盖旧证书/Profile/私钥）。
4. 若 Profile 未包含目标 Pura（设备未授权）：DevEco 登录态下连接 Pura（USB），
   在同一界面点 Register device / 或按提示在 AGC 添加设备 UDID 后重新生成。

完成后告诉我"签名已生成"，我会重新构建并核对 HAP 内实际 bundleName 与签名一致性，
然后给出安装命令（只装新 app，不卸载、不覆盖原 SELF）。

## 第 2 步：真机功能验证（我会引导，需要持机配合）

按任务书顺序，分阶段确认（每步失败都保留日志）：

1. **共存检查**：新 app 安装后与原 SELF 同时存在；原 app 打开一次确认作品仍在。
2. **拍摄页回归**：新 app 进入拍摄页——预览方向正确、鼻尖/圆环跟脸、
   覆盖扇区出现、快门可用（后置镜头；前置按钮为说明性禁用）。
3. **坐标合同验证**：对非对称图案（如纸面画箭头 F）拍摄验证：
   预览不拉伸、不镜像、鼻尖标记与实际位置重合（屏幕四角+中心各测一次）。
   若发现左右颠倒或旋转错误，告诉我现象，我调整 sensorOffset/UV 链后重装。
4. **端侧重建闭环**：真人授权拍摄（被拍者保持静止，持机者缓慢环绕）→
   结束拍摄 → 手机上重建（约 2-4 分钟）→ 自动入星辰 → 原查看器打开新 PLY。
5. **取消/后台**：重建中取消、退后台再回、旋转屏幕——状态正确、无幽灵作品。
6. **断电脑复测**：拔掉 USB，整机重启 app 后重新拍一次全流程，再回看上一件作品。

## 边界与已知限制（诚实清单，见交付报告详述）

- 前置摄像头 WORLD 重建本机 SDK 不支持（FRONT 仅 FACE/BODY）——自拍路线已禁用并说明。
- 录像为同源分析流的软件 H264（≤960、约 30fps），非原 AVRecorder 1920×1080；
  仅作采集记录/回看，不承诺可重建。
- 视频文件不含 AR 位姿元数据；中断的重建任务不可恢复（会诚实报失败并保留原片）。
- 旧 SELF 作品/数据完全不迁移；新 app 沙箱初始为空属预期。
- AI/聊天/护理仍走原有远端（依赖网络），与本地建模互不阻塞；无任何服务端密钥进 HAP。
- 人物画质以真人测试为准；静态物体验证不代替人像验收。
