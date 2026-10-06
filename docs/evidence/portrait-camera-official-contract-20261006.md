# 拍摄参考机位与成品相机：官方核对记录

查询日期：2026-10-06。仅讨论初始人像取景，不修改建模输入、鼻尖、手势或 PLY。

## 已确认的官方能力

- [AR Engine 当前相机位姿](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/arengine-c-get-pose)：`HMS_AREngine_ARCamera_GetPose`、`HMS_AREngine_ARPose_GetPoseRaw` 可以读取当前相机的平移和旋转。
- [Spatial Recon 三维重建指南](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/spatial-recon-c-spatial-recon-pipeline)：`PushARFrame` 同时输入图像和 AR 信息；SDK 自动选择并保存关键帧，输入序号不能冒充最后优化帧序号。
- [GetRefinedFrame](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-spatial-recon-interface-h#hms_spatialrecon_getrefinedframe)：返回重建优化后的相机内外参，索引从 0 起；不返回图像像素。
- [DataFrame](https://developer.huawei.com/consumer/en/doc/harmonyos-references/capi-spatialrecon-hms-spatialrecon-dataframe)：位置 `[x,y,z]`、旋转四元数 `[x,y,z,w]`、纳秒 `int64_t` 时间戳，以及内参、畸变、图像尺寸。

本机商业 SDK API26 的 `spatial/spatial_recon_interface.h` 对 GetRefinedFrame 还有明确注释：成功建模后才能读取；建模不优化时间戳，因此可以按时间戳关联实际 Push 输入和优化帧；从 0 连续获取直至不可获取。官网接口页所展示的注释比本机头文件少。不可把本机头文件的详细注释误引为网页原文。

## 能确认与不能确认的边界

官方能力支持“同一曝光输入帧 → 优化相机”关联；它不直接提供人脸在成品中的三维位置。人脸框和 yaw/pitch 是图像检测结果，不能直接当成模型坐标或 Viewer Euler。

本次读到的官方网页没有充分说明优化相机到本工程 PlayCanvas PLY 的轴、单位、图像旋转、畸变及变换合同。因此，修改生产导航前仍须对同一源图、官方优化相机和实际 PLY 做投影对应验证。未验证时只能有限回退，不能编造坐标变换。

## 当前工程只读发现

- 原拍摄指南的识别时间使用处理时的 `Date.now()`；分析回调还没有把识别结果与同一原图/AR 帧身份准确串联。
- 原片归档有图像和 AR 时间戳。抽查一个保留作品，归档第一帧的时间戳与 SDK 工作目录一个同名 JPG/相机记录相符，但归档 K 为 0，图像尺寸与 SDK 记录不同。一次时间匹配不能证明像素/世界合同。
- SDK 旧工作目录仍有 `frames_info.txt` 和关键帧 JPG。这些可作开发调查资料；其参数是不是最终优化相机尚无已读取官方证明，不将其伪装为 GetRefinedFrame 输出。
- `PushARFrame` 的封装用进程时钟做本地顺序检查，这个时钟不是 SDK 图像时间戳；不得用它去匹配 refined 时间。
- replay 存在可选时间重基。未来记录应保存真实送入 SDK 的有效时间，并保留确定的原片映射，不能用最近邻或行号猜关联。

## 拍摄不卡顿的实施边界

拍摄期复用原识别，不增加 CoreVision 检测、分割、渲染搜索、图像转换或逐帧同步写盘。仅复制少量已有检测数值与准确帧身份，采用有界缓冲，交给既有异步持盘边界。缓冲满时丢弃可选参考，不能阻塞拍摄。

建模成功后从原唯一 Session owner 短读取优化相机数值，释放 Session，再在等待阶段进行精确关联、少量源图复核、水平相机的成品可见性验证与近景计算。成功或失败均持久化一次尝试；后续打开只读取已有结果，0 次识别。

当前尚未修改/部署这条拍摄期参考记录生产链，也未通过其真机性能与坐标验收。不能宣称原片优先路线已经完成。

## 本轮其他检查

此前缓存/页面生命周期修补源码已构建成功；48 项针对性测试通过，其中包含手势冻结核验。旧 camera-guidance 脚本在长时间丢脸断言处失败，其相关 guide/tracker 源码本轮未改，不扩展修改去改变冻结行为。

用户明确确认第二份旧作品是主动删除，保持其删除状态，未恢复、未重建该作品。
