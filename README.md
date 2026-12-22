# trae-magpie-bridge

> **免责声明 / Disclaimer**
> 本项目仅供**个人学习、研究与技术交流**使用，**严禁任何形式的商业用途**（非商业 / Non-Commercial）。
> 本项目与字节跳动、Trae、MarsCode、JetBrains、Magpie 及其关联公司均无任何隶属或合作关系。
> 使用本项目产生的任何后果（包括但不限于账号风控、封禁、数据丢失、费用损失）由使用者自行承担；请遵守所在地区法律法规及各服务条款。
> 本项目不包含、不存储任何密钥、token 或账号凭据；所有凭据均在运行时从你本机已登录的客户端动态读取。
> 如权利人认为本项目侵犯其权益，请通过 Issue 联系删除。
>
> **许可协议**：MITNC-1.0（MIT + NO CLAUDE License，SPDX：`LicenseRef-MITNC-1.0`）— 详见 [LICENSE](LICENSE)。

把 **IntelliJ IDEA 的 TRAE 插件（com.marscode，v1.7.x，已验证 1.7.0.6 / 1.7.0.10）** 和 **Magpie 网关** 双向打通的两套东西：

| 能力 | 方向 | 是否需要 IDEA 运行 |
|---|---|---|
| **A. Magpie 供应商 `trae-idea`** | Trae 上游模型 → Magpie → Claude Code / Codex / OpenCode / Pi 等所有 agent | **不需要**（IDEA 关掉也能用，只要有可用登录态） |
| **B. IDEA 插件 Builder with MCP 走 Magpie** | IDEA 里的 TRAE 插件 → 本地桥接 → Magpie（`group/all-deepseek-v4.1-flash` 等） | 需要（IDEA + 桥接服务） |

```
                 ┌──────────────────────────────┐
 Claude Code ──┐ │  Magpie 网关 127.0.0.1:3425  │
 Codex ────────┼─▶  provider: trae-idea        ├──HTTPS(AES-256-GCM)──▶ a0ai.marscode.cn/api/agent/v3/llm_utils_chat
 OpenCode ─────┤ │ 运行时动态读取 Trae 登录态    │
 Pi ───────────┘ └──────────────────────────────┘
                    ▲
                    │ (可选) 捕获登录态 x-ide-token（仅存本机 ~/.trae-magpie-bridge/）
 IDEA + TRAE 插件 ──┴─▶ 本地桥接 127.0.0.1:8787 ──▶ Magpie group/all-deepseek-v4.1-flash
 (Builder with MCP，jar 已 patch 指向本地桥接)
```

---

## 目录结构

```
trae-magpie-bridge/
├─ agent-bridge.mjs               # 本地桥接(8787)：解密 create_agent_task / commit_toolcall_result，
│                                 # 转成 OpenAI 格式调 Magpie，再转回 TRAE SSE；同时捕获 x-ide-token
│                                 # 并改写模型表 / model_config，把上下文预算放大到 1M（见「1M 上下文」）
├─ start-trae-magpie.ps1          # 一键启动桥接 + 带 ICUBE_APP_ROOT 启动 IDEA（自动取最新插件运行目录）
├─ lib/
│  ├─ crypto.mjs                  # AES-256-GCM 请求体加解密（x-request-pin / x-requested-at）
│  └─ tools.mjs                   # 暴露给 Magpie 模型的工具定义（LS/Read/Write/Edit/Shell/run_mcp...）
├─ templates/model_config.json    # 回给 IDEA 的 model_config SSE 模板（prompt_max_tokens 运行时按窗口覆盖）
├─ data/
│  ├─ idea-session.example.json   # 【A 的登录态】模板（真实文件在 ~/.trae-magpie-bridge/idea-session.json，不入库）
│  └─ state.json                  # 桥接的会话/任务状态（运行时生成，不入库）
├─ magpie-provider/               # 【A】Magpie 供应商插件
│  ├─ package.json
│  ├─ trae-idea-provider.mjs      # provider 实现（加密调 llm_utils_chat，流式/非流式/tool_calls）
│  └─ lib/static-models.json      # 17 个模型的静态清单
├─ magpie-agent/
│  └─ trae-idea.agent.js          # 【B】Magpie 自定义 agent：写 ~/.trae-magpie-bridge/config.json
├─ tools/PatchBootConfig.java     # patch codeverse-common jar 的字节码工具
├─ tools/probe-window.mjs         # 复测各模型真实上下文窗口的探针（IDEA 身份，结果追加到 logs/window-probe.jsonl）
├─ backup/                        # 原始 jar / 原始 boot_config 备份
├─ logs/                          # 抓包与桥接日志（可删）
├─ bridge.mjs / probe-server.mjs  # 早期抓包用代理/探针（可删）
└─ README.md
```

---

## 能力 A：在 Magpie 里注册 `trae-idea` 供应商（IDEA 关掉也能用）

### 原理

- 直接复用 TRAE 插件当前账号的 `x-ide-token`（Cloud-IDE-JWT），用与插件相同的协议请求
  `https://a0ai.marscode.cn/api/agent/v3/llm_utils_chat`：
  - 请求体 AES-256-GCM 加密：`key = BASE_KEY` 前 8 字节与 `x-request-pin` 异或，
    `x-requested-at` 作 AAD，`body = base64(nonce||ct||tag)`（见 `lib/crypto.mjs`）；
  - 请求头带 `x-ide-token`、`x-device-id`、`x-ide-version(-code)`、`x-app-version(-code)` 等；
  - 上游恒回 SSE（`event:output` / `tool_calls` / `token_usage` / `done` / `error`），
    provider 把它转成 OpenAI 流式/非流式响应。
- **本仓库不包含任何密钥 / token 明文**。token 在每次请求时动态解析（见下节），所以 **关掉 IDEA、停掉桥接服务后仍然可用**，直到 token 过期。

### 登录态解析（运行时动态获取，不写入仓库）

`trae-idea-provider.mjs` 的 `pickSession()` 每次请求时按顺序取第一个可用来源，并选到期时间最晚的：

1. 环境变量 `TRAE_IDEA_TOKEN`（可选，覆盖用）；
2. **Magpie 自己的 Trae 登录**：`~/.config/magpie/plugin-auth.json` 里 `trae-cn` / `trae-cn#*` 的 `access`（Magpie 会自动续期）；
3. **桥接运行时捕获的 IDEA 插件会话**：`~/.trae-magpie-bridge/idea-session.json`（由 `agent-bridge.mjs` 在插件请求经过时写入，60 秒节流，不在仓库内）。

> token 是 JWT，payload `exp` 即到期时间（约 15 天）。
> 全部来源都没有可用 token 时，provider 返回 `401 X-Magpie-Sign-In: expired`；
> 重新用 Magpie 登录 `trae-cn`、设置 `TRAE_IDEA_TOKEN`，或开着桥接重开 IDEA 即可恢复。

`~/.trae-magpie-bridge/idea-session.json` 的格式见 `data/idea-session.example.json`（仅占位示例，真实文件被 `.gitignore` 忽略）。

### 安装步骤

```powershell
# 1) 注册 provider 插件（本地目录直接加载，不安装依赖）
magpie plugin add <repo>\magpie-provider
magpie plugin list          # 应看到：trae-idea (Trae (JetBrains IDEA), 17 models)  signed in

# 2) 登录态：插件是 keyless（API key 固定占位 "idea"，不是密钥），如果界面/CLI 没有自动写入，
#    在 Magpie 里关闭再打开该插件（或重启 Magpie）即可刷新状态；必要时才在
#    ~/.config/magpie/plugin-auth.json 补 "trae-idea": { "type": "api", "key": "idea" }。
#    Trae 的 token 不需要你填：provider 运行时会自动从 magpie 的 trae-cn 登录 / TRAE_IDEA_TOKEN /
#    ~/.trae-magpie-bridge/idea-session.json 动态读取。

# 3) 暴露全部 17 个模型
magpie provider models trae-idea all

# 4) 给各 agent 的模型列表加上 trae-idea（否则它们的选择列表里看不到）
magpie visible opencode all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,opencode-zen-free,trae-cn,trae-idea
magpie visible claude   all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,trae-idea
magpie visible codex    all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,trae-idea
magpie visible pi       all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,raccoon,trae-idea
# 说明：列表里原来的 xunfei 已失效（no family），已顺手去掉。
```

### 使用

```powershell
# 任意 agent 里选模型
magpie opencode trae-idea/qwen-3.6-plus
magpie codex    trae-idea/glm-5.1
# 或在支持 OpenAI 兼容接口的工具里直接用网关：
#   base_url = http://127.0.0.1:3425/v1 , api_key = magpie , model = trae-idea/<模型名>
```

### 思考强度（reasoning effort）说明

Trae IDEA 插件通道的 `llm_utils_chat` **没有原生 thinking budget / `reasoning_effort_config.options`**
（IDEA 1.7.0.10 模型表里只有 Doubao-Seed-Code 标了 `support_thinking:false`，插件 jar 也没有 reasoning_effort 字段），
直接给上游发 `reasoning_effort` 会被忽略。因此 Magpie 里选 `low/high/max` 等档位时，
`trae-idea-provider.mjs` 会把 Magpie 传入的 `reasoning_effort` 转成系统指令注入到请求 messages 开头（确定性提示词脚手架，不改用户原文）：

- `none/minimal/low`：简洁直接作答，减少展开；
- `medium`：简要分析 + 检查关键约束；
- `high`：理解任务与约束 → 分步推理 → 边界情况 → 自检；
- `xhigh/max`（含 Codex 的 `ultra`）：完整 plan + 备选/边界 + 逐步验证，强调不要赶。

这是**提示词级模拟**（会真实影响模型行为倾向和输出长度），不是上游原生 thinking budget；对本身强制推理的模型，低档仍可能输出 reasoning_content。

多模态：provider 会保留 OpenAI 格式的 `image_url` 内容块（`image_url: {url: "data:image/...;base64,..."}` 或 http URL），
按 Trae 的 `content: [{type:'text'}, {type:'image_url', image_url:{url}}]` 格式转发给 `llm_utils_chat`；
`static-models.json` 中 `images: true` 的模型（qwen-3.6-plus、qwen-3.5、glm-5v-turbo、kimi-k2.6、Doubao 系列）可接收图片。
纯文本模型（`images: false`，如 DeepSeek-V4-Flash/Pro、glm-5.1 等）不会把图片透传给 Trae：
交由 Magpie 自带的多模态链路（`visionModel` / `vision-cache.jsonl` 图片描述缓存）做安全替代；provider 侧也会丢弃
`images: false` 模型的 `image_url` 块作为兜底，避免上游报错。

### 只有推理没有正文（reasoning-only）的自动续跑

部分模型（如 `qwen-3.6-plus`）在复杂任务上会长时间只输出 `reasoning_content`：上游 `llm_utils_chat` 的思考/输出硬上限约 16K token，
到达上限后会直接以 `stop` 结束流，但没有任何正文或工具调用。此时 provider 不会空回复：

- 流式与非流式都会把已产生的 reasoning 作为 assistant 历史回传，再追加一条续跑提示重试同一请求，最多 `TRAE_IDEA_MAX_CONTINUATIONS` 次（默认 2）；
- 续跑请求的 `max_tokens` 按次数翻倍（最高 64000），且不会带 `content: null` 的 assistant 消息（上游会报 `4001 param is invalid`）；
- 续跑耗尽仍无正文/工具调用时，输出兜底说明文本并以 `finish_reason=stop` + `[DONE]` 正常收尾，
  所有结束路径（正常、工具调用、续跑、报错、兜底）都会发 `finish_reason`，避免 OpenCode 报 `OpenAI Chat stream ended without finish_reason` 后反复重试；
- 多轮对话默认保留 assistant 历史并回传历史 `reasoning_content`（Qwen 3.6+ 需要 `preserve_thinking`，否则每轮重新思考），
  关闭：`TRAE_IDEA_REPLAY_REASONING=0`；
- 可选 `TRAE_IDEA_REASONING_WATCHDOG_CHARS=<N>` 开启“推理看门狗”：累计 N 个 reasoning 字符仍无正文/工具调用就提前掐断并续跑，第 n 次续跑阈值按 2^n 倍放大。
  默认 `0`（关闭），让模型自然结束——实测提前掐断会让需要长思考的模型每一轮都在同一处被截断，反而更慢更易落入兜底；
  开启时建议配合 `TRAE_IDEA_MAX_CONTINUATIONS=3`。

OpenCode 侧可选的规避：在 `opencode.jsonc` 里给该模型配置低思考档位 variant（向 Magpie 发 `reasoning_effort: "low"`，对应 provider 注入的简洁系统指令），
实测同一提示词 `low` 的 reasoning 长度约为 `high` 的 4 成；或直接换 `trae-idea/DeepSeek-V4-Pro` / `DeepSeek-V4-Flash`。

### 上游限流（4011）与错误码

Trae 的 `llm_utils_chat` 会按 IP/设备维度限流（错误码 `4011`，`We're sorry, your requests have exceeded the rate limit...`），
可能同时影响 `trae-idea` 和 `trae-cn`。provider 会把上游 `event: error` 映射为真正的 HTTP 状态码：
`4011/4008/1005` → `429`（`type: rate_limit_error`，保留 `code`），`4001` → `400`，其余 → `502`，
不再以 HTTP 200 的 SSE 流返回错误文本（防客户端显示成 `200 · We're sorry...`）。

默认路由不要依赖 Trae：`group/all-deepseek-v4.1-flash` 只保留非 Trae 成员（`workbuddy-ai`、`opencode-zen-free`、
`modelscope-cn`、`loomy`、`workbuddy`、`raccoon`），桥接和常用 agent 走这个组即可绕开限流；
`trae-idea/*` 仍可在 Magpie 中显式选择，限流时会得到 429。

### 17 个模型与上下文窗口（实测，不扣积分的 IDEA 插件身份）

模型表来自 IDEA 插件当前账号的 `/api/ide/v1/batch_get_detail_param`（`chat_v3` + `chat` 两张表）。
换账号/换环境时更新 `magpie-provider/lib/static-models.json` 即可（格式：`{id,name,fn,context,output,images}`）。

**上游返回的 116000 / 100000 是客户端显示口径，不是真实上限。** 用 IDEA 插件身份（不伪装 SOLO、不发 `__max`）
实测 `llm_utils_chat` 可接受远超 10 万 token 的 prompt，所以 `static-models.json` 的 `context` 按实测值填写，
让 OpenCode / Claude Code / Codex / Pi 等 agent 不会在 100K 就提前压缩：

| 模型 | `context`（已写入） | 实测 |
|---|---|---|
| DeepSeek-V4-Flash | 1000000 | 975,090 prompt tokens 成功；~1.01M 返回 `4026 context length exceeded` |
| DeepSeek-V4-Pro | 1000000 | 910,091 成功 |
| qwen-3.6-plus | 1000000 | 910,038 成功 |
| glm-5.1 / glm-5v-turbo | 1000000 | 910,038 成功 |
| kimi-k2.6 | 1000000 | 910,012 成功 |
| minimax-m2.7 | 1000000 | 910,206 成功 |
| glm-5 | 1000000 | 956,686 成功 |
| qwen-3.5 | 870000 | 855,860 成功；~1.02M 上游返回空流 |
| qwen3-coder | 785000 | 770,318 成功（`chat_v3` 可调；旧 `chat` 函数返回 4023 unknown） |
| glm-4.6 | 630000 | 615,019 成功（同上，改用 `chat_v3`） |
| Doubao-Seed-Code | 260000 | 244,345 成功；~279k 返回 4026 |
| Doubao-Seed-2.0-Code | 240000 | 226,905 成功；~244k 返回 4026 |
| kimi-k2 | 240000 | 226,892 成功；~244k 返回 4026 |
| Doubao_1_6 / minimax-m2.5 / minimax-m2.1 | 116000 | 上游当前返回 3003（模型下线/不可用），保守保留 |

> 做法说明：只改客户端侧元数据，不改请求身份头（仍是 IDEA 插件 1.7.x 的 `x-app-id`/`x-ide-version` 等），
> 也不发送 SOLO 的 `model_name: <base>__max` / `user_message_context`。超过模型真实窗口时上游会明确返回
> `4026`，按上表保守取值即可。若账号/上游调整窗口，用 `tools/probe-window.mjs` 复测后更新 JSON。

### 验证

```powershell
magpie providers                       # Trae (JetBrains IDEA)  trae-idea  ● signed in  17 of 17 models
magpie provider test trae-idea         # ✓ chat  DeepSeek-V4-Flash
magpie models | Select-String trae-idea

# 非流式
curl http://127.0.0.1:3425/v1/chat/completions -H "Authorization: Bearer magpie" -H "Content-Type: application/json" ^
  -d "{\"model\":\"trae-idea/qwen-3.6-plus\",\"stream\":false,\"messages\":[{\"role\":\"user\",\"content\":\"只回复两个字：你好\"}]}"
# 流式 / 工具调用同理，model 换成 trae-idea/DeepSeek-V4-Flash 或 trae-idea/glm-5.1（带 tools 时会返回 finish_reason=tool_calls）
```

已实测：**杀掉 idea64、停止桥接服务后**，`trae-idea/qwen-3.6-plus` 非流式与流式均返回 `200` 且输出 `你好`（token 来自运行时动态读取，仓库里没有任何明文凭据）。

---

## 能力 B：IDEA 里的 TRAE 插件（Builder with MCP）走 Magpie

### 原理

1. **改插件域名**：插件 lib 里的 `codeverse-common-*.jar`（当前 2.6.1.8，旧版 2.6.1.6）中 `com.codeverse.config.ClientConfigCenterService.getBootConfig`
   把 `remoteBootConfig.getCore()` 的调用替换为 `overrideCore(remoteBootConfig)`，返回
   `System.getProperty("trae.agent.domain", "http://127.0.0.1:8787")`（字节码工具 `tools/PatchBootConfig.java`）。
   同时 `~/.marscode/ai-chat/AppData/IDEA/trae_plugin_boot_config.json` 的 `agent.domain` 改为 `http://127.0.0.1:8787`。
   这样 IDE 侧的 `ai-server`/`ai-agent` 把 `create_agent_task`、`commit_toolcall_result` 发到本地桥接，
   其余接口（`llm_utils_chat`、`/api/ide/v1/*` 等）由桥接原样透传到 `a0ai.marscode.cn`。
2. **本地桥接 `agent-bridge.mjs`（127.0.0.1:8787）**：
   - 解密 `create_agent_task` / `commit_toolcall_result` 请求体；
   - 把会话历史转成 OpenAI messages + 工具定义（`LS/Read/Glob/Grep/Write/Edit/MultiEdit/Shell/RunCommand/WebSearch/WebFetch/TodoWrite/update_plan/view_image/run_mcp`，
     并把 `mcp_tool_list` 里的 MCP 工具映射成 `run_mcp` 或 `mcp__<server>__<tool>`）；
   - 以流式调用 Magpie（默认 `group/all-deepseek-v4.1-flash`，可用环境变量 `MAGPIE_MODEL` 覆盖）；
   - 把输出转回 TRAE 的 SSE 事件（`thought`/`tool_call`/`token_usage`/`history`/`agent_status`/`turn_completion`），
     工具在 IDEA 本地执行后回传结果，再进入下一轮；
   - 同时把插件请求头里的 `x-ide-token` 等捕获到 `~/.trae-magpie-bridge/idea-session.json`（供能力 A 使用）。
3. **`ICUBE_APP_ROOT` 环境变量**：启动 IDEA 前必须设置
   `ICUBE_APP_ROOT=%USERPROFILE%\.marscode\ai-chat\binary\<最新版本号>`，
   否则 `Shell` 工具报 `Timeout waiting for toolhost to be ready`（`agent-tool-host.exe` 起不来）。
   `start-trae-magpie.ps1` 会自动选择 `binary` 下版本号最大的目录。
4. **1M 上下文（不扣积分）**：IDEA 插件拿到的模型表写着 `context_window_tokens.dev=116000`、
   `prompt_max_tokens=100000`，`model_config` 模板也写着 `prompt_max_tokens: 100000`，所以 ai-agent 在
   10 万 token 附近就触发压缩。桥接做两处纯客户端改写（请求身份头不变，仍是 IDEA 插件）：
   - 拦截 `/api/ide/v1/batch_get_detail_param` 与 `/api/ide/v1/get_detail_param` 的响应（自动处理
     gzip/deflate/br 解压），把 `context_window_tokens.*` 改为 `TRAE_IDEA_CONTEXT_WINDOW`（默认 1000000），
     把 `model_detail_list[].prompt_max_tokens` 改为 `窗口 - max_tokens`（默认 984000）；
   - `create_agent_task` 返回的 `model_config` 事件里 `prompt_max_tokens` 同样改为
     `TRAE_IDEA_CONTEXT_WINDOW - max_tokens`（默认 984000），ai-agent 的压缩阈值随之放大。
   Builder with MCP 的模型调用实际走 Magpie（默认 `group/all-deepseek-v4.1-flash`，本身 1M 窗口），
   所以只改客户端元数据即可，不需要碰 Trae 上游，也没有 SOLO/`__max` 伪装。

### 安装步骤（其他环境复现用）

```powershell
# 当前插件版本为 1.7.0.10（codeverse-common-2.6.1.8.jar）；旧版 1.7.0.6 用 2.6.1.6.jar，步骤相同
# 0) 备份
copy "$env:APPDATA\JetBrains\IntelliJIdea2025.3\plugins\marscode\lib\codeverse-common-2.6.1.8.jar" backup\codeverse-common-2.6.1.8.jar.orig
copy "$env:USERPROFILE\.marscode\ai-chat\AppData\IDEA\trae_plugin_boot_config.json" backup\trae_plugin_boot_config.json.orig

# 1) 生成 patched jar（需要 JDK 21+；--add-exports 使用 JDK 内置 ASM）
javac --add-exports java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED -d tools tools\PatchBootConfig.java
java  --add-exports java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED -cp tools PatchBootConfig ^
  backup\codeverse-common-2.6.1.8.jar.orig backup\codeverse-common-2.6.1.8.patched.jar

# 2) 替换插件 jar（先关闭 IDEA，否则文件被占用）
copy backup\codeverse-common-2.6.1.8.patched.jar "$env:APPDATA\JetBrains\IntelliJIdea2025.3\plugins\marscode\lib\codeverse-common-2.6.1.8.jar" -Force

# 3) 改 boot_config.json 的 agent.domain
#    （文件是 JSON，把 .agent.domain 改成 http://127.0.0.1:8787，注意保留 UTF-8 无 BOM）

# 4) 注册 Magpie 自定义 agent（让 Magpie 管理 IDEA 插件用哪个模型）
magpie plugin add <repo>\magpie-agent\trae-idea.agent.js
magpie trae-idea group/all-deepseek-v4.1-flash
#    → 写入 ~/.trae-magpie-bridge/config.json：{baseURL, apiKey, model}

# 5) 启动：先启动 Magpie，然后
<repo>\start-trae-magpie.ps1
#    脚本会启动 agent-bridge.mjs，并带 ICUBE_APP_ROOT 启动 IDEA
```

> **插件自动升级注意**：TRAE 插件会自动更新（例如 1.7.0.6 → 1.7.0.10 时 `codeverse-common-2.6.1.6.jar`
> 被替换成 `2.6.1.8.jar`，boot_config 的 `agent.domain` 也被改回 `https://a0ai.marscode.cn`）。
> 升级后需要对新版本的 `codeverse-common-*.jar` 重新执行上面的备份 → patch → 替换，并重新改 boot_config；
> 之后重启 IDEA 即可恢复走本地桥接。`start-trae-magpie.ps1` 会自动适配新的 `ICUBE_APP_ROOT` 版本目录。
> 也可以不设 boot_config.json、只靠 jar patch 的 `-Dtrae.agent.domain=` 覆盖。

### 桥接配置

- 配置文件 `~/.trae-magpie-bridge/config.json`（由 `magpie trae-idea <model>` 写入）：
  `{ "baseURL": "http://127.0.0.1:3425/v1", "apiKey": "magpie-trae-idea", "model": "group/all-deepseek-v4.1-flash" }`
  可选字段 `"contextWindow": 1000000` 覆盖上下文窗口（默认 1000000）；
  `"agentEffort": "high"` 控制 Builder 调 Magpie 时的 `reasoning_effort`（默认 `high`，可选 `none/minimal/low/medium/high/xhigh/max`）。
- 环境变量优先级高于配置文件：`MAGPIE_BASE`、`MAGPIE_KEY`、`MAGPIE_MODEL`、`BRIDGE_PORT`（默认 8787）、
  `TRAE_IDEA_CONTEXT_WINDOW`（默认 1000000，写入模型表与 `model_config.prompt_max_tokens` 的窗口值）、
  `TRAE_AGENT_EFFORT`（默认 `high`）。
- Builder with MCP 的思考强度触发方式（IDEA 插件 UI 本身没有档位选择器）：
  - 消息里显式写 `[effort:max]` 或 `/effort low`；
  - 含 `深入思考/仔细思考/深度思考/深入分析/仔细分析/ultrathink/think hard` → `max`；
  - 含 `简单回答/简要回答/简短回答/直接回答/一句话回答/low effort/quick answer/be brief` → `low`；
  - 其余用 `agentEffort` 默认值。桥接会把 `reasoning_effort` 透传给 Magpie 路由组（`group/all-deepseek-v4.1-flash` 成员支持真实档位）。
- 换模型：`magpie trae-idea <provider/model 或 group/...>` 后重启桥接服务（IDEA 不用重启）。
- 请求头会带 `x-magpie-caller-agent: trae-idea`，Magpie 用量统计里归到 `trae-idea`。
- 多模态（插件原生上传）：IDEA 面板里粘贴/上传图片时，插件会走原生 `/api/ide/v1/get_resource_upload_token`、
  `get_resource_url`、`check_content` 流程（桥接原样转发），发送消息时 `create_agent_task.user_input.messages`
  里带 `{type:"image", image_id:"tos-..."}`。桥接会调用上游 `get_resource_url`（无 `biz_type`，取可下载的 byteimg 签名地址）
  下载图片并转成 base64 `data:` URL，以 OpenAI `image_url` 内容块传给 Magpie；桥接日志会显示 `images=1`。
  多轮对话的图片会随历史消息一并发送，后续追问无需重复上传。

### 验证

- IDEA 右侧 TRAE 面板选 `Builder with MCP` 发消息，回复正常；
- `LS`/`Read`/`Write`/`Edit`/`Shell`/playwright MCP（`run_mcp`）均实测成功；
- 桥接日志 `logs/exchanges/` 下有每次 `create_agent_task` / `commit_toolcall_result` 的解密请求与本地 SSE 响应；
- 1M 上下文验证（IDEA 插件 1.7.0.10 + 本仓库桥接）：
  - 桥接日志出现 `rewrote model table -> context=1000000`，`/api/ide/v1/batch_get_detail_param` 与
    `/api/ide/v1/get_detail_param` 经桥接返回 `context_window_tokens.dev=1000000`、
    `prompt_max_tokens=984000`（`max_tokens=16000`）；
  - `create_agent_task` 的本地 SSE 响应 `model_config` 中 `prompt_max_tokens=984000`；
  - IDEA 里发消息回复正常（`ok-1m`）；
  - Magpie `trae-idea` 供应商 `/v1/models` 已显示新窗口；经 Magpie 调
    `trae-idea/DeepSeek-V4-Flash` 发送约 19.5 万 token 的 prompt 返回 200 且
    `usage.prompt_tokens=195090`；流式/非流式/工具调用均正常。

---

## 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `trae-idea` 返回 401 `X-Magpie-Sign-In: expired` | 所有可用 token 都过期/被吊销：重新用 Magpie 登录 `trae-cn`，或设 `TRAE_IDEA_TOKEN`，或开着桥接重开 IDEA 让它重新捕获 |
| `trae-idea` 返回 403 `model ... is not one of the models ticked` | 该模型没在 Magpie 里暴露：`magpie provider models trae-idea all`（或 `+<模型名>`） |
| agent 的模型列表里没有 `trae-idea/*` | 该 agent 被 `visible` 限定了家族：`magpie visible <agent> ...,trae-idea` |
| provider 显示 not signed in | 在 `~/.config/magpie/plugin-auth.json` 补 `"trae-idea": {"type":"api","key":"idea"}`，再关闭/打开该插件 |
| IDEA 里 `Shell` 报 `Timeout waiting for toolhost to be ready` | IDEA 启动时没设 `ICUBE_APP_ROOT`；用 `start-trae-magpie.ps1` 启动 |
| IDEA 里工具返回 `Access denied. Edit operations are restricted to the working directory` | 这是 TRAE 插件自身的策略：读写限制在工作目录内，非桥接问题 |
| IDEA 里仍显示 100K 上下文 / 100K 左右就压缩 | 确认 IDEA 启动时走的是本仓库桥接（日志应有 `rewrote model table`），并重启桥接服务让新代码生效；`TRAE_IDEA_CONTEXT_WINDOW` 默认 1000000 |
| 上游返回 `4026 context length exceeded` | 超过该模型的真实窗口：按 README「17 个模型与上下文窗口」表核对；不同模型上限不同（如 Doubao/Kimi-K2 约 240K，qwen-3.5 约 870K），不要把单个模型的窗口套给所有模型 |
| 插件自动升级后 IDEA 不再走桥接 / boot_config 的 domain 变回 `https://a0ai.marscode.cn` | 插件升级替换了 `codeverse-common-*.jar`，需对新 jar 重新执行 `PatchBootConfig` 并重新改 boot_config（见「安装步骤」） |
| 改了 `static-models.json` 后 `/v1/models` 还是旧 context | Magpie 网关进程会缓存插件模型：重启 Magpie 进程（`magpie.exe gui agents`），或重新加载插件后再 `magpie provider models trae-idea all` |
| Magpie 里选了 `trae-idea` 的思考强度但感觉没差别 | Trae IDEA 上游没有原生 `reasoning_effort`（发了也会被忽略），档位由 provider 转成提示词脚手架模拟；低档对强制推理模型仍可能输出 reasoning。要原生 thinking budget 只能换 Trae CN/SOLO 身份（走积分体系，不推荐） |
| `qwen-3.6-plus` 长时间只推理不出字 / OpenCode 报 `OpenAI Chat stream ended without finish_reason` 后反复重试 | 模型在复杂任务上会先推理到上游约 16K token 上限并被截断：provider 会自动回传 reasoning 续跑，耗尽后输出兜底文本 + `finish_reason=stop`（见「只有推理没有正文的自动续跑」）；若经常落入兜底，调大 `TRAE_IDEA_MAX_CONTINUATIONS`、用低 effort 档位或换 `trae-idea/DeepSeek-V4-Pro` |
| 报错含 `We're sorry, your requests have exceeded the rate limit` / 4011 | Trae 上游按 IP/设备限流，与 Magpie 无关；IDEA 桥接请使用不含 Trae 成员的 `group/all-deepseek-v4.1-flash`（见「上游限流（4011）与错误码」），或临时换 `workbuddy-ai/deepseek-v4.1-flash`、`opencode-zen-free/deepseek-v4.1-flash-free` |
| Builder with MCP 怎么调思考强度 | 在 `~/.trae-magpie-bridge/config.json` 设 `agentEffort`（或环境变量 `TRAE_AGENT_EFFORT`），或在消息里写 `[effort:max]` / 关键词；桥接会把 `reasoning_effort` 传给 Magpie 路由组 |
| 在 IDEA 里上传/粘贴图片后模型看不到图片 | 确认桥接是新版（日志 `images=1`），且当前 Magpie 路由模型支持图片输入；桥接会把插件原生上传的 `image_id` 转成 base64 `image_url` 发给 Magpie。若仍失败看 `logs/bridge.err.log` 是否 `get_resource_url` 401/下载失败 |
| 纯文本模型（不支持多模态）收到图片怎么办 | 走 Magpie 自带多模态链路：由 `visionModel` 先生成图片描述并缓存到 `vision-cache.jsonl`，再把文字交给纯文本模型；`trae-idea` provider 对 `images: false` 的模型会丢弃 `image_url` 块作为安全兜底，不会把图片硬发给上游 |
| 桥接重启后旧对话提示状态丢失 | 桥接状态在内存/`data/state.json`，重启后请新开对话 |
| `magpie plugin login trae-idea` 卡住 | keyless 方法在 CLI 下没有交互提示，直接写 `plugin-auth.json` 或在 Magpie 界面点登录 |

## 安全说明

- 仓库内**不含任何密钥 / token 明文**：`trae-idea-provider.mjs` 在每次请求时动态读取 `TRAE_IDEA_TOKEN` / `~/.config/magpie/plugin-auth.json`（`trae-cn*`）/ `~/.trae-magpie-bridge/idea-session.json`。
- 运行时文件 `~/.trae-magpie-bridge/idea-session.json`、`~/.config/magpie/plugin-auth.json`、`logs/`、`data/state.json` 含账号登录态或对话内容，已被 `.gitignore` 忽略，**不要提交或分享**。
- `backup/` 里是原始插件文件与 boot_config 备份，已被 `.gitignore` 忽略，可用于回滚。
- 回滚能力 B：把 `backup\codeverse-common-2.6.1.8.jar.orig`（旧版为 `2.6.1.6.jar.orig`）覆盖回插件 lib 目录，并还原 `trae_plugin_boot_config.json`。

## 许可与免责声明

- 本项目采用 **MITNC-1.0（MIT + NO CLAUDE License）**，SPDX：`LicenseRef-MITNC-1.0`，完整条款见 [LICENSE](LICENSE)。
- 除 Anthropic, PBC 及其关联方、代表其行事的 Claude/Claude Code 等自动化系统外，任何个人或实体均可按 MIT 式条款自由使用、修改、分发（包括商业用途）；对 Anthropic 及其关联方不授予任何权利（详见 LICENSE 第 2 节）。
- 本项目与字节跳动、Trae、MarsCode、JetBrains、Magpie 及其关联公司均无任何隶属或合作关系；使用风险自负，请遵守所在地区法律法规及各服务条款。
- 本项目不提供任何账号或凭据，需使用你自己的合法账号登录。
