# 迁移契约 — Python 行为 → ArkTS 映射（第二阶段，改码前冻结）

原则：迁移的是**行为契约**，不是逐行翻译。单一 validator = `PlannerClient.validate()`（补齐 Python 关键检查）；Python `validate_plan` 的“改写”部分迁移为 ArkTS 规范化（`PlannerPlanNormalizer`），在 validate 之前执行。

## A. Beauty Planner（deepseek_client.py → PlannerClient.ets）

| Python 行为 | ArkTS 落点 |
| --- | --- |
| context = snapshot(去 uploadAuthorized) + presets + productInformation(lookup≤3) + careOptions + productIdentityIndex(74) + requestIntent + calibratedProductEffects=[] + imageMeaning | `PlannerClient.buildContext()`，字段与默认值显式构造（空数组也序列化） |
| 图片：1–2 张、PNG/JPEG、≤5MB、8–2048px、base64 data URI | `checkedImage()`（魔数+大小；尺寸由本地渲染管线保证，记录 imageWidth/Height） |
| body：model=deepseek-flash、thinking disabled、stream=false、max_tokens=2000、tools=[TOOL]、tool_choice 强制 propose_edit_plan | `DeepSeekConfig.MODEL` + `DeepSeekTypes.TOOL_SCHEMA` |
| PLANNER_SYSTEM 长指令；listening_only → 替换为陪伴 prompt；语言指令（zh/en/ja/ko + 非 zh 时 5 处词替换） | `PlannerPrompts`（常量等价迁移，不改写措辞） |
| parse_response：choices=1、finish_reason=tool_calls、单 tool_call、arguments 字符串≤16384 → JSON.parse → 结构检查 → validate | `parseToolPlan()` + 现有 `validate()` |
| 修复循环：2 attempts 总预算 48s；协议失败 → 追加协议修复指令重试一次；再失败 → invalid_plan | `proposeWith(responder)` 同构循环 |
| 质量检查：repeats(shortMessage/question vs dialogue replies) → 追加质量修复指令重试一次；selectionObservations 与已选区域不一致（care 场景）→ 同上 | 同上；`ResponseQuality.repeats` |
| 响应封套：schemaVersion/requestId/snapshotId/assetId/assetVersion/textureVersion/sceneRevision/regionVersion/plan/modelEvidence | `CloudResponse` 保持不变（UI 无需改） |
| 错误类别：missing_key/timeout/network_or_response/upstream_<code>/invalid_plan/repeated_response/missing_selection_analysis/https_required/image_* | `DeepSeekError`（category + 用户可读文案） |
| 网络重试：Python 无 transport 自动重试（仅修复重试） | 一致：无自动重试；401/402/400/422 不重试并给出对应文案 |

## B. validate_plan（contracts.py）拆分

改写（→ PlannerPlanNormalizer，validate 前）：
1. support + careAdviceRequested + careIntent + !listeningOnly + 无操作 → decision='explain'
2. display：rose/terracotta → 柔玫瑰/暖陶棕（zh）/Muted pink/Warm clay（非 zh）
3. 由 selectionObservations(clear) 汇出 area/concern
4. careGuide offer 判定（declined/previous_products/alternative/newly_named）→ 不 offer 则置 null
5. offer 且 explain/clarify 且缺 careGuide → 从 careOptions(area,concern) 补第一位
6. careGuide.whyHere/howToUse 用 care_reason/care_usage 重写；“做不到”类 shortMessage 改写
7. listeningOnly + 记忆声称 → 固定话术替换
8. clarify：从 shortMessage 剥离问句
9. choices 逐项 display

校验（→ PlannerClient.validate() 补齐，单一 validator）：
- listeningOnly + edit 拒绝（conversation_only）
- 回复含内部标识拒绝（已有，保留）
- 非 clarify 带 ？ 拒绝（question_outside_clarification）
- 护理场景未验证用量词拒绝（米粒/几滴/每日早晚…）
- 护理被数字上色话术替代拒绝（care_replaced_by_tint）
- 已拒产品再推销拒绝（declined_product_pitch）
- observations：去重、⊆ 本次圈选、uncertain→unknown（已有）
- careGuide 必须匹配 allowed_care_ids(text, area, concern) 且 decision≠support、careAdviceRequested
- careGuide 文案含 保证/必然/立刻/永久/复刻 拒绝（uncalibrated_care_claim）
- choices：仅 clarify、2–3 条、≤60 字、不重复、须有 question
- resolvedChoice 必须来自上轮 choices；数字回复必须对应（stale_choice/ambiguous_numeric_reply）
- edit + requests_product_effect（移植 product_catalog 版本）或 explanationRefs 非空 → 拒绝
- edit + 痘/疤 → 拒绝（unsupported_skin_edit）
- explanationRefs ⊆ allowed_refs ∪ {careGuide.productId}（新增，保留原有仓库成员检查）
- choice_preset_mismatch：resolvedChoice 点名 preset 时 op.presetId 必须一致
- 其余操作/图层/区域检查（已有，保持）

## C. Story Conversation（story_conversation.py → StoryConversationClient.ets）

| Python 行为 | ArkTS 落点 |
| --- | --- |
| classify：closing/real_effect_boundary/edit_entry 正则 + 罐头回复（4 语） | `classify()` + `CANNED` 常量 |
| 非 product 罐头且不 repeats → 直接返回（不请求模型） | 同 |
| product 类 → 走模型；missing_key → 错误 | 同 |
| system：长陪伴指令 + 语言指令 + context JSON（identityIndex/productInformation/careOptions/dismissedProducts） | `STORY_SYSTEM` + 组装 |
| careOptions 门控：prior_products 且当前无产品词 → 空；declined → 空 | `CareCatalog.careOptions` 参数化 |
| messages：system + ≤4 轮 user/assistant + 当前 user；max_tokens=600、thinking disabled、非流式 | `DeepSeekTypes` 组装 |
| 回复须非空字符串 ≤400；repeats → 追加修复指令重试一次 → repeated_response | `askWith(responder)` |
| ungrounded（我看到/已为你保存/真实效果保证）→ 拒绝 | 正则等价 |
| evidenceRefs ≤2：supplied 产品名出现在回复中 | 同 |
| kind：product/conversation；model 透传 | `StoryResponse` 不变 |

## D. 数据与上下文最小化

- 三份 JSON → `rawfile/products/research/`（构建期快照），由 `OlayResearchData` 懒加载缓存；dossiers 仅在命中单品时加载。
- 每次请求发送：74 条身份索引（id/name/category/family/status/source/recommendable，≈7KB，模型连接用户点名产品所必需）+ 命中单品 dossier（≤3）+ careOptions 候选（≤数十条轻量摘要）。**不发** 754KB 全量 dossier。

## E. 传输与生命周期

- `DeepSeekTransport`：非流式 `chat()` + 流式 `streamChat()`（SSE）；活动请求表、`cancel(id)`、`cancelAll()`；错误映射 401/402/400/422/429/5xx/网络/超时/后台。
- `DeepSeekStreamParser`：跨 chunk 缓冲、`\n\n` 事件边界、多事件/空行/keep-alive/`[DONE]`、UTF-8 流式解码（TextDecoder stream 模式）；流式 tool_calls arguments 增量累积。
- `DeepSeekRuntimeState`：`setForeground(true/false)`；false → `allowRequests=false` + `cancelAll()`；true → 允许但**不自动请求**。EntryAbility onForeground/onBackground 接入。
- Planner 非流式（现状一致）；Story 非流式（现状一致）。

## F. Key 安全

- HUKS AES-256-GCM（设备内生成密钥，alias 专用），密文+nonce 存 filesDir JSON（原子写）；Preferences/普通存储**无明文**；loadForRequest 解密后短暂使用；删除 = 密文文件 + HUKS alias 一并删除。
- 保存时可选“验证”：GET /models（无用户数据、不重试）。
- 日志只记 category 与 HTTP 状态码，绝不记 Key/Authorization/完整 prompt。

## G. 明确不做

- 双 AI 路线 / fallback PC；第二套 validator；Thinking 开启；UI 重构；产品库改动；3D backend 改动；启动 ping；后台重试。
