# SELF · 项目结构导览

> 当前版本运行方式先读 [README-native.md](README-native.md)（原生 ES3 主界面、DeepSeek 接入与验证）；PC 重建服务逐文件说明见 [backend/README.md](backend/README.md)。本文件是全仓库结构与"东西在哪"的总索引。

## 一句话回答：鸿蒙应用在 `entry` 吗？

**是，但不全面。**

- 设备上安装的应用（包名 `com.self.mirror`）只来自 `entry/` 这一个模块：根 `build-profile.json5` 的 `modules` 数组里仅注册了 `entry`，HAP 产物在 `entry/build/default/outputs/default/entry-default-unsigned.hap`（交付副本 `artifacts/SELF-debug-unsigned.hap`）。
- `entry` 不等于整个项目。本仓库是"鸿蒙应用 + PC 重建后端 + Web 渲染器/查看器 + 资产/脚本/文档"的完整工作区：`renderer-web` 与 `viewer-gs` 的构建产物会被打包进 `entry` 的 rawfile，`shared` 的产品数据随包分发，`backend` 是平板通过 HTTP 对接的 PC 重建服务。只看 `entry` 会漏掉这些上游来源。

## 目录总览

```
olay/
├── AppScope/                  应用级配置：app.json5（bundleName com.self.mirror）、全局图标与字符串
├── build-profile.json5        工程级构建配置：签名、产品（targetSdk 26.0.0 / 兼容 5.1.1(19)）、模块注册（仅 entry）
├── oh-package.json5           工程级 OHPM 依赖清单（锁定在 oh-package-lock.json5）
├── hvigorfile.ts + hvigor/    Hvigor 构建入口与配置（hvigor-config.json5）
├── package.json               Node 侧依赖与 npm 脚本（three / playcanvas / esbuild / playwright-core）
├── Start-SELF.cmd / .ps1      PC 重建服务一键启动（调 scripts/Start-ReconstructionServer.ps1）
│
├── entry/                     ★ 唯一鸿蒙 HAP 模块 = 设备上安装的应用（详见下节）
├── backend/                   PC 重建服务：Windows FastAPI(app.py, 127.0.0.1:8787) + WSL GPU worker(worker.py)
├── renderer-web/              three.js 编辑渲染器源码（构建后注入 entry 的 rawfile/renderer）
├── viewer-gs/                 3DGS 网页查看器（个人星系 / 宇宙视图、护理语调）
├── shared/                    应用与后端共享的数据契约与审校后的产品资料
├── scripts/                   构建 / 安装 / 测试 / 巡检脚本（PowerShell + Node + Python）
│
├── assets/                    随包资产：示例 head GLB、蒙版、音轨、第三方素材（进 rawfile/assets）
├── assets-src/                资产抓取源（LeePerrySmith-r186 头模、regions.json）
├── docs/                      设计 / 验证 / 契约 / 评审文档与 evidence 证据目录
├── licenses/                  第三方许可（three、Hypium、minimp4、libfacedetection 等）
├── artifacts/                 交付副本（HAP、源码证据 zip、SHA-256 清单、self-build-cmd.exe）
├── dist/                      renderer-web 的桌面构建产物（本地服务 / 桌面测试用）
│
├── README.md                  本文件：结构导览
├── README-native.md           当前原生版本说明（先读）
├── SELF_HarmonyOS_Codex_Prompt_FINAL.md                     最初完整需求提示词（项目起点）
└── SELF_HarmonyOS_Native_DeepSeek_Codex_20260922.md        原生 + DeepSeek 路线提示词
```

## entry/ —— 唯一鸿蒙模块

```
entry/
├── build-profile.json5 / hvigorfile.ts / oh-package.json5
│        模块级构建配置；依赖 libself_native.so（file:./src/main/cpp/types/libself_native）
└── src/
    ├── main/
    │   ├── module.json5       模块清单：EntryAbility（主入口）+ NativeProbeAbility；
    │   │                      设备 phone / tablet / 2in1；权限 INTERNET + CAMERA(inuse)
    │   ├── ets/               ArkTS 源码（55 个文件，五个分组）
    │   │   ├── entryability/  2 个 Ability：EntryAbility、NativeProbeAbility
    │   │   ├── pages/         21 个页面/组件：SelfMirrorPage 主界面、CameraCaptureView 采集、
    │   │   │                  PersonalPortraitEditor、Galaxy*/NightSky 等星空视图、ProductCard 等
    │   │   ├── services/      26 个服务：CameraCaptureSession/相机、ReconstructionTransportClient 传输、
    │   │   │                  LocalFaceGuide 人脸、AmbientAudio 音频、Olay* 产品仓库、UiText 多语言等
    │   │   ├── domain/        4 个领域逻辑：EditPlan、PolicyEngine、SessionStore、SupportFlow
    │   │   └── bridge/        2 个原生渲染桥：NativeRendererPort、RendererBridge
    │   ├── cpp/               C++ 原生管线（编译为 libself_native.so）
    │   │   ├── napi.cpp、RendererSession、CameraPipeline、ImagePipeline、SpatialReconstruction、
    │   │   │   GltfAssetLoader、ProductScene、RegionSelection、EditCompositor、PhotoOrientation 等
    │   │   ├── vendor/        第三方 C 库：libfacedetection、minih264、minimp4
    │   │   └── types/libself_native/   NAPI 类型声明（oh-package 依赖入口）
    │   └── resources/
    │       ├── base/          图标、字符串、profile（main_pages 路由）
    │       └── rawfile/       随包静态资源：renderer/（renderer-web 构建产物）、assets/（GLB/蒙版/
    │                          音轨/第三方）、galaxy-assets、products（含 3d）、ui 图标、licenses、
    │                          native-fixtures、audio
    ├── ohosTest/              Hypium 仪器测试：testability、testrunner、gs-probe rawfile
    ├── test/                  桌面侧源：native/（SpatialCapabilityProbe.cpp、SpatialReconstructionTest.cpp）
    └── .test/                 测试构建中间产物（生成物，勿手改）
```

设备侧对应关系：安装到鸿蒙设备（如 MatePad Edge）后，代码位于 `/data/app/el1/bundle/public/com.self.mirror`，应用数据在 `/data/app/el2/100/base/com.self.mirror`（files/haps/preferences 等）。

## backend/ —— PC 重建服务

两段式架构（详见 [backend/README.md](backend/README.md)）：Windows 上的 FastAPI 服务（`app.py`，127.0.0.1:8787）负责对话、目录与 `/v1/reconstruction` 采集传输；真正跑 GPU 的建模 worker 在 WSL（`worker.py`），由 `scripts/Start-ReconstructionServer.ps1` 启动。两者不通过 import 通信，只共享作业目录（默认指到 `backend/.data/reconstruction/`）。

```
backend/
├── app.py / worker.py         HTTP 服务入口 / WSL GPU 建模 worker
├── *.py                       67 个根模块（对话、契约、传输、live_* 视频处理链、legacy 训练链等）
├── tests/                     pytest 测试（test_contracts、test_cancel 等）
├── models/                    模型资产：face_landmarker.task、selfie_multiclass tflite、canonical_face_model.obj
├── .venv / .venv-recon        Windows API 环境 / WSL 重建环境（本地生成，不入库）
├── .data/                     运行数据：reconstruction 作业目录等
├── .sources / archive/        来源记录与归档
└── README.md                  逐文件职责速查表与调用关系
```

## renderer-web/ 与 viewer-gs/ —— Web 渲染两端

| 目录 | 角色 | 去向 |
|---|---|---|
| `renderer-web/` | three.js 编辑渲染器源码（src/bridge、effects、scene、selection；tests 为 TS 单测） | `scripts/build.mjs` 构建后注入 `entry/.../rawfile/renderer/`，桌面副本在 `dist/` |
| `viewer-gs/` | 3DGS 查看器：`gs-edit.js` 编辑、`universe*.js` 个人星系、`tone.js` 护理语调；含 index/universe/preview 三页 | 由 `scripts/build-gs-viewer.mjs` 等构建，测试在 `viewer-gs/tests/` |

## shared/ —— 共享契约与产品资料

```
shared/
├── contracts/        candidate-plan-v1.schema.json、snapshot-v1.schema.json、effect-registry-v1.json
├── products/         audit-v2/（审校发布清单、产品档案、来源复核）+ OLAY 目录与图片清单
└── camera-dependencies.json   相机依赖审计数据（scripts/Check-Camera-Dependencies.py 消费）
```

## scripts/ —— 构建与测试脚本（60+）

| 分组 | 代表脚本 |
|---|---|
| 环境与构建 | `Check-Environment.ps1`、`Build-Hap.ps1`、`build.mjs`、`Package-Delivery.ps1`、`Prepare-NativeResources.ps1` |
| 资产 | `Fetch-Assets.ps1`、`prepare-assets.mjs`、`validate-assets.mjs`、`prepare-audio.mjs`、`build-product-*.py` |
| 安装与设备 | `Install-Emulator.ps1`、`Connect/Watch-ReconstructionDevice.ps1`、`Check-TabletCamera.ps1` |
| 后端 | `Setup-Backend.ps1`、`Start-Backend.ps1`、`Start-ReconstructionServer.ps1`、`Start-ReconstructionDesktop.ps1`、`Test-Backend.ps1` |
| 原生/设备测试 | `Test.ps1`、`Test-Native.ps1`、`Test-DeviceSuite.ps1`、`Test-Spatial*.ps1`、`Collect-NativeProbe.ps1` |
| 浏览器/模拟器 | `browser-*.mjs`、`emulator-full-test.mjs`、`emulator-immersive-test.mjs` |
| UI 烟测 | `Smoke-Tablet-*.ps1`、`Smoke-Galaxy-*.ps1`、`Smoke-Portrait-Find.ps1` |
| 领域单测 | `test-camera-guidance.mjs`、`test-galaxy-resilience.mjs`、`test-star-naming.mjs` 等 |

## 常用命令速查

```powershell
Set-Location 'D:\STUDY\College\mine\olay'
& .\scripts\Check-Environment.ps1          # 环境自检
& .\scripts\Build-Hap.ps1                  # 更新 rawfile 后构建 HAP
& .\scripts\Install-Emulator.ps1           # 安装到设备/模拟器（多设备须 -Device 'hdc 序列号'）
& .\scripts\Test.ps1; & .\scripts\Test-Native.ps1   # 桌面 + Hypium 测试
.\Start-SELF.ps1                           # 一键启动 PC 重建服务（health: 127.0.0.1:8787 engine=ready）
& .\scripts\Package-Delivery.ps1           # 重新生成交付 HAP、源码 zip 与 SHA-256 清单
```

npm 侧等价入口见根 `package.json`（`npm run build` / `test` / `test:emulator` 等）。构建细节、DevEco 启动步骤与 Previewer 差异见 [docs/start-in-deveco.md](docs/start-in-deveco.md)。

## 文档索引（docs/）

- 验收与状态：[validation.md](docs/validation.md)（28 项清单）、[validation-native.md](docs/validation-native.md)、[validation-overhaul.md](docs/validation-overhaul.md)、[overhaul-implementation.md](docs/overhaul-implementation.md)
- 契约与模型：[contracts.md](docs/contracts.md)、[model-contract.md](docs/model-contract.md)、[asset-contract.md](docs/asset-contract.md)、[api-compatibility.md](docs/api-compatibility.md)
- 相机与采集：[camera-real-device-20260923.md](docs/camera-real-device-20260923.md)、[camera-guidance-20260924.md](docs/camera-guidance-20260924.md)、[camera-fullscreen-validation.md](docs/camera-fullscreen-validation.md)、[camera-tracking-validation.md](docs/camera-tracking-validation.md)、[capture-automatic-guidance.md](docs/capture-automatic-guidance.md)
- 重建路线：[reconstruction-server-20260924.md](docs/reconstruction-server-20260924.md)、[usb-reconstruction-transfer-20260924.md](docs/usb-reconstruction-transfer-20260924.md)、[native-reconstruction-review.md](docs/native-reconstruction-review.md)、[matepad-edge-3dgs-verification.md](docs/matepad-edge-3dgs-verification.md)
- 设计与参考：[design.md](docs/design.md)、[references.md](docs/references.md)、[environment.md](docs/environment.md)、[spatial-runtime-options.md](docs/spatial-runtime-options.md)
- 证据：`docs/evidence/`（模拟器截图、Hypium 日志、浏览器结果 JSON）；历史仅存：`docs/historical/`

## 历史与状态备注

- 本仓库由 `SELF_HarmonyOS_Codex_Prompt_FINAL.md` 建立工程；迁移前的 WebGL/ArkWeb 历史说明与旧调试技巧（GLB 纹理 V 翻转、CSP `connect-src blob:`、RenderTarget 物理像素 viewport 等）已并入 README-native.md 与 docs；`docs/historical/` 只作存档。
- 当前产物为 unsigned 调试包（debug 签名配置在根 build-profile.json5），不要当作可发布包；真机安装需正式签名。
- 日志过滤关键字 `SELF`；原生包名 `com.self.mirror`。
