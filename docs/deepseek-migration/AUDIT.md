# SELF DeepSeek 手机自足化 — 只读审计（第一阶段）

日期：2026-10-05 · 分支：`ai`（自 `deepseek` 分支创建）· 修改前 HEAD：`3cc33a0`

## 1. 当前 DeepSeek 调用入口

| 入口 | 文件 | 调用 |
| --- | --- | --- |
| 镜像页 Beauty Planner | `entry/src/main/ets/pages/SelfMirrorPage.ets:1001` `requestCloud()` | `PlannerClient.propose()` |
| 个人星辰编辑器 Planner | `entry/src/main/ets/pages/PersonalPortraitEditor.ets:516` `captured()` | `PlannerClient.propose()` |
| 星辰对话 | `entry/src/main/ets/pages/PersonalPortraitEditor.ets:239` `askStory()` | `StoryConversationClient.ask()` |

两条链路均指向 `http://127.0.0.1:8787`（Windows backend，地址/口令由页面 `@State backendAddress/backendToken` 注入，未持久化）。

## 2. Windows DeepSeek orchestration 文件（backend/）

- `deepseek_client.py` — Planner 请求组装（PLANNER_SYSTEM、listening 替换、语言指令）、tool_calls 解析、48s 双attempt 修复循环、重复检测、错误类别。
- `story_conversation.py` — 星辰对话：classify → 罐头回复 → 直连 DeepSeek（35s/40s，2 attempts，repeats 修复、ungrounded 检测、evidenceRefs）。
- `contracts.py` — Plan/Operation/Snapshot schema、`TOOL`、`PRESETS`、`validate_plan`（校验+改写）、`listening_only`。
- `care_catalog.py` — care_intent/products_declined/care_feedback/care_options/allowed_care_ids/care_usage/care_reason（_ROUTINES zh/en）。
- `product_catalog.py` — lookup/allowed_refs/requests_product_effect（olay-cn-catalog.json 8 条 + keywords 评分）。
- `product_knowledge.py` — 74 条身份索引 identity_index、exact_identities、contextual_products、product_detail（dossier 连接）。
- `response_quality.py` — repeats()（SequenceMatcher≥.84、子串、句子覆盖）。
- `app.py` — `/v1/edit-plans`、`/v1/conversations` 端点（限流/幂等/取消转发）。3D 重建在 `recon_transfer.py` router，与 DeepSeek 无关。

## 3. HarmonyOS 对应 Client

- `entry/src/main/ets/services/PlannerClient.ets` — snapshot 构建 + HTTP + `validate()`（移动端最终校验）。
- `entry/src/main/ets/services/StoryConversationClient.ets` — HTTP + 响应一致性校验。

## 4. Planner validator 位置

- Python：`backend/contracts.py validate_plan`（服务端，返回前执行，含改写）。
- ArkTS：`PlannerClient.validate()`（唯一保留的正式 validator，需补齐 Python 侧关键检查）。

## 5. Story conversation 调用路径

`PersonalPortraitEditor.askStory → StoryConversationClient.ask → POST /v1/conversations → story_conversation.converse → DeepSeek`

## 6. OLAY 数据位置

- 源数据：`shared/products/olay-cn-catalog.json`（8 条渠道目录，10KB）、`shared/products/audit-v2/products_cn.json`（74 条研究身份，162KB）、`shared/products/audit-v2/product_dossiers_cn.json`（档案，754KB）。
- 手机现有：`OlayDiscoveryRepository.ets`（74 条 id/name/category/family/source/section，脚本生成）+ `ProductRepository.ets`（8 条目录卡）。缺少 research_status 与 dossier 明细 → 需将三份 JSON 放入 rawfile 由手机侧加载。

## 7. 当前 Key/Preferences 状态

手机端无任何 DeepSeek Key。后端 Key 在 `backend/.env`（DEEPSEEK_API_KEY/DEEPSEEK_MODEL/DEEPSEEK_BASE_URL，默认 deepseek-flash / https://api.deepseek.com）。本地持久化惯例：filesDir JSON 原子写（`CloudConsentStore`、`UiPreference`）。

## 8. 当前 UIAbility lifecycle

`EntryAbility.onForeground/onBackground` 已写 `AppStorage selfForeground` 并驱动 `ReconstructionLiveActivity`。DeepSeek 运行时状态可挂接于此（统一状态，不逐页判断）。

## 9. 当前 HTTP Client

`@kit.NetworkKit http`（`http.createHttp()`、`request()`、`destroy()`；流式 `on('dataReceive'/'dataEnd')` 可用）。SDK：DevECo `sdk/default`（targetSdk 26），HUKS（`@kit.UniversalKeystoreKit`：generateKeyItem/init/update/finish、AES-256-GCM 常量齐全）。

## 10. 预计修改文件

新增（entry/src/main/ets/services/）：`DeepSeekConfig`、`DeepSeekCredentialStore`（HUKS）、`DeepSeekTypes`、`DeepSeekStreamParser`、`DeepSeekRuntimeState`、`DeepSeekTransport`、`OlayResearchData`（rawfile 加载）、`ProductKnowledge`、`ProductCatalog`、`CareCatalog`、`ResponseQuality`、`PlannerPlanNormalizer`。

修改：`PlannerClient`（直连编排+强化 validate）、`StoryConversationClient`（本地 converse）、`SelfMirrorPage`（设置页 Key 管理、移除后端地址项）、`PersonalPortraitEditor`（移除 endpoint 注入）、`CameraCaptureView`（移除无用 props）、`EntryAbility`（前台状态接入）、`CloudConsentStore`（说明文案改为直连）、`List.test.ets` + 新增 `DeepSeek.test.ets`、`scripts/Test-Native.ps1`（用例计数）。

不动：`backend/` 全部 Python（保留为迁移参考与 3D 链路）、`recon_transfer.py`、3D/GPU worker、SHA-256/HDC 协议。
