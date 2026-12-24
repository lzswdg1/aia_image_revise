# 图片 Agent PoC｜全面检查与设计思路报告

> 审查日期：2026-12-24。范围：`gemini-image-agent/` 全量源码、测试、脚本、文档、验证产物与本地配置。
> 本次审查**未调用** `verify:step1` 或任何真实 Banana 3 / DeepSeek 接口；只做了静态阅读、离线 typecheck、离线 `npm test`、`verify:ui` 的既有离线结果复盘以及脱敏扫描。下面的真实验证数字来自此前已获授权的 `verify-out/` 记录，不是本次重新打接口。

## 1. 一页摘要

这是一个"Gemini 式图片 Agent"的单用户本地 PoC：

- 用户可以上传图片，也可以不传图直接对话生图；
- 助手通过 **OpenAI Chat Completions tool calling** 编排 7 个工具（生图 / 识图 / 改图 / 选区编辑 / 擦除 / 读画布 / 切版本）；
- 图像执行走 `@google/genai`，同时支持 Google 直连的 **Interactions API** 和 AIHubMix 网关的 **generateContent 透传**；
- 任何模型产出先是 **draft（待采纳预览）**，用户采纳后才变成 **version（版本）**；
- 每次请求都带 `(documentId, rev, versionId, selectionId, requestId)` 快照，过期结果只保留在 trace，不改预览、不建版本；
- 自研一个 **轻量工具循环** 而没有做成 DeepSeek Harness 插件；所有状态、SSE、版本和验收证据都在同一个 Fastify + React 工程中。

**整体判断**：设计闭环清晰，安全边界（预览≠版本、快照核对、写工具串行）明确，离线测试覆盖了最关键的状态机与竞态；主要工程短板是"单进程内存状态 + 无鉴权 + 无持久化"，适合作为 PoC/评审样本，不应直接当多用户生产服务。

## 2. 设计思路

### 2.1 三条分离的职责线

```
浏览器 React/Canvas
   │ REST（文档/选区/草稿/版本/导出） + SSE（真实工具事件）
   ▼
Fastify 应用（同一 Node 进程）
   ├── Agent 工具循环（src/agent.ts）       —— 编排、工具分派、快照、draft
   ├── Orchestrator（src/llm.ts）            —— 调 DeepSeek；inspect_image 子请求
   ├── ImageBackend（src/image-backend.ts）  —— Gemini / Fixture 图像执行
   ├── Store（src/store.ts）                 —— 文档/版本/选区/草稿/turn + 磁盘资产
   └── image-utils（src/image-utils.ts）     —— 标准化、mask 阈值/bbox、Hard Mask 校验
```

- **Orchestrator 只做文本/视觉决策**：把 OpenAI 兼容大模型当作"选工具 + 说话"的 planner，不接触文件与 Canvas。
- **ImageBackend 只做图像变换**：统一输入 `{sourcePng, sourceWidth, sourceHeight, prompt, selection?}`，统一输出不透明 PNG ≤2K；传输细节（Interactions / generateContent）封装在 Adapter 里。
- **Store/Agent 掌握状态机**：谁能改版本、谁能写预览、哪一个响应该作废，集中在一个进程内的代码里，容易做确定性测试。

### 2.2 "预览 ≠ 版本"是核心产品约束

模型返回图不是直接改画布，而是先进入 `decide → draft → user accept → version`：

- `generate_image` / `edit_image` / `edit_region` / `remove_object` 成功只会产生 `draft_id`（`status: pending_adoption`）；
- `draft` 带完整快照；前端通过 `doc.previewDraft`（由快照过滤而**推导**出来）展示；
- 用户点「采纳为新版本」才 `addVersion`：写版本文件、挂 `parentId`/`activeChildId`、清选区、递增 rev；点「丢弃」只标记草稿；
- 没有 `previewDraft` 时（包括快照过期、已采纳、已丢弃）Action Bar 自动不出现，不需要前端清理"幽灵预览"。

这样用户看到的一切、版本树、导出内容都只有已采纳版本，模型不会偷偷替用户做决定。

### 2.3 修订号 + 快照是唯一的并发正确性来源

- 每个文档维护单调递增外部修订号 `doc.rev`。
- 用户侧操作才递增 rev：发起新轮次、用户切版本 / 切文档、开始或提交选区、清选区、采纳 / 丢弃草稿、撤销 / 重做。
- Agent 自己的 `switch_version` 被视为"本轮绑定变更"：改 `doc.currentVersionId` 与 `turn.boundVersionId/boundSelectionId/rev`，**不递增** rev；同一轮后面的 `edit_image` 快照仍匹配。
- 每个图像写请求在**派发时**记录 Snapshot：`{documentId, rev, versionId, selectionId, requestId, toolCallId}`。响应返回时逐字段比对；采纳时再比对一次；任何一处不一致就是 stale，只留 tool trace（及可选 stale 图 URL），不进入 preview / draft / version。
- 一次用户动作（如新轮次）还会让旧 turn 的 `doc.rev !== turn.rev`，循环在下一步前直接停止，不会再发 LLM 请求或追加工具。
- 这是一个**document 级单调版本号**（不是 per-version vector clock）：实现简单、保守、可穷举测试；代价是改动任一选区就可能作废所有 in-flight，但 PoC 场景足够正确。

### 2.4 SSE 是"通知"，REST 是"事实"

SSE 只发事件（turn/tool/draft/version），事件 data 带 `turn_id`/`tool_call_id`、耗时、公开参数与结果摘要；前端收到事件后**重新 GET 文档快照**，不把 SSE 当状态来源。这样：

- 断线重连无状态丢失（EventSource 重连后任意事件触发一次 refetch 即可）；
- 不需要实现事件回放/游标；SSE 可以重发，状态不会重复应用；
- 前端有 `refreshSeq` 序号 + `adopt` 的同文档 rev 单调守卫，旧的异步 GET 不能回滚新状态。这是重构 UI 时额外解决的一个真实竞态问题。

## 3. 业务实现逻辑

### 3.1 上传与图像标准化

`src/image-utils.ts`：

1. `normalizeUpload()`：最大 32 MiB；`sharp.rotate()` 自动 EXIF 方向；`resize(width≤2048,height≤2048, fit: inside, withoutEnlargement)` 等比缩到 2K 内；`flatten(white)` 去透明；输出固定不透明 PNG。上传后唯一的"上传原版"就是从它来的。
2. `normalizeOutput()`：模型输出（或某些网关的 JPEG）也走同一规范化（≤2K、白底、不透明 PNG），再由 `commitOutput` 落盘；保证任何已采纳版本以后都能作为 Hard Mask 的 base。
3. `normalizeMask()`：校验 PNG 签名/解码、与版本图**像素级同尺寸**；灰度化后以 `>127` 二值化（白色=编辑），输出规范 1 通道 PNG；计算 `whitePixels` 与归一化 `bbox`（`x1/y1` 排他）；全黑时抛 `MASK_EMPTY`。
4. `normalizeAnnotated()`：同尺寸校验；透明通道铺白。
5. `validateHardMaskInput()`：base 必须 PNG、无 alpha、每边 ≥512、≤2048、长宽比 ≤8:1；mask 同尺寸且至少 1 个白色像素。任何不符合都在发出收费请求前以工具错误返回。
6. `previewDataUrl()`：为 `inspect_image` 生成 768px 的 JPEG data URL 预览（不是把 2K 原图塞进 vision 请求）。

### 3.2 工具与编排（`src/agent.ts` + `src/llm.ts`）

- 7 个函数声明在 `src/tool-defs.ts`：`generate_image`、`inspect_image`、`edit_image`、`edit_region`、`remove_object`、`get_canvas_context`、`switch_version`。每个带 JSON Schema；`write` 标志界定 4 个图像写工具。
- `Agent.startTurn(doc, userText)`：先 `doc.rev++`（用户发起新轮次），建立 `Turn`（绑定当前 version/selection/rev/requestId），把 `SYSTEM_PROMPT` + 最近历史 + 当前用户消息（追加 `[画布上下文] document_id…; version_id…; selection_id…; rev…`）放进 `turn.messages`，再异步 `runTurn`。
- **多轮历史**：`buildConversationHistory()` 从当前文档的已结束 turn 取最近 8 个：每个旧 turn 变 `user` 文本 + `assistant` 文本（回复文本 + `[工具执行摘要]`）。摘要只含工具名、状态、`draft_id`、`match_count` 等少量信息；`sanitizeHistoryText()` 把 data URL / 长 base64 替换为占位符并截断到 2000 字。不重放旧 `role:"tool"` 消息、不重放原始工具 JSON，避免上下文膨胀和 base64 污染。`src/tool-defs.ts` 也提示模型结合历史理解「刚才那个」等指代。
- **循环**：最多 6 步。每步 `llm.chat(turn.messages)`；保留 assistant 消息（含 content 与 `tool_calls`），没有 tool_calls → 结束并落 `assistantText`；有 → 按 `tool_call_id` 顺序执行并**逐条**追加 `role:"tool"` 结果，然后再请求模型。
- **DeepSeek 兼容细节**：`OpenAiOrchestrator` 用 OpenAI JS SDK（`baseURL` 可换）调用 Chat Completions；只有 `LLM_PROVIDER=deepseek` 才发 `thinking:{type:"disabled"}`；`openai-compatible` 不发。
- **并行写工具防御**：deepseek-flash 可能忽略 `parallel_tool_calls` 而一条 assistant 消息回多个 tool_calls。代码按序 `for … await` 串行执行；本批已执行过一个写工具后，其余写工具不再执行，返回 `WRITE_TOOL_NOT_SERIALIZED` 的 tool error 并记 trace，让模型在下一条消息里分步执行。读工具不受限制。
- **参数容错**：未知工具/JSON 解析失败/缺字段等转为该 tool_call 的错误结果与 trace，不崩溃整个 turn。
- `inspect_image`：共用同一个 OpenAI 兼容客户端，Chat Completions 的 `content` 只包含问题文本 + 该版本缩小 JPEG 的 `image_url` data URL，`response_format:{type:"json_object"}`，提示词含 JSON 示例。`coerceInspectResult()` 服务端校验 `{match_count:number|null, candidates:[{label,location}], uncertain:boolean}`；空响应、解析失败、字段不合法、计数/候选数量不一致 → 结构化 `match_count:null, uncertain:true`，让模型追问或请用户画选区。
- **歧义规则**：目标依赖图内对象且既无选区也无唯一文字指向 → 必须先 `inspect_image`，多候选/不确定 → 停在自然语言澄清；选区确认后才 `edit_region`。
- `image_backend`（图）与 `llm`（文/识图）共用同一套 `AppConfig`，但 Key、模型、开关互相独立。

### 3.3 图像后端：双传输 + 统一 Adapter

`ImageBackend` 接口：`generate(prompt)` / `edit({sourcePng,sourceWidth,sourceHeight,prompt,selection?})` / `selectionMode` / `configured`。

**GeminiImageBackend** 依据 `GEMINI_TRANSPORT` 二选一（`src/image-backend.ts`）：

| | `interactions`（Google 直连默认） | `generate_content`（AIHubMix 透传；设了 `GEMINI_BASE_URL` 且未显式指定 transport 时默认） |
| --- | --- | --- |
| API | `ai.interactions.create()` | `ai.models.generateContent()` |
| 硬 mask 参考类型 | `ImageContent.annotations[].{type:"image_metadata",reference_type:"base_image"\|"mask"}` | `Part.imageMetadata.referenceType = ImageReferenceType.BASE_IMAGE \| MASK` |
| 入参大小 | 生图/普通改图 `response_format` 请求 `image_size:"1K"`；Hard Mask 不指定 size | 生图/普通改图/Hard Mask 都 `responseModalities:["TEXT","IMAGE"]` + `imageConfig:{imageSize:"1K"}` |
| 输入组装 | 文本 / 图片+文本 / 标注 base_image 图+mask 图+文本 | 同左，只是标注挂在 `imageMetadata` |
| 输出 | 读 `output_image` 或 `steps[].content[]` 的图片 data | 读 `candidates[0].content.parts[].inlineData.data`，并**读取 `inlineData.mimeType`**（AIHubMix 实测是 `image/jpeg`） |
| 统一出口 | `normalizeOutput` → 不透明 PNG ≤2K | 同上；若 Hard Mask 返回尺寸不等于 base 则 `OUTPUT_SIZE_MISMATCH` |

- `httpOptions = { apiVersion:"v1beta", ...(baseUrl ? {baseUrl} : {}) }`，Key 仅服务端。`@google/genai@3.12.0` 的两种 SDK 形状由 `scripts/sdk-contract.ts` 编译期断言钉住（`ImageContent.annotations` vs `Part.imageMetadata.referenceType`），避免把旧形状硬拼到另一条 API。
- Hard Mask 发送前统一验证：源图 512×512 起、≤2K、不透明、≤8:1；mask PNG 同尺寸、至少一个白像素。AIHubMix 返回 JPEG 后先解码/铺白/转 PNG 再进入画布与版本资产，确保后续二次编辑和导出一致。
- **FixtureImageBackend**：同一接口的确定性离线实现（sharp/SVG 渐变生图、选区外像素不变的局部着色），用于 UI/测试；每次结果在 trace 中带 `fixture:true`，UI 有 FIXTURE 徽章。无 Key 时仍可跑通整条业务链路，但从不让夹具冒充真实模型（`IMAGE_BACKEND` 未配置且无 Key 才会自动选 fixture；`LLM_PROVIDER` 默认还是 deepseek，不会偷偷换）。
- 错误统一为 `ImageBackendError(code, message)`，进入 tool error/trace；`INVALID_ARGUMENT` 类 400 可被识别。

### 3.4 版本树、草稿、采纳

- `DocumentState.versions: Record<id,Version>` + `versionOrder[]`；Version 有 `parentId`、`activeChildId`、`kind`(`upload|generated|edited|region_edit|erased`)、`label/prompt/width/height/createdAt`。
- 编辑/生成只创建 `Draft`（`baseVersionId`、`snapshot`、`kind`、`versionKind`、`label`、`accepted/discarded/stale`）。`publicDocument.previewDraft` 是**过滤推导**的：同一 rev / currentVersionId / currentSelectionId 下未采纳/未丢弃/未 stale 的最新生图草稿。
- `POST /drafts/:id/accept`：再次 `snapshotProblem`（rev / currentVersion / currentSelection 任一变化→ mark stale + 409）；通过后 `store.addVersion(doc, draft.baseVersionId, …)`，设 `draft.accepted=true`，`doc.rev++`，currentVersion 指到新版本，清 currentSelectionId；父版本的 `activeChildId` 指向新 child（旧 child 仍保留在树中 → 分支保留）。
- **空白文档的 root**：`currentVersionId` 可为 null；`POST /api/documents` 无 dataBase64 创建 `versions:[]` 的文档。首个 `generate_image` 的 draft `baseVersionId:null`，采纳时 `addVersion(doc,null,…)` 创建 `parentId:null` 的 `generated` 根版本。`canUndo/canRedo` 对空文档均为 false；导出/撤销/重做返回 409 或按钮禁用。
- 撤销回父版本，重做走 `activeChildId`；根版本无父可撤销。UI 左侧按 `versionOrder` + depth 缩进显示，分支选择器是原生 `<select>`。
- **原图对比固定根节点**：`findRootVersion()` 沿 parentId 找链根；`getCompareTarget()` 仅当"根 ≠ 当前版本"时返回根。`CanvasEditor` 与顶栏都用它，所以多轮编辑后看到的仍是初始上传图或首张生成图，不是直接父版本。
- UI 为 100vh 工作台：顶栏 44px（文档选择、上传、FIXTURE popover、撤销/重做/对比/导出、运行状态 popover），左栏 220px 版本缩略图 + 分支选择器，中间画布 + 视图 tabs（当前版本/待采纳预览/原图对比）+ draft Action Bar + 28px 状态栏，右栏 360px 对话/工具时间线 + 固定输入区。无文档时 `App` 自动建一个 blank 文档，「新对话」的 ChatPanel 直接可用；首个 draft 由 `BlankCanvas` 呈现并采纳（这是让直接生图可闭环的轻量新组件，未动原有布局结构）。助手气泡的 `**粗体**`/换行用 `parseRichText()` 输出 React 文本节点（不用 dangerouslySetInnerHTML）；`annotated_png` 直接合成 UI 用的同一个 overlay canvas，保证所见即所得。

### 3.5 选区与防竞态

- **选区三件套**全部由前端同一份栅格导出：
  1. `mask_png`：`maskImageDataToPngCanvas()` 把 alpha>127 的像素二值化为 0/255 PNG；
  2. `annotated_png`：版本原图 + 同一 overlay canvas（`rgba(220,38,38,.35)` 填充 + 1px 红边）合成；
  3. `bbox`：`computeBBox()` 从同一 ImageData 计算归一化外接框（x1/y1 排他）。
- Canvas 细节（`web/src/legacy/brush.ts` 适配旧项目）：图片/overlay 两个 canvas 共享同一 display box，`pointerToImagePoint()` 用 `getBoundingClientRect()` 转换到原生像素；画笔圆头线段、矩形用 ImageData 快照可反复重绘；抗锯齿边缘 export 时统一阈值化。
- **选区 UI 会先 bump rev**：pointerdown 第一次会调 `POST /canvas/selection-touch` → rev++、currentSelection 清空，使任何 in-flight 编辑快照立刻过期；提交时用 touch promise 返回的**最新 document** 的 `rev` 与 `currentVersionId` 填 `baseVersionId/revision`。
- **服务端选区校验**（`POST /api/documents/:id/selections`）：
  - 必填 `baseVersionId`（兼容旧 `versionId` 别名）与 `revision`；must equal `doc.currentVersionId` / `doc.rev`，否则在写 mask/annotated 前直接 `409 BASE_VERSION_MISMATCH` / `409 REVISION_MISMATCH`；无 `revision` → 400 `REVISION_REQUIRED`。
  - 通过后才 `normalizeMask/normalizeAnnotated`，重算 bbox/whitePixels，存 `Selection`（versionId/bbox/width/height/whitePixels），`doc.rev++`，`currentSelectionId=id`。
- **工具里选区归属**：`edit_region` / 带选区 `remove_object` 要求 `selection_id === turn.boundSelectionId` 且 `version_id === turn.boundVersionId`；否则 `SELECTION_NOT_BOUND`/`VERSION_NOT_BOUND`/`SELECTION_VERSION_MISMATCH`。`edit_image` 的显式 version 也只能等于本轮绑定版本（要换先 `switch_version`）。
- **stale 的保留方式**：延迟响应返回时如果快照不再匹配，就把图写到 `data/stale/<traceId>.png`，trace `status:'stale'`、`staleImageUrl` 暴露且只可从 trace URL 访问；不创建 draft/preview/version。用户"切走再切回来" rev 已增加，旧请求也不会复活。采纳时还会再查一次快照。
- **测试**：`tests/race.test.ts` 用 `FIXTURE_IMAGE_DELAY_MS=450` 让图像返回变慢，分别测试：(a) 切版本走开再切回 → 旧响应 stale；(b) 开始新选区 → 旧 edit stale；(c) 采纳时快照复核 409；(d) 新轮次取代旧轮次，旧 turn 不再执行后续工具；(e) 切文档 rev++ 并使在途失效。`tests/selection-flow.test.ts` 还测试了旧 revision / 旧 baseVersionId 的 409 且未写入选区。

### 3.6 SSE 事件与前端消费

- 服务端 `EventHub`（`src/events.ts`）：按文档维护 `ServerResponse` 集合；`GET /api/documents/:id/events` hijack 为 `text/event-stream`，15s ping。事件：`hello`、`turn.started`、`assistant.message`、`tool.started`、`tool.finished`、`draft.created`、`draft.stale`、`version.created`、`document.changed`、`turn.finished`。
- `tool.started`/`tool.finished` data 同时带 `turn_id`、`tool_call_id`、`tool_name`、`step`、完整 trace（公开输入/输出）。`publicTurn` 去掉了内部 `messages`；不暴露系统 prompt/原始模型消息/无关内存。
- 前端 `useEffect` 建 EventSource，收到任何事件 60ms 防抖 `refreshDocument`；`refreshSeq` 只让最新 GET 生效，`adopt` 的同 doc rev 小于当前则丢弃。UI 自动滚动到最后一次 trace；视口等布局在 1440×900 下通过 60 项 DOM/几何断言（无外层滚动、三栏不重叠、画布 860px 等）。

### 3.7 REST API（核心）

| 方法 & 路径 | 要点 |
| --- | --- |
| `GET /api/health` | 前端安全配置：provider/model/baseURL/transport/selectionMode；**不返回 any key** |
| `POST /api/documents` | 有 dataBase64 → `normalizeUpload` → version；无 dataBase64 → blank 文档（可对话生图） |
| `GET /api/documents/:id` | PublicDocument：版本树、当前选区、可采纳预览、turns/traces（不含 messages） |
| `POST /api/documents/:id/canvas/switch-version` | 用户切版本：rev++、currentSelection 清空、在途快照失效 |
| `POST /api/documents/:id/canvas/document-switch` | 用户切文档：旧文档 rev++ |
| `POST /api/documents/:id/canvas/selection-touch` | 开始改选区：rev++、清选区 |
| `POST /api/documents/:id/selections` | `{baseVersionId,revision,maskPng,annotatedPng,bbox}` → 409 跨版本/旧修订；成功 rev++ |
| `DELETE /api/documents/:id/selection` | 清选区 rev++ |
| `POST /api/documents/:id/turns` | 发消息：rev++ → Turn → 后台工具循环（返回 turnId，不等待完成） |
| `POST /api/documents/:id/drafts/:id/accept` / `discard` | 采纳（快照复核→建版本）/ 丢弃；均 rev++ |
| `POST /api/documents/:id/undo` / `redo` | 父版本 / activeChild 版本；空文档 409、根版本 undo 409 |
| `GET /api/documents/:id/export` | 当前已采纳 PNG 下载；空文档 409 |
| `GET /api/images/versions/:id`、`/drafts/:id`、`/selections/:id/{mask,annotated}`、`/traces/:id` | 图片资产（stale 仅 trace URL） |
| `GET /api/documents/:id/events` | SSE |

### 3.8 关键数据模型

- `DocumentState`: `id,name,createdAt,rev,currentVersionId:string|null,versionOrder,versions,selections,currentSelectionId,drafts,turns,activeTurnId`。
- `Turn`: `id,documentId,userText,status,boundVersionId:string|null,boundSelectionId,rev,requestId,messages,traces,assistantText,error,steps`。
- `Draft`: `id,documentId,baseVersionId:string|null,prompt,kind,width,height,snapshot,accepted,discarded,stale,versionKind,label`。
- `Snapshot`: `documentId,rev,versionId:string|null,selectionId,requestId,toolCallId`。
- `ToolTrace`: `id,turnId,toolCallId,step,name,args,status,startedAt,finishedAt,durationMs,versionId,selectionId,hasSelection,result,error,staleImageUrl,draftId`。
- 公开 DTO 去掉 `messages`（内部系统提示/真实上下文）；`publicConfig` 去掉 `apiKey`。历史与用户数据只存在进程内存 + `data/` 图片资产（已 gitignore）。

## 4. 代码设计思想与工程取舍

| 决策 | 原因 | 代价 / 边界 |
| --- | --- | --- |
| 轻量自研 tool loop，不做 DSH 插件 | 把工具调用、快照、版本树、SSE 放一个应用里，便于演示和确定性测试（已调研 DSH 的 profile bundle / Cordis / Client slots 机制） | 不享受 Harness 的持久会话、权限与 UI 生态；每次交互自己实现 |
| 单进程内存 Store + 磁盘图片 | PoC 快、无 DB 迁移；状态可 stub/注入 | 重启丢文档/版本/turn；无并发多实例；无事务/备份 |
| 先 draft 再接纳 | 把"模型建议"与"用户确认"分离；不会悄悄改版本树 | 多一步点击；废弃/过期草稿仍占少量磁盘（`data/` 可清） |
| doc 级单调 rev 快照 | 实现简单，所有在途请求都能被任何用户动作作废 | 过于保守；高并发时可能无谓失效 |
| Agent 内部 switch_version 不 bump rev | 支持「切回上一版再改」同一轮连续调用 | 必须严格同步 turn 绑定；已有 `tests/switch-version` 防回归 |
| 写工具串行 + 单批最多 1 个写工具 | deepseek-flash 可能忽略并行工具参数；防并发写图像/状态 | 模型需要多一轮回合；额外写工具得到 tool error |
| 每次图像输出做不透明标准化 | Hard Mask 要求 base 不透明、≤2K、PNG；让任何版本可被再次 Hard Mask | 会丢透明通道；JPEG 网关重编码有轻微差异（实测选区外约 0.3% 像素 >12/255 漂移，非逐像素 lock） |
| 双 transport 封装在一个 Adapter | 官方直连用 `interactions`，AIHubMix 用 `generate_content`；不影响上层 | 两条 SDK 形状差异大；需要 SDK 类型契约与 Step1 真实验证门 |
| 模型 MIME 驱动转码 | 网关可回 `image/jpeg`，不能硬编码 PNG | 每次多一次 sharp 解码/编码；性能成本 |
| OpenAI Chat Completions 作为统一编排接口 | DeepSeek / openai-compatible 可以通过 baseURL 切换 | 需要自己做 tool schema 校验、JSON 解析、并行防御；无 Native tool runner |
| inspect_image 用同一个客户端 + JSON mode | 不为识图再加一套 SDK/key | JSON schema 是 prompt+服务端 coerce 双重保证；依赖模型遵守 |
| 前端只有 React state + 原生 Canvas | 不引 Redux / Konva 等重依赖；Canvas 2D 透明可控 | 复杂状态由多个 effect/ref 管理，需谨慎防 stale closure（已用 latestDoc、rev 守卫等） |
| SSE 只当 invalidation，REST 为真相 | 不需要事件重放/去重逻辑；断线重连安全 | 每次事件后多一次 GET；有 60ms 防抖 |
| 旧项目 brush/compare 局部迁入 | 保留旧交互代码的坐标/对比经验，减少重写 | 需要适配新的标准版本图与 React refs |
| 独立 fixture backend / orchestrator | 无 Key 时可完整演示/跑测试；测试网络无关、确定性强 | 明确标识 FIXTURE；不代表真实模型质量 |
| 不加鉴权、仅 127.0.0.1 | 本地单用户 PoC | 不能直接暴露公网；部署需反向代理/鉴权/TLS/限流 |
| 字体/样式 use system fonts + CSS 变量 | 轻量、无外部 CDN 依赖 | 不同系统视觉略有差异 |
| 未引 markdown 库，安全解析 `**加粗**` | 防 XSS，满足气泡展示 | 只支持极简语法；未闭合符号保留为字面 |

### 4.1 工程上的优点

1. **可测性**：`buildServer({llm, backend})` 支持注入；`FixtureOrchestrator` 脚本化工具序列；`FIXTURE_IMAGE_DELAY_MS` 控制延迟；无需真实 Key 即可测竞态/错误路径。
2. **失败有明确语义**：`STALE_SNAPSHOT` / `VERSION_NOT_BOUND` / `SELECTION_NOT_BOUND` / `MASK_EMPTY` / `BASE_VERSION_MISMATCH` / `REVISION_MISMATCH` / `VERSION_REQUIRED` 等 code 区分用户操作冲突与集成错误；错误不伪造成功。
3. **安全敏感数据在服务端**：Key 只在 `config.image.apiKey`/`config.llm.apiKey`，`publicConfig` 只输出必要元数据；Key 不在前端 bundle / SSE / trace 中。
4. **类型契约**：`scripts/sdk-contract.ts` 用 `@ts-expect-error` 固定两种 Gemini SDK 的 Hard Mask 形状差异；`tests/config.test.ts` 守 env 默认与不泄露 apiKey。
5. **测试结构**：27 条 `node:test`，覆盖图像标准化、mask 校验、工具循环、SSE、版本树、switch_version、竞态、历史、root、blank doc；另有 60 条 Playwright DOM/布局断言（fixture only）。

### 4.2 已知不足 / 部署前应补的

- **持久化缺失**：进程重启丢全部文档/turn/版本索引；`data/` 图片 orphan；若要部署需 Redis/SQLite/对象存储 + 迁移策略。
- **无认证/授权/CSRF/限流**：只适合 `127.0.0.1`；公网部署必须加门禁代理、登录、限流、CSP。
- **多用户隔离**：`Store.docs` 全局 Map；文档 ID 是随机 UUID 前缀，无用户归属；不可直接多租户。
- **输入校验可观测性**：图像路由按 path param 找 ID，多数依赖内部生成 ID；缺乏全局 rate limit 与上传 AV 扫描；最大 32MiB 上传在内存中处理。
- **长会话 token 预算**：历史固定 8 turn × 2000 字截断，不做 token 计数/摘要；实际 DeepSeek context 长度需上线前评估。
- **重试与超时**：依赖 SDK 默认；没有应用级 timeout/cancel API；长时间的图像请求只能等待或刷新页面（服务端继续）。
- **图像质量/像素锁**：AIHubMix 的 `generate_content` 路径返回 JPEG，重编码后 Hard Mask 只是语义局部，不是逐像素 lock；Google 直连 `interactions` 路径本次未在真实网络验证（仅 SDK 类型契约和 API 设计）。
- **模型输出安全**：没有内容审核；上传图与提示词的版权/隐私由部署方负责；上传文件不长期加密存储。
- **验证产物**：`verify-out/` 已加入 `.gitignore`，本地保留但不入 Git；`docs/` 只保留 2 张效果图（`docs/preview-generated.png`、`docs/compare-slider.png`），README 的图链已同步。
- **README 外链已修复**：`../POC_DEVELOPMENT.md` 的死链已移除（改为普通文字提及）；设计要点/取舍链接到 `docs/PROJECT_REVIEW.md`，效果图链接到 `docs/` 下的两张本地副本。
- **UI 依赖**：`playwright-core` 固定在一个 alpha 版本，仅用于 `verify:ui`；开发机需可用 Chromium。
- **依赖审计**：`npm audit --omit=dev` 在当前 npm 镜像返回 `NOT_IMPLEMENTED`（镜像未实现 audit endpoint），本次没有取得依赖漏洞报告；版本以 `package-lock.json` 固定，上线前应在支持 audit 的 registry 或平台 SCA 再跑一遍。
- **部分代码注释**：Agent 文件 700+ 行偏大，长期可拆 `tools/` 与 `snapshot` 子模块；PoC 阶段保持单文件便于审查。

## 5. 脱敏与 Git 上传检查

### 5.1 本次已执行的清理

- `.env` 曾包含真实的 DeepSeek 与 AIHubMix/Gemini Key，**只存在于本地**。本次审查已把 `.env` **删除**；项目根只保留 `.env.example`（占位符 + 注释），没有任何真实 Key。
- `.env.example` 的 `LLM_API_KEY` / `GEMINI_API_KEY` 都是 `replace-with-your-…` 占位符；`GEMINI_BASE_URL/TRANSPORT/IMAGE_BACKEND` 展示可选配置与默认规则。
- `.gitignore` 现在覆盖：`node_modules`、`data`、`web/dist`、`.env`、`.env.*`（但 `!.env.example` 例外）、`.DS_Store`、`verify-out/`；已在临时 git 仓库里用 `git check-ignore` 验证 `.env`、`.env.local`、`.env.production`、`data/x`、`web/dist/x`、`node_modules/x`、`verify-out/ui/x` 都被忽略，而 `.env.example` 不被忽略。
- README 中带本地用户名的绝对路径已改为相对路径 `cd gemini-image-agent`。
- 运行时 `data/` 目录（版本/草稿/mask 等测试资产，约 20+ MB）已删除；应用运行时会自动重建，且本来就在 `.gitignore` 中。
- 已停止本地 3000 端口的测试服务器（避免进程继续持有已删除的 Key）。

### 5.2 扫描结果（清理后）

- 对所有**非忽略文本文件**扫描 `sk-…` 长 token、私钥开头 `-----BEGIN`、`apiKey` 等：未发现真实 Key；仅有以下**字段名/文档说明**出现：
  - `.env.example` 的占位符；
  - `README.md` / 文档中的 `LLM_API_KEY`、`GEMINI_API_KEY` 变量名与占位示例；
  - `src/config.ts`、`src/image-backend.ts`、`src/llm.ts` 等代码中的属性名 `apiKey`；
  - `verify-out/*.json` 里 `llmConfigured: true` 等布尔字段，不含任何凭据值。
- 真实 Key 的特征串在项目（含 `verify-out/`、`scripts/`、`tests/`、`README.md`、`.env.example`）中均为 0 命中（`.env` 已删除）。
- 邮箱、手机号、Bearer/Authorization 头、私钥块：非忽略文件中未发现。
- 25 张 `verify-out` PNG 的 EXIF/IPTC/XMP/ICC 元数据均为空（sharp 检查），未见本机路径或作者信息。
- `verify-out/` 留下的是**合成测试数据**：fixture 生成图、两张杯子 SVG 上传图、DeepSeek 识图结果 JSON、Step1 的模型测试输出、截图与 `summary.json`；没有真实用户上传照片、姓名、邮箱、手机号或 Key。它现已加入 `.gitignore`、**不会进入 Git**；仓库只在 `docs/` 保留 2 张效果图，README 已改为引用这两张副本。
- 检查到 `scripts/ui-smoke.ts` 的 fixture 上传文件名 `upload-two-cups.png`、示例中文提示词均为测试文案，无个人数据。
- 说明：真实 Key 曾在对话/工具日志里出现——**建议在所有调试结束后到 DeepSeek、AIHubMix 控制台轮换这两把 Key**；仅从仓库删除不等于 Key 不再泄露。当前 `.env` 已删除，服务已停止。

### 5.3 推送到 Git 前建议的最终命令

```sh
cd gemini-image-agent
git init            # 若尚未 init
git add .
git status --short   # 确认没有 .env / data / node_modules / web/dist 被列入
git check-ignore -v .env .env.local data/x node_modules/x web/dist/index.html verify-out/ui/x
# 或只检查手工目录清单：
# git ls-files | grep -E '(^|/)\.env$|^(data|node_modules|web/dist)/'   # 应为空
```

部署时通过平台 Secret（而不是仓库文件）注入：

```
LLM_PROVIDER=deepseek
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=<secret>
LLM_MODEL=deepseek-flash
GEMINI_API_KEY=<secret>
GEMINI_BASE_URL=https://aihubmix.com/gemini   # 或留空走 Google 官方
GEMINI_TRANSPORT=generate_content             # 或 interactions
IMAGE_BACKEND=gemini
```

## 6. 测试与验证证据

### 6.1 本次审查执行（全部离线）

- `npm run typecheck`：通过（服务端 NodeNext tsconfig + Web bundler tsconfig）。
- `npm test`：**27 / 27 通过**（删除 `.env` 之后仍通过，证明测试不依赖真实 Key）。
- `npm run verify:ui`：此前在 fixture 模式下 **60 / 60 通过**（无 pageerror/console error）；本次代码/环境清理未改 UI 代码，未重跑以免产生额外运行产物。
- 本次**没有执行** `npm run verify:step1`、`npm run demo` 或任何真实图像接口调用。

### 6.2 测试文件分工

| 文件 | 重点 |
| --- | --- |
| `tests/normalize.test.ts` | EXIF 旋转、≤2K 缩放、透明铺白、mask 阈值/bbox/白像素、mask 错误、Hard Mask 输入约束 |
| `tests/selection-flow.test.ts` | 选区三件套、bbox、mask 校验、编辑选区后像素保持、歧义识别流程、**旧 revision / 旧 baseVersionId 409** |
| `tests/race.test.ts` | 延迟响应期间切版本 / 改选区 / 切文档 / 新轮次 / 采纳时快照复核 |
| `tests/switch-version.test.ts` | 同轮 `switch_version` 不 bump rev、清旧选区、分支保留、undo/redo |
| `tests/sse.test.ts` | 真实 `tool.started`/`tool.finished` 与 turn_id/tool_call_id、耗时、fixture 结果 |
| `tests/tool-loop.test.ts` | 一条 assistant 多写工具的串行+拒绝、读工具、参数错误、6 步上限 |
| `tests/history.test.ts` | 多轮上下文透传、工具摘要、base64 裁剪、不回放 raw tool JSON |
| `tests/blank-document.test.ts` | 无上传文档 → 对话生图 → 采纳 → root 生成版本 → 再编辑 |
| `tests/version-root.test.ts` | 多级/分支版本链 root 查找和对比目标 |
| `tests/config.test.ts` | `GEMINI_BASE_URL`/`GEMINI_TRANSPORT` 默认、显式覆盖、publicConfig 不含 apiKey |
| `tests/rich-text.test.ts` | 助手气泡安全内联加粗/换行、HTML-like 文本不执行 |

### 6.3 历史真实验证（非本次审查发起）

- `verify-out/step1/result.json`：AIHubMix `generate_content` 三条路径（文本生图 / 无 mask 改图 / Hard Mask）均 HTTP 200；尺寸 1152×864 / 1152×864 / 1024×768；来源 MIME 均为 `image/jpeg`，经标准化写为不透明 PNG；`step1-verify.log` 同步记录。
- `verify-out/deepseek-verify.json`：真实 `deepseek-flash` tool_calls→tool 结果回传、视觉 JSON 子请求成功（`match_count=2`）。
- `verify-out/demo/summary.json`、`verify-out/ui/summary.json`：fixture 的 38 项 API 检查、60 项 UI/布局检查（1440×900 无外层滚动等几何断言）。
- **Google 官方直连 `interactions` 的真实网络调用尚未验证**；本次 gate 只跑过 AIHubMix `generate_content`。切换直连后需要重新用真实 Key 跑 Step1。

## 7. 结论

- 这是一个边界清晰、以可验证性为中心的 PoC：用最小的浏览器 Canvas/REST/SSE 结构，把一个多模态工具 Agent 最难控制的三件事——**写操作的串行性、预览与版本的隔离、延迟响应的作废**——做成了可重复的固定测试。
- 用户上传图标准化、Hard Mask 约束、两种 Gemini 传输的字段差异、模型返回 JPEG 的统一转码、密钥仅服务端等，都围绕"真实 API 容易踩的 400/字段类型问题"做了前置处理。
- 面向公开仓库/部署前，主要功课是**持久化、鉴权、限流、密钥轮换与运行数据清理**；本次已处理可直接泄露的 Key、本机路径、运行目录和 `.gitignore` 漏洞，其余在 §4.2 列出。

---

附：相关文件 → `README.md`（启动/配置/API/验收）、`POC_DEVELOPMENT.md`（上一级开发终版指令）、`verify-out/step1/result.json`、`verify-out/ui/summary.json`、`scripts/sdk-contract.ts`。
