# Gemini 式图片 Agent PoC

按 POC_DEVELOPMENT.md（已并入本次 4 条补丁；该文件属于上级工作区，不随本仓库发布）从零搭建的**独立项目**。旧项目的 `public/brush.js` 与 `public/compare.js` 交互代码已适配迁入（`web/src/legacy/brush.ts`、`web/src/legacy/compare.ts`），旧项目的本地分割/擦除代码没有迁移。

- 服务端：Node.js 22+ · TypeScript · Fastify · OpenAI JS SDK（编排）· `@google/genai`（图像）
- 前端：React 19 · Vite · Canvas 2D，SSE 实时展示真实工具事件
- 编排默认 `deepseek-flash`；图像默认 `gemini-nano-banana-3`（默认 Google 直连 Interactions API；支持 `GEMINI_TRANSPORT=generate_content` 走 AIHubMix 网关）
- 无 API Key 时可用**明确标记的离线夹具**跑通完整界面与流程；真实后端状态见下文「验证结果」

![生图预览与工具轨迹](docs/preview-generated.png)

![原图对比滑块](docs/compare-slider.png)

> 完整设计思路、业务逻辑、工程取舍与脱敏审计见 [docs/PROJECT_REVIEW.md](docs/PROJECT_REVIEW.md)。


---

## 1. 快速开始

```sh
cd gemini-image-agent   # 仓库根目录下的项目目录
npm ci
npm run build

# 方式 A：真实模型（需要下面两个 Key）
export LLM_API_KEY=...        # DeepSeek（或 OpenAI 兼容）编排 Key
export GEMINI_API_KEY=...     # 已获授权的 Gemini 付费层 Key
npm start                     # http://127.0.0.1:3000

# 方式 B：没有 Key，用明确标记的离线夹具演示完整界面/工具循环
npm run start:fixture         # 等价于 LLM_PROVIDER=fixture IMAGE_BACKEND=fixture npm start
```

也可以 `cp .env.example .env` 后填写；`src/env-file.ts` 会在启动时读取 `.env`，**已存在的 shell 环境变量优先**。`.env` 已在 `.gitignore` 中。

开发模式（可选，Vite 代理 `/api` 到 3000）：

```sh
npm run dev          # Fastify + tsx watch
npm run dev:web      # 另一个终端，http://127.0.0.1:5173
```

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | `deepseek` | `deepseek` / `openai-compatible` / `fixture`（`fixture` 只用于离线演示） |
| `LLM_BASE_URL` | `https://api.deepseek.com` | 编排客户端 baseURL |
| `LLM_API_KEY` | 空 | 编排 Key；缺失时真实 deepseek 不可用 |
| `LLM_MODEL` | `deepseek-flash` | 编排模型，`inspect_image` 也共用它 |
| `GEMINI_API_KEY` | 空 | 仅服务端使用；不会下发到浏览器 |
| `GEMINI_BASE_URL` | 空 | 可选网关 baseUrl（如 `https://aihubmix.com/gemini`）；为空时走 Google 默认端点 |
| `GEMINI_TRANSPORT` | 见说明 | `interactions` / `generate_content`；未显式指定时：有 `GEMINI_BASE_URL` → `generate_content`，否则 `interactions` |
| `IMAGE_BACKEND` | 留空 | `gemini` / `fixture`；留空时有 `GEMINI_API_KEY` 选 `gemini`，否则 `fixture` |
| `IMAGE_MODEL` | `gemini-nano-banana-3` | 图像模型 |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | 只监听回环地址 |
| `DATA_DIR` | `./data` | 图片资产与状态目录（状态在内存，重启清空） |
| `FIXTURE_IMAGE_DELAY_MS` | `0` | 仅测试夹具：人为延迟，用于竞态测试 |

只有 `LLM_PROVIDER=deepseek` 时，Chat Completions 请求才带 `thinking: { type: "disabled" }`；`openai-compatible` 不发。切换配置后需要新开会话（本 PoC 重启进程/新文档即可）用真实工具调用 + 结果回传验证兼容性，再验证图像输入 + JSON 输出。2026-12-24 已用 DeepSeek Key 实测通过（`deepseek-flash` tool_calls → tool 结果回传；视觉输入返回合法 JSON；验证记录见 [docs/PROJECT_REVIEW.md](docs/PROJECT_REVIEW.md) §6）。Gemini 图像已通过 AIHubMix `generate_content` 实测通过（3 条路径 HTTP 200，见 §5）。

### 验证 / 测试命令

| 命令 | 作用 | 是否需要真实 Key |
| --- | --- | --- |
| `npm run typecheck` | 服务端 + Web 的严格 TypeScript 检查（含 SDK 字段契约） | 否 |
| `npm test` | 27 条 `node:test`：标准化、Hard Mask 校验、工具循环串行化、选区 409、SSE、版本树、竞态、transport 配置、Markdown 解析、多轮历史、根版本查找、空白文档 | 否（fixture） |
| `npm run demo` | 38 项端到端 API 验收（生成→采纳→选区→区域编辑→采纳→清选区→文本改图→历史→导出→歧义→switch_version 同轮） | 有 Key 用真实，无 Key 自动夹具 |
| `npm run verify:ui` | Playwright 无头浏览器 60 项 DOM/布局检查 + 1440×900 截图（`verify-out/ui/`） | 否（fixture） |
| `npm run verify:step1` | Step 1 最小脚本：文本生图、无 mask 改图、hard mask 改图 | **是**（`GEMINI_API_KEY`） |

`npm run demo` 在未提供 `LLM_API_KEY` / `GEMINI_API_KEY` 时自动为缺失的一侧使用 fixture，并在输出里打印 `FIXTURE MODE`；真实 Key 齐全时使用真实后端。若只提供一把 Key，会一侧真实一侧夹具，输出中也会有 `fixtureMode=true`。

---

## 2. 演示步骤（验收 2）

1. 打开 `/`，在「上传图片」选择一张图片。服务端先标准化（见 §3.1），画布、`mask_png`、Hard Mask 的 `base_image` 都以标准化版本图为准。
2. 在对话输入「生成一张抽象风景图」→ 轨迹出现 `generate_image`（状态点、工具名、耗时、提示词、FIXTURE 标签）→ 主画布自动切到「待采纳预览」，下方 Action Bar 点「采纳为新版本」。
3. 在画布用**画笔**或**拖拽矩形**涂抹右侧杯子 → 点「确认选区」。半透明红叠层（`rgba(220,38,38,.35)` + 细红边）与提交的 `mask_png` 来自同一份栅格；底部 28px 状态栏显示尺寸、`version_id`、`rev` 与选区 id。
4. 输入「把杯子的颜色改成红色」→ 轨迹应先出现 `edit_region`（带选区 tag）→ 采纳 → v3。**采纳新版本会清空旧版本上的选区绑定**，因此下一步天然是无选区状态。
5. 输入「把背景换成黄色」→ 轨迹是 `edit_image`（无选区）→ 采纳 → v4。
6. 点顶栏「原图对比」（或画布 tab）看**初始原图/当前**滑块（可拖分割线、切换「查看原图」/「100% 局部」）；左侧版本历史（36×36 缩略图 + 分支选择器）可点选切换；顶栏「撤销」「重做」「导出 PNG」操作当前已采纳版本。
7. 另存一张两个杯子的上传图，输入「把杯子改红」（无选区）→ 轨迹先出现 `inspect_image`（`match_count=2`、候选与位置）→ 助手追问「左边还是右边的杯子？」→ **澄清阶段不出现预览、不创建版本**；框选或涂抹确认后再说一次 → 才进入 `edit_region`。
8. 在有多版历史后输入「切回上一版，再把背景改成黄色」→ 同一轮依次 `switch_version` → `edit_image`；`switch_version` 不递增外部修订号，并同步刷新本轮绑定与快照，所以 `edit_image` 不会误判过期，仍能产出待采纳预览 → 采纳后新分支挂在切回的版本下，旧分支保留。

`npm run demo` 用代码把 1–8 与撤销重做/导出/版本树检查全部跑一遍。`npm run verify:ui` 用真实 DOM 操作跑 1–8（含真实 Canvas 拖拽矩形、确认选区、对比滑块按钮、撤销重做）。`verify-out/demo/` 与 `verify-out/ui/`（本地生成，已加入 `.gitignore`，不入 Git）有生成的图片、轨迹 JSON、截图与 `summary.json`；仓库内保留两张效果图：`docs/preview-generated.png`、`docs/compare-slider.png`。

### 收尾修复（2026-12-24）

- **多轮对话历史**：`Agent.startTurn()` 用 `buildConversationHistory()` 从本文件自己的 `doc.turns` 取最近 8 个已完成 turn，按 `user` → `assistant` 文本消息插入本轮 `messages`（每次 DeepSeek 调用都带上）。assistant 历史 = 上一轮回复文本 + `[工具执行摘要]`（工具名/状态/draft_id 等），不含原始 tool JSON 或图片 base64；`sanitizeHistoryText()` 将 `data:image/...;base64,...` 与长 base64 段替换为占位符并截断到 2000 字。工具结果仍仅用于当前轮的 tool 消息。
- **空白文档直接生图**：`POST /api/documents` 无 `dataBase64` 时创建 `versions:[]` / `currentVersionId:null` 的文档；前端无文档时自动创建「新对话」，右侧 `ChatPanel` 与输入框照常可用。首个 `generate_image` 的待采纳 draft 由 `BlankCanvas` 显示，采纳时以 `baseVersionId:null` 创建 **root 版本**（`parentId:null`, `kind:'generated'`），之后正常使用 `CanvasEditor`；空文档里非生图编辑工具返回 `VERSION_REQUIRED` 提示。
- **原图对比 = 根版本**：`web/src/lib/version-tree.ts` 的 `findRootVersion()` 沿 `parentId` 找到链根，`getCompareTarget()` 返回“根但不是当前版本”的对比目标；`CanvasEditor` 与顶栏开关都改用该目标。根版本自身不显示对比。
- **选区 409 校验**：`POST /api/documents/:id/selections` 需要 `baseVersionId` 与 `revision`；`baseVersionId !== doc.currentVersionId` → `409 BASE_VERSION_MISMATCH`，`revision !== doc.rev` → `409 REVISION_MISMATCH`，拒绝发生在写 mask/annotated 资产与递增 rev 之前。`CanvasEditor` 在 `selection-touch` 返回的最新文档快照上读取 `rev` 并提交。旧调用方仅带 `versionId` 时仍兼容映射为 `baseVersionId`。

### 界面（浅色纸感 Studio 工作台）

2026-12-24 对前端做了彻底的视觉与布局重构（**只改前端**：API 合同、状态机、版本树、选区三件套导出、SSE 消费与防竞态逻辑不变）：

- **100vh 无外层滚动**：44px 顶栏 + 三栏网格 `220px | flex:1 | 360px`。1440×900 下中心画布栏宽 **860px（59.7%）**、舞台高 782px、底部状态栏 28px；`html/body/#root` 固定高度与 `overflow:hidden`，滚动只发生在左栏和右栏消息区内部。
- **色板**：画布舞台 `#E3E7E8`，顶栏与左右栏 `#F4F5F4`，控件/气泡/输入/卡片 `#FFFFFF`，边框 `#D6DADB`、弱分割 `#E5E8E9`；文字 `#18181B / #5E6568 / #8A9296`；主按钮 `#18181B`（hover `#2C2C31`）；丢弃 hover 变 `#B91C1C`；FIXTURE 浅琥珀 `#FEF3C7 / #92400E`。圆角只有 6px 与 8px，无阴影、无紫蓝渐变、无发光图标。
- **顶栏**：产品名 + 当前文档下拉 + `上传图片`（隐藏 file input）+ `FIXTURE 模式` 徽章（**hover / click Popover** 说明 `.env` 配置）；中部 `撤销 / 重做 / 原图对比 / 导出 PNG`；右侧一个紧凑运行状态按钮（`fixture / fixture` 简写）+ Popover 展示完整 provider、模型名与选区模式。
- **左栏**：仅版本历史；分支选择器 + 36×36 缩略图列表（版本标题、动作名、短版本 ID、当前项左侧 2px 指示条），独立内部滚动。
- **中心**：视图 tabs `当前版本 / 待采纳预览 / 原图对比` + 紧凑选区工具栏（画笔 | 矩形 | 笔刷大小滑块与 `px` 数值 | 确认选区 | 清除选区）。删除底部独立「待采纳预览」大卡片；有效 draft 时画布自动切到待采纳视图，画布下方居中浮出 Action Bar（提示词摘要 + `采纳为新版本` 主按钮 + `丢弃`）；过期 draft 没有操作条。底部 28px 等宽状态栏：`尺寸 · version_id · rev N · 选区状态`。
- **右栏**：消息与工具轨迹滚动区 + 底部固定输入区。用户气泡右对齐炭黑、助手气泡左对齐白底细边；工具轨迹改为紧凑时间线卡（状态圆点 + 工具名 + 耗时 + 可选 `选区`/`FIXTURE` 标签；次行提示词/问题单行省略；44×44 产物缩略图可点击在主画布聚焦；`详情` 折叠 `turn_id / req_id / rev / version_id / selection_id / tool_call_id / draft_id` 与原始 args/result JSON）。快捷示例只在 `turns.length===0` 时出现。
- 选区叠层呈现色改为 `rgba(220,38,38,.35)` + 1px 红边；`annotated_png` 直接合成同一 overlay canvas，因此 UI 与导出叠层一致（栅格与 bbox 算法保持原样）。
- 助手气泡用安全的轻量内联解析显示 `**加粗**` 与换行：`web/src/lib/rich-text.ts` 只产出 React 文本/<strong>/<br> 节点，不使用 `dangerouslySetInnerHTML`；未闭合的标记保留为普通文本。

---

## 3. 四个补丁的落地点

### 3.1 上传先标准化到 ≤2K 且不透明（防 Nano Banana 3 400）

- `src/image-utils.ts` 的 `normalizeUpload()`：**EXIF 自动方向校正**（sharp `.rotate()`）→ 超过 2K 时**等比缩放**（最长边 ≤ 2048，约 ≤4.2MP）→ **透明通道铺白底**（`.flatten()`）→ 固定输出不透明 PNG。
- 用户上传只能创建「上传原版」这一份标准化版本（`versions/<id>.png`）；前端 `<img>` 与 overlay canvas 的像素尺寸就是该版本的宽高；`mask_png` 必须与它像素级同尺寸（服务端 `normalizeMask()` 再校验）。
- 模型输出（生图和改图）在进入草稿/版本前也过 `normalizeOutput()`：≤2K、铺白、不透明 PNG。这样任何已采纳版本再作为 Hard Mask `base_image` 时不会因 alpha/4K 被拒。
- Hard Mask 前置校验（`validateHardMaskInput()` + `normalizeMask()`）：PNG、`hasAlpha=false`、每边 ≥512、≤2048、长宽比 ≤8:1、与 base 像素级同尺寸、至少 1 个白色像素、抗锯齿阈值化（`>127` 白）。不满足就在工具结果里返回明确错误，不发出付费请求。
- 真实 Gemini Adapter 在 hard mask 时额外校验 mask 的 PNG 头宽高与源图一致；Hard Mask 的 `response_format` **不传 `image_size`**（输出锁定为 base 尺寸），生图/普通改图默认 `image_size: "1K"`。若 hard mask 返回尺寸不等于 base，会返回 `OUTPUT_SIZE_MISMATCH` 错误而不会悄悄缩放。

### 3.2 Gemini 传输模式与字段路径（interactions / generate_content）

- **`GEMINI_TRANSPORT=interactions`**（未设置 `GEMINI_BASE_URL` 时的默认，Google 直连）：通过 `ai.interactions.create()` 调用。Hard Mask 的 base/mask 参考类型挂在 `ImageContent.annotations` 上，形如 `annotations: [{ type: "image_metadata", reference_type: "base_image" | "mask" }]`；`@google/genai@3.12.0` 的 SDK 类型已确认。
- **`GEMINI_TRANSPORT=generate_content`**（设置 `GEMINI_BASE_URL` 且未显式指定 transport 时的默认；当前用于 AIHubMix 网关 `https://aihubmix.com/gemini`）：使用 `ai.models.generateContent()`，`httpOptions = { apiVersion: "v1beta", ...(baseUrl ? { baseUrl } : {}) }`；请求配置固定 `responseModalities: ["TEXT", "IMAGE"]`、`imageConfig: { imageSize: "1K" }`（Hard Mask 不请求 4K/8K）。
  - 纯文本生图：仅文本 part。
  - 无选区改图：干净源图 `inlineData` part + 文本指令 part。
  - Hard Mask 局部编辑 / 带选区擦除：依次为 base_image 图片 part、mask 图片 part、文本 part；两个图片 part 分别设置 `imageMetadata: { referenceType: ImageReferenceType.BASE_IMAGE }` / `ImageReferenceType.MASK`（`Part.imageMetadata.referenceType`，与 Interactions 的 `annotations` 形状不同）。发送前统一经 `validateHardMaskInput()` 校验：源图不透明、≥512×512、≤2K 像素预算、长宽比 ≤8，mask 像素级同尺寸、PNG、至少 1 个白色像素。
  - 响应读取候选 part 的 `inlineData.mimeType`（AIHubMix 实际返回 `image/jpeg`，**没有硬编码成 PNG**）。`normalizeOutput()` 再按项目资产规范解码 → EXIF 校正 / 透明铺白 → 不透明 PNG，≤2K；落盘、进画布和后续二次编辑都用这份规范化 PNG。
- `scripts/sdk-contract.ts` 用编译期断言钉住两种 SDK 形状：`ImageContent.annotations` 存在，直接给 `ImageContent` 塞 `image_metadata` 会被 `@ts-expect-error` 捕获；`Part.imageMetadata` 是 generateContent 路径使用的字段。
- 官方依据：`https://aistudio.google.com/learn/nano-banana-3-developer-guide.md` 的 pixel-locked hard mask 章节（`annotations` 示例及 400 约束：PNG mask、EXIF 后同尺寸、至少一个白像素、base 512×512–2K、≤8:1）。`scripts/step1-verify.ts` 已在 AIHubMix `generate_content` 下实际验证三条路径全部 HTTP 200 并成功落盘。

### 3.3 单条 assistant 消息的多个 `tool_calls` 串行、单步最多 1 个图像写工具

- `src/agent.ts` 的 `runTurn()`：对一条 assistant 消息的 `tool_calls` **按顺序 `for … await` 串行执行**；用 `executedWriteTool` 标志限制本批最多 1 个写工具（`generate_image` / `edit_image` / `edit_region` / `remove_object`）。
- 同批多出来的写工具**不执行**，直接产出 `{ ok:false, code:'WRITE_TOOL_NOT_SERIALIZED', error:'…最多执行 1 个…请分步执行' }` 的 `role:"tool"` 消息与同 id 的失败 trace；所有 tool 结果按 `tool_call_id` 追加后，再请求模型下一轮。
- 读工具（`get_canvas_context`、`inspect_image`）与 `switch_version` 不算图像写工具，可同批按顺序执行。
- 单轮最多 6 个工具步骤（`MAX_TOOL_STEPS=6`）；超过则结束并提示上限。
- 已在 `tests/tool-loop.test.ts` 用脚本化模型（一条 assistant 带回 3 个 `generate_image`）验证：仅第一个成功产生草稿，后两个 tool error；下一轮模型看到了 3 条 tool 结果。

### 3.4 区分用户侧修订号与 Agent 内部 `switch_version`

- `doc.rev` 是**外部修订号**，只在用户侧操作递增：上传/新轮次、用户切文档或切换版本（`POST …/canvas/switch-version`）、开始改选区（`selection-touch`）、提交/清除选区、采纳/丢弃草稿、撤销/重做。每次递增都会让任何在途快照的 `rev` 不匹配而失效。
- `switch_version` 工具由 Agent 在同一轮调用时：改 `doc.currentVersionId`、清掉属于旧版本的 current selection、更新 `turn.boundVersionId / boundSelectionId / turn.rev = doc.rev`，**不递增 `doc.rev`**。后续 `edit_image` 用新的绑定版本与快照，`snapshotCurrent()` 通过，因此不会误判「已过期」。
- 快照（`src/agent.ts` `snapshot()`）：`documentId + rev + versionId + selectionId + requestId + toolCallId`。图像请求返回时先 `snapshotCurrent()` 比对 `doc.rev / currentVersionId / currentSelectionId` 与 turn 绑定；不一致就只写 `trace.status='stale'` + `result.stale=true` 并保存一份只能从轨迹 URL 访问的 stale 图，**不写 previewDraft、不建 draft、不建版本**。
- 采纳草稿时 `POST …/drafts/:id/accept` 再核对同一快照（`snapshotProblem()`）；即使「切走再切回」也因 rev 变了而 409 `STALE_SNAPSHOT`，不能重新变有效。
- 工具选区的严格归属：`edit_region`/带选区 `remove_object` 要求 `selection_id === turn.boundSelectionId`、`version_id === turn.boundVersionId`（否则 tool error，提示先 `switch_version` / 重新确认选区）。这让「选区只属于确认它的版本」且可预测。

竞态测试见 `tests/race.test.ts`：用 `FIXTURE_IMAGE_DELAY_MS=450` 让图像响应挂起，期间用户切走去 v1 再切回 v2（rev 变了 3 次），响应释放后断言版本数仍为 2、`previewDraft=null`、内部无 pending draft、trace 为 `stale` 且 stale 图可经轨迹 URL 访问；另测开始新选区使在途 edit 失效、切换文档递增旧文档 rev 并使在途 edit 失效、采纳时快照复核 409、发起新轮次取代旧轮次后旧 turn 不再执行后续工具（`doc.rev !== turn.rev` 时循环停止）。

---

## 4. 结构

```
gemini-image-agent/
  src/
    main.ts            入口（load .env → buildServer → listen）
    server.ts          Fastify 路由、SSE、静态资源；所有状态操作
    agent.ts           工具循环、工具分派、快照与 draft 写入（核心）
    tools-defs.ts      7 个工具的函数声明（JSON Schema）与 system prompt
    llm.ts             OpenAI SDK 编排（deepseek/openai-compatible）、inspect_image 视觉子请求、fixture 编排器
    image-backend.ts   GeminiImageBackend（@google/genai Interactions）、FixtureImageBackend
    image-utils.ts     sharp 标准化、mask 阈值/bbox、Hard Mask 校验、预览图
    store.ts           内存文档/版本/选区/草稿/会话，图片落盘
    events.ts          SSE EventHub
    types.ts config.ts env-file.ts
  web/                 React + Vite + Canvas 2D
    src/App.tsx        状态、SSE 订阅、三栏 shell、view/draft/focus 状态
    src/components/TopBar.tsx         44px 顶栏、文档选择/上传、FIXTURE 与运行状态 Popover
    src/components/CanvasEditor.tsx   视图 tabs、选区工具栏、适配画布、红叠层/细红边、draft Action Bar、28px 状态栏、轨迹预览聚焦；画笔/矩形栅格与 mask_png/annotated_png/bbox 导出逻辑未变
    src/components/ChatPanel.tsx     消息气泡 + 紧凑工具轨迹卡 + 固定输入区（详情折叠 JSON）
    src/components/VersionList.tsx    220px 侧栏：分支选择器 + 36×36 缩略图版本历史
    src/components/CompareView.tsx   画布内原图对比滑块（无独立 panel）
    src/lib/rich-text.ts             助手气泡的安全内联 Markdown（加粗/换行）
    src/legacy/brush.ts compare.ts   旧项目交互代码适配后的坐标/绘制/对比逻辑
  scripts/             demo.ts、step1-verify.ts、sdk-contract.ts、ui-smoke.ts
  tests/               node:test 测试（27 条）
  verify-out/          本次实际验证输出（summary、traces、截图；已 .gitignore，本地生成）
```

服务端状态在进程内存（文档、选区、草稿、turn/traces），图片资产在 `DATA_DIR`。重启会清空状态，符合 PoC 目的。

### API 摘要

| 方法 & 路径 | 作用 |
| --- | --- |
| `GET /api/health` | 当前编排/图像后端、是否 fixture、选区模式、工具上限 |
| `POST /api/documents` | `{name,dataBase64?}` → 带图时标准化上传并创建文档+原始版本；不带图时创建空白文档，可直接对话生图（首个采纳的生成图成为根版本） |
| `GET /api/documents/:id` | 公开文档视图：版本树、当前选区、当前可采纳预览、turn/traces |
| `POST /api/documents/:id/canvas/switch-version` | 用户切版本（rev++，清选区，作废在途快照） |
| `POST /api/documents/:id/canvas/document-switch` | 用户切换文档（rev++ 旧文档，UI 切换/上传新图时调用，作废其旧在途轮次） |
| `POST /api/documents/:id/canvas/selection-touch` | 用户开始改选区（rev++，清当前选区） |
| `POST /api/documents/:id/selections` | 提交 `{baseVersionId,revision,maskPng,annotatedPng,bbox}`；`baseVersionId` 必须等于当前活跃版本、`revision` 等于 `doc.rev`，否则 409 拒绝；服务端校验重算 bbox/whitePixels |
| `DELETE /api/documents/:id/selection` | 清除当前选区（rev++） |
| `POST /api/documents/:id/turns` | 发消息（rev++ → turn 快照 → 后台工具循环；返回 turnId） |
| `POST /api/documents/:id/drafts/:draftId/accept` / `discard` | 采纳（再次核对快照、创建子版本、设 active_child_id）/ 丢弃 |
| `POST /api/documents/:id/undo` / `redo` | 回父版本 / 走 `active_child_id` |
| `GET /api/documents/:id/events` | SSE：`turn.started`、`tool.started`、`tool.finished`、`assistant.message`、`draft.created`、`draft.stale`、`version.created`、`turn.finished`、`document.changed` |
| `GET /api/images/versions/:id`、`/drafts/:id`、`/selections/:id/{mask,annotated}`、`/traces/:id` | 图片资产（stale 只走轨迹 URL） |
| `GET /api/documents/:id/export` | 当前已采纳版本 PNG 附件下载 |

SSE 的 `tool.started` / `tool.finished` data 同时带 `turn_id`、`tool_call_id`、`tool_name`、`step` 及完整 `trace`（公开工具输入、输出、耗时、预览）。`trace.args` 是公开工具输入；`trace.result` 是公开工具输出，不含内部路径、Key 或私有推理。

### 工具

`generate_image` / `inspect_image` / `edit_image` / `edit_region` / `remove_object` / `get_canvas_context` / `switch_version`。`inspect_image` 用共用 OpenAI 兼容客户端的 Chat Completions（`image_url` base64 data URL + `response_format: {type:"json_object"}` + 含 JSON 示例的提示词），服务端 `coerceInspectResult()` 严格校验 `{match_count,candidates[{label,location}],uncertain}`；空响应/解析失败/字段不合法/计数不一致 → 结构化 `uncertain:true, match_count:null`。fixture 视觉只对「杯子」问题返回固定两候选（并明确注记为 fixture），用于离线演示，不代表真实识图能力。

### 为什么不是 DSH 插件（已调研 DeepSeek Harness 插件机制）

已调研当前安装的 DeepSeek Harness（Desktop，`app.asar` 内的 `dsh-doc` 文档）：扩展单位是 profile 级 **bundle**（`package.json` 的 `dsh.bundle.patch` → `cordis.patch.yml` 插入插件行），Host 插件导出 `apply(ctx, config)`/service class 并通过 Cordis 上下文注册工具/提示词/事件（`ctx.tools`、`ctx.systemPrompt`、waterfall/guard 等），Client 插件通过 React slots 注入 UI；安装走 `plugin_manager install_bundle`，改动覆盖所有会话并持久化；**session log 是唯一事实来源**，扩展点要求注册可随 context 释放、长任务要接 `agent.followup()`，工具策略要用 `tools/pre-execute` 等。该机制适合把能力长期装进 Harness，但会把本项目要观察的「工具调用 ↔ 画布版本校验 ↔ SSE 轨迹」拆散到 Harness 运行时与我们自己的服务之间。

因此这个 PoC **没有安装或修改任何 DSH 插件/预设**，而是选择**轻量循环**：在同一个 Fastify 应用里声明 7 个工具，用 OpenAI SDK 直接跑 Chat Completions tool loop，把工具调用、快照校验、版本树、SSE 都放在同进程；前端直接看到 `tool.started`→Canvas/版本校验→`draft.created` 的联动。这样验证目标聚焦、可离线跑通，也便于把「写工具串行化」「用户侧 rev vs Agent `switch_version`」做成确定性测试。

---

## 5. 验证结果（2026-12-24 复测，macOS ARM64，Node v22.16.0）

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | ✅ 通过（服务端 + Web + SDK 字段契约） |
| `npm test` | ✅ 27 / 27 通过：标准化 6、选区/歧义流程 4、竞态 5、switch_version 2、SSE 1、工具循环 4、transport 配置 1、Markdown 解析 1、多轮历史 1、根版本查找 1、空白文档 1 |
| `npm run demo` | ✅ fixture 模式 38 / 38 检查；产出 5 个版本、4 个 turn / 5 个工具步骤的轨迹 |
| `npm run verify:ui` | ✅ 60 / 60 DOM/布局检查，0 个未捕获页面错误；1440×900 截图 10 张（`verify-out/ui/`） |
| `npm run verify:step1` | ✅ 2026-12-24 AIHubMix `generate_content` 实测：文本生图 / 无 mask 改图 / Hard Mask 三条真实路径均 **HTTP 200** 并落盘（`verify-out/step1/result.json`） |
| 真实 Gemini 图像（AIHubMix） | ✅ 输出 1152×864 / 1152×864 / 1024×768，网关返回 `image/jpeg` → `normalizeOutput` 为不透明 PNG ≤2K；Hard Mask 输出与 base 同尺寸 |
| 真实 DeepSeek 编排 / `inspect_image` | ✅ 2026-12-24 实测：`deepseek-flash` tool_calls → tool 结果回传（图像由 fixture 后端执行）；视觉输入返回合法 JSON（`match_count=2`） |

**验证状态（2026-12-24）**：在配置真实 Key 的本地 `.env` 后曾实测 `verify:step1` 三条路径 HTTP 200，输出写入 `verify-out/step1/`（本地验证工件，已 `.gitignore`、未入库）。审查完成后真实 `.env` 已删除；仓库只保留 `.env.example` 占位符，部署时再注入 Key。没有 Key 的环境仍可把 `IMAGE_BACKEND` 设为 `fixture`（或断开 Key）使用明确标记的测试夹具：顶栏紧凑 `FIXTURE 模式` 徽章、`FIXTURE` 标签与图片中的 FIXTURE 字样都会保留，避免把夹具结果当真实模型结果。**`.env` 在 `.gitignore` 中，不要把 Key 提交或写入日志。**

切换到真实 Gemini：

```sh
# AIHubMix 网关（本次实测）
GEMINI_API_KEY=...
GEMINI_BASE_URL=https://aihubmix.com/gemini
GEMINI_TRANSPORT=generate_content
IMAGE_BACKEND=gemini

# 或者 Google 官方直连（interactions）
GEMINI_API_KEY=...
GEMINI_BASE_URL=
GEMINI_TRANSPORT=interactions      # 也可留空（无 BASE_URL 时默认）
IMAGE_BACKEND=gemini
```

`npm run verify:step1` 对 `generate_content` 会在脚本内包装 fetch 记录每个真实响应的 HTTP status，并断言三次都是 200；同时把 `inlineData.mimeType`（AIHubMix 为 `image/jpeg`）记录进 `result.json`，再通过 `normalizeOutput` 转成不透明 PNG 落盘。脚本还会把源图先铺白透明通道再送 Hard Mask。

### 已实际验证的关键行为（fixture + 真实 Step 1）

- 上传标准化：4000×2000 EXIF orientation=6 JPEG → 1024×2048 不透明 PNG；透明 PNG 铺白；4096×2048 → 2048×1024。
- mask 校验：空 mask/尺寸不符/非 PNG → 400 `MASK_EMPTY` / `MASK_SIZE_MISMATCH` / `MASK_NOT_PNG`；阈值 `>127`、bbox 排他、whitePixels。
- fixture hard-mask 区域编辑后逐像素比较：选区外 RGB 变化像素 = 0。
- 歧义流程：`把杯子改红` 无选区 → 仅 `inspect_image` + 追问、0 版本 0 预览；框选后 → `edit_region` → 可采纳。
- 同一条 assistant 多写工具：只执行第一个，其余 `WRITE_TOOL_NOT_SERIALIZED`；tool 结果按 `tool_call_id` 回传。
- 同一轮 `switch_version`：rev 不增、绑定刷新、后续 `edit_image` 成功；用户切版本 rev 增；切走再切回旧快照仍过期。
- 竞态：延迟响应期间切版本/改选区/切换文档 → 版本树不变、预览为空、仅 trace 保留 stale、断言的内部 pending draft 数 = 0；新轮次取代旧轮次后旧 turn 立即停止、不会追加工具步骤或产生草稿。
- 收尾四项（离线夹具）：`tests/history.test.ts` 证明第二轮 DeepSeek 收到的 messages 含上一轮 user 文本、assistant 文本与工具摘要，且不含 4000 字符 base64 或原始 tool JSON；`tests/selection-flow.test.ts` 证明旧 revision / 旧 baseVersionId 均 409 且 selections 与 rev 未变；`tests/version-root.test.ts` 证明多级链与分支的对比目标都是根；`tests/blank-document.test.ts` 证明无上传文档里发一句生图指令 → 采纳 → root 生成版本（parentId null），随后可继续编辑。
- 采纳快照复核：草稿出后切版本 → 预览消失、accept 409 `STALE_SNAPSHOT`、版本数不变。
- SSE：真实 `tool.started` / `tool.finished` 带相同 `turn_id` 与 `tool_call_id`、`durationMs≥80`（夹具延迟 80ms）、`result.fixture=true`。
- UI：上传→聊天→采纳→Canvas 拖拽矩形→确认选区→区域编辑→采纳→清选区→文本改图→采纳→对比滑块→同轮 switch_version→采纳→撤销重做→导出→轨迹缩略图聚焦；无未捕获页面错误。
- 1440×900 布局度量：顶栏 44px、workspace 856px、左栏 220px、中栏 860px（≥50%）、右栏 360px、画布舞台 782px、状态栏 28px；`documentElement.scrollHeight/scrollWidth === 900/1440`；顶栏控件全部在 44px 内无重叠，右侧输入区底边 900px；本地 `verify-out/ui/summary.json`（已 .gitignore）记录实测值。
- 视觉：样式表使用浅灰 Studio 色板；存在 FIXTURE hover/click popover、运行状态 popover、`详情` 折叠（默认关闭）、44×44 轨迹缩略图、draft Action Bar 主按钮 `rgb(24,24,27)`、选区叠层像素 `rgba(220,38,38,0.35)` 约 `[221,37,37,89]`（受 canvas 预乘取整影响）与细红边 alpha>150 等 DOM/像素断言。
- 真实 AIHubMix `generate_content` Step 1：文本生图 1152×864、无 mask 改图 1152×864、Hard Mask 1024×768；3 次真实 fetch 均 HTTP 200，`sourceMimeType=image/jpeg`，落盘为不透明 PNG；Hard Mask 选区（右杯）明显变红，选区外仅因网关 JPEG 重编码出现约 0.3% 像素轻微漂移（>12/255 统计），语义上保持局部编辑。
- `tests/config.test.ts` 验证 `GEMINI_BASE_URL` 触发 `generate_content` 默认、显式 `interactions` 覆盖、无 baseUrl 默认 `interactions`、`IMAGE_BACKEND=gemini` 与 publicConfig 不含 apiKey。`tests/rich-text.test.ts` 验证助手气泡的加粗/换行解析与 HTML-like 文本不被当作标记或执行。

产出物（本地 `verify-out/`，已加入 `.gitignore`，不入 Git）：`verify-out/demo/summary.json`（checks + 版本树 + 全部 traces）、`verify-out/demo/traces.json`、`verify-out/demo/*.png`、`verify-out/ui/summary.json`、`verify-out/ui/*.png`、`verify-out/step1/result.json`（3 条真实 Gemini 路径）、`verify-out/step1/*.png`、`verify-out/step1-verify.log`、`verify-out/deepseek-verify.json`。仓库内保留效果图 `docs/preview-generated.png` 与 `docs/compare-slider.png`。

---

## 6. 已知限制 / 未验证

- Gemini 的真实验证目前走 AIHubMix 的 `GEMINI_TRANSPORT=generate_content`；**Google 官方直连 `interactions` 路径仍未在本环境实际调用**（有 SDK 类型契约与既有步骤，但缺 Google Key 未跑真实网路）。切回直连后请重跑 `npm run verify:step1`。
- AIHubMix 出图是 JPEG，经 `normalizeOutput` 重编码为 PNG；Hard Mask 的「白编黑留」在本次输出中是语义保持（选区外约 0.3% 像素因 JPEG 重编码轻微漂移），不是逐像素 lock。
- `openai-compatible` 配置仅完成代码与类型，未实测；DeepSeek 真实编排（thinking disabled / tool_calls 回传 / vision JSON）已于 2026-12-24 实测通过（见 §5）。
- `inspect_image` fixture 只对含「杯子」的问题返回固定两候选；其它问题返回 `uncertain:true`，仅用于演示「不确定→追问」。
- fixture 图像是 sharp/SVG 合成的渐变、叠色，不是语义模型；只用于验证链路，不代表编辑质量。
- 选区必须是本轮 `boundSelectionId`（当前确认选区）；不允许引用历史选区来编辑。`edit_image` / 区域编辑的 `version_id` 必须等于本轮绑定版本，否则返回 `VERSION_NOT_BOUND` 并提示先 `switch_version`。
- 状态仅内存；重启后文档/版本/草稿/turn 历史清空（图片文件还在 `DATA_DIR` 但不自动恢复）。
- 未做鉴权、多用户、速率限制、API Key 轮换；只监听 `127.0.0.1`，适合本地 PoC。
- UI 的「原图对比」固定对比当前版本链的**根节点**（初始上传图或首张生成图），不再对比直接父版本；根版本自身没有更早画面时不显示对比。
- `npm run verify:ui` 需要 Playwright 的 Chromium；脚本会尝试 `~/Library/Caches/ms-playwright/chromium-*/.../Google Chrome for Testing`，也可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE` 指定路径。

---

## 7. 文档补丁

`POC_DEVELOPMENT.md`（上级工作区文件，不随本仓库发布）已按本次要求修改 4 处：

1. §3 新增「上传标准化」：EXIF 方向校正 + 超过 2K 等比缩放至 ≤2K + 扁平化透明通道；前端画布与 `mask_png` 全部基于标准化版本图。
2. §4 不再写死 `image_metadata.reference_type=…`：改为以实际安装的 `@google/genai` 类型定义和官方 hard-mask-editing 示例为准，Step 1 最小脚本验证通过后再封装 Adapter；并写明 base_image 不透明/≤2K、mask 像素级同尺寸 PNG 且至少 1 个白像素。
3. §2 工具循环补充：单条 assistant 的多个 `tool_calls` 一律按顺序串行，单步最多 1 个图像生成/编辑类写工具，多出来的写工具返回 tool error。
4. §3 防竞态补充：只有用户侧操作递增外部修订号并使在途请求失效；Agent 本轮内部 `switch_version` 成功后同步刷新绑定 `version_id` 与快照。
