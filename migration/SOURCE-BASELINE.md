# D 工程来源基线（source-copy manifest 摘要）

- 复制日期：2026-10-04（本地时间）
- 源工程 S：`D:\STUDY\College\mine\olay`（只读，本任务未写入）
- 新工程 D：`D:\STUDY\College\mine\olay_harmony`（物理独立副本）
- 参考探针 R：`D:\STUDY\College\mine\SpatialReconPuraProbe`（只读，未复制其代码进本清单）

## 源 Git 状态（读取时使用 GIT_OPTIONAL_LOCKS=0，不刷新索引）

- HEAD：`7038e97b926c3c47b23cd9c50f246bfe32c63d93`（branch: master）
- 工作区相对 HEAD 的差异（复制的就是这份工作区现状，不是旧 commit）：
  - ` M README.md`
  - ` M build-profile.json5`
  - ` M entry/src/main/ets/pages/SelfMirrorPage.ets`
  - ` M entry/src/main/ets/services/UiText.ets`
  - `?? .zcodeignore`（未跟踪文件，一并复制）

## 复制方式与排除项

- 工具：robocopy `/E /COPY:DAT /DCOPY:DAT /R:2 /W:2 /MT:16 /XJ /NP`
- 结果（migration/robocopy.log）：目录 2292 复制 / 文件 21456 复制 / 14.290 GB / 失败 0 / 不匹配 0；robocopy RC=3（复制+存在额外文件=migration 目录本身）
- 明确排除（均为 Git 内部状态或确认可再生的构建缓存/IDE 缓存）：
  - `.git/`（S 的 Git 内部状态，不共享、不复制；D 另建独立仓库）
  - `.hvigor/`（hvigor 缓存，可再生）
  - `entry/build/`（构建输出，可再生）
  - 任意层级 `.cxx/`、`.preview/`（CMake/ArkUI 预览缓存，可再生）
- 未排除任何代码、资源、音频、origin 场景、UI、fixture、许可、backend 源码或 `.sources` 研究资产（14GB 全量复制）。

## Reparse point 处理（migration/reparse-points.txt，S 侧共 9 个）

robocopy /XJ 跳过全部 reparse point，随后在 D 内按"只指向 D 内部"原则重建：

| S 原始 | 类型 | D 处理 |
|---|---|---|
| entry\oh_modules\libself_native.so | Junction → entry\src\main\cpp\types\libself_native | 重建 Junction，目标改为 D 内部同路径（OK） |
| oh_modules\@ohos\hypium | Junction → oh_modules\.ohpm\@ohos+hypium@1.0.25\... | 重建 Junction，目标 D 内部（OK） |
| oh_modules\.ohpm\oh_modules\@ohos\hypium | Junction（同上目标） | 重建 Junction，目标 D 内部（OK） |
| backend\.sources\integrated-components-v2-20260928-e\rectified_observations | SymbolicLink(相对) → ..\integrated-components-v2-20260928-b\rectified_observations（S 中即悬空，目标目录已不存在） | 在 D 以相同相对目标重建悬空符号链接（保持原语义） |
| backend\.sources\integrated-components-v2-20260928-e\component_masks | 同上（悬空，tag 0xA000001D，git 视角为 symlink） | 同上重建悬空符号链接 |
| backend\.sources\tools\da3-3d835ec\venv\lib64 | SymbolicLink → lib | D 内物化为 lib 的目录副本（venv 永不在 D 运行） |
| venv\bin\python / python3 / python3.10 | Linux 风格悬空链接（无真实二进制） | 不重建；S 中同样无真实目标，记录于此 |

无任何硬链接、无指回 S/R 的 junction/symlink、不共享 .git。

## 哈希清单

- S 侧：migration/manifest-source.sha256
- D 侧：migration/manifest-copy.sha256
- 比对结果：见 migration/manifest-diff.txt（复制完成后生成）
- 双侧清单均排除上述 9 个 reparse 路径与 .git/.hvigor/entry\build/.cxx/.preview（及 D 的 migration/），其余文件应逐一哈希一致。

## S 未被写入的核验

- 复制前/后 S `git status`（GIT_OPTIONAL_LOCKS=0）一致（同上 5 条）。
- 关键文件 mtime 复核与哈希抽检：见 migration/source-unchanged-check.txt。
