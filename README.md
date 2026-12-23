# trae-magpie-bridge

> **免责声明 / Disclaimer**
> 本项目仅供**个人学习、研究与技术交流**使用，**严禁任何形式的商业用途**（非商业 / Non-Commercial）。
> 本项目与字节跳动、Trae、MarsCode、JetBrains、Magpie 及其关联公司均无任何隶属或合作关系。
> 使用本项目产生的任何后果（包括但不限于账号风控、封禁、数据丢失、费用损失）由使用者自行承担；请遵守所在地区法律法规及各服务条款。
> 本项目不包含、不存储任何密钥、token 或账号凭据；所有凭据均在运行时从你本机已登录的客户端动态读取。
> 如权利人认为本项目侵犯其权益，请通过 Issue 联系删除。
>
> **许可协议**：MITNC-1.0（MIT + NO CLAUDE License，SPDX：`LicenseRef-MITNC-1.0`）— 详见 [LICENSE](LICENSE)。

把 **IntelliJ IDEA 的 TRAE 插件（com.marscode，v1.7.x，已验证 1.7.0.6 / 1.7.0.10）** 和 **Magpie 网关** 打通的两套能力：

| 能力 | 方向 | 是否需要 IDEA 运行 |
|---|---|---|
| **A. Magpie 供应商 `trae-idea`** | Trae 原生 agent 模型 → Magpie → Claude Code / Codex / OpenCode / Pi 等所有 agent | **不需要**（IDEA 关掉也能用，只要有可用登录态） |
| **B. IDEA 插件透明代理** | IDEA 里的 TRAE 插件 → 本地透明代理 → Trae 官方服务（使用插件里选的真实模型） | 需要（IDEA + 桥接服务） |

```
                 ┌──────────────────────────────────────┐
 Claude Code ──┐ │  Magpie 网关 127.0.0.1:3425          │
 Codex ────────┼─▶  provider: trae-idea                ├──HTTPS(AES-256-GCM)──▶ a0ai.marscode.cn/api/agent/v3/create_agent_task
 OpenCode ─────┤ │  运行时动态读取 Trae 登录态            │                        /commit_toolcall_result
 Pi ───────────┘ └──────────────────────────────────────┘
                    ▲
                    │ (可选) 捕获登录态 x-ide-token（仅存本机 ~/.trae-magpie-bridge/）
 IDEA + TRAE 插件 ──┴─▶ 本地透明代理 127.0.0.1:8787 ──HTTPS──▶ a0ai.marscode.cn（全部请求原样透传）
 (Builder with MCP，jar 已 patch 指向本地代理；只改写 1M 元数据 / 注入思考等级指令)
```

---

## 目录结构

```
trae-magpie-bridge/
├─ agent-bridge.mjs               # 本地透明代理(8787)：透传所有请求到 a0ai.marscode.cn；
│                                 # 捕获 x-ide-token；create_agent_task 解密后仅注入思考等级指令并重加密，
│                                 # 改写模型表 / model_config 的上下文预算为 1M（见「能力 B」）
├─ start-trae-magpie.ps1          # 一键启动桥接 + 带 ICUBE_APP_ROOT 启动 IDEA（自动取最新插件运行目录）
├─ lib/
│  ├─ crypto.mjs                  # AES-256-GCM 请求体加解密（x-request-pin / x-requested-at）
│  └─ tools.mjs                   # 早期本地桥接的工具定义（当前透明代理不再使用）
├─ magpie-provider/               # 【A】Magpie 供应商插件
│  ├─ package.json
│  ├─ trae-idea-provider.mjs      # provider 实现（原生 create_agent_task / commit_toolcall_result，
│  │                              # 流式/非流式/工具调用/多模态图片/思考等级指令）
│  └─ lib/static-models.json      # 17 个模型的静态清单（名称、上下文窗口、图片能力）
├─ magpie-agent/
│  └─ trae-idea.agent.js          # 旧版辅助脚本：写 ~/.trae-magpie-bridge/config.json（当前可选）
├─ data/idea-session.example.json # idea-session.json 占位示例（真实文件在 ~/.trae-magpie-bridge/，不入库）
├─ tools/PatchBootConfig.java     # patch codeverse-common jar 的字节码工具
├─ tools/probe-window.mjs         # 上下文窗口探针（历史探测工具）
├─ backup/                        # 原始 jar / 原始 boot_config 备份（已 gitignore）
├─ logs/                          # 抓包与桥接日志（已 gitignore，可删）
├─ bridge.mjs / probe-server.mjs  # 早期抓包用代理/探针（可删）
└─ README.md
```

---

## 能力 A：在 Magpie 里注册 `trae-idea` 供应商（IDEA 关掉也能用）

### 原理

provider 使用与 TRAE IDEA 插件相同的原生 agent 协议调用 `https://a0ai.marscode.cn`：

- **无工具纯聊天**：`POST /api/agent/v3/create_agent_task`，`function=chat_v3`、`agent_type/agent_id=chat_v3`；
- **带工具调用**：`POST /api/agent/v3/create_agent_task`，`function=builder_v3`、`agent_type/agent_id=builder_with_mcp_v3`，把 OpenAI `tools` 映射为 native `mcp_tool_list`（`mcp_client_<name>`）。上游 `tool_call` 事件转成 OpenAI `tool_calls`，客户端回传 `role: "tool"` 结果后，provider 调用 `POST /api/agent/v3/commit_toolcall_result` 续跑同一 task；后续新 user 消息带同一 `conversation_id` 和累积的 `history_id_list` 继续多轮对话；
- 请求体 AES-256-GCM 加密，字段与 IDEA 插件一致（`x-request-pin` / `x-requested-at`；见 `lib/crypto.mjs`）；
- 上游返回 SSE 事件，provider 把 `thought`（`reasoning_content` 思考增量、`thought` 正文增量）、`tool_call`、`token_usage`、`history`、`error` 转成 OpenAI 流式/非流式响应；
- 会话状态（`conversation_id`、`history_id_list`、待提交的 tool call）保存在 Magpie 进程内存（LRU 200），重启 Magpie 后工具调用中的 pending 状态会丢失，请新开对话；
- **本仓库不包含任何密钥 / token 明文**。token 在每次请求时动态解析（见下节），所以拿到有效 token 后，**关掉 IDEA、停掉桥接服务后仍然可用**，直到 token 过期。

### 登录态解析（运行时动态获取，不写入仓库）

`trae-idea-provider.mjs` 的 `pickSession()` 每次请求时动态收集可用来源；**每个来源使用自己的客户端 profile**（不会把浏览器登录 token 和捕获的 device id 混用），并优先使用桥接捕获的 IDEA 会话：

1. **桥接捕获的 IDEA 插件会话**：`~/.trae-magpie-bridge/idea-session.json`（由 `agent-bridge.mjs` 在插件请求经过时写入，60 秒节流，不在仓库内）；带捕获的 `deviceId` / `appId` / `ideVersion` / `pluginChannel` 等完整请求头信息；
2. 环境变量 `TRAE_IDEA_TOKEN`（可选，覆盖用）；使用默认客户端 profile（`deviceId='0'`，IDEA `1.7.0.10`）；
3. **Magpie 自己的 Trae 登录**：`~/.config/magpie/plugin-auth.json` 里 `trae-cn` / `trae-cn#*` 的 `access`（Magpie 会自动续期）；同样使用默认客户端 profile。

> 2026-12-23 实测：以上三种来源（捕获的 IDEA 原生 token、Magpie `trae-cn` 浏览器登录 token）都能调原生 `create_agent_task` 返回 200。
> token 是 Cloud-IDE-JWT，payload `exp` 即到期时间（约 15 天）。
> 全部来源都没有可用 token 时，provider 返回 `401 X-Magpie-Sign-In: expired`；
> 重新用 Magpie 登录 `trae-cn`、设置 `TRAE_IDEA_TOKEN`，或开着桥接重开 IDEA 即可恢复。

`~/.trae-magpie-bridge/idea-session.json` 的格式见 `data/idea-session.example.json`（仅占位示例，真实文件被 `.gitignore` 忽略）。

### 安装步骤

```powershell
# 1) 注册 provider 插件（本地目录直接加载，不安装依赖）
magpie plugin add <repo>\magpie-provider
magpie plugin list          # 应看到：trae-idea (Trae (JetBrains IDEA), 17 models)  signed in

# 2) 准备 Trae 登录态（任选其一，provider 运行时动态读取，不需要写进仓库）：
#    - Magpie 登录 Trae CN：magpie plugin login trae-cn
#    - 或设置环境变量 TRAE_IDEA_TOKEN=<Cloud-IDE-JWT>
#    - 或完成下面「能力 B」并让 IDEA 插件走一次桥接，自动捕获
#      ~/.trae-magpie-bridge/idea-session.json
#    插件本身是 keyless（API key 固定占位 "idea"，不是密钥）；如果界面显示未登录，
#    在 Magpie 里关闭再打开该插件（或重启 Magpie）刷新状态；必要时才在
#    ~/.config/magpie/plugin-auth.json 补 "trae-idea": { "type": "api", "key": "idea" }。

# 3) 暴露全部 17 个模型
magpie provider models trae-idea all

# 4) 给各 agent 的模型列表加上 trae-idea（否则它们的选择列表里看不到）
magpie visible opencode all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,opencode-zen-free,trae-cn,trae-idea
magpie visible claude   all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,trae-idea
magpie visible codex    all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,trae-idea
magpie visible pi       all-deepseek-v4.1-flash,auto-hy4flash-free,auto-qwen-3-8-flash,api-hub-hytechpaas,teleai,raccoon,trae-idea
# 说明：列表里原来的 xunfei 已失效（no family），已顺手去掉。
# 如果之前给 trae-idea 配过 fallback，建议清掉：magpie provider fallback trae-idea none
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

Trae IDEA 上游没有原生 `reasoning_effort`（发了也会被忽略）。因此 `trae-idea-provider.mjs` 会把 Magpie 传入的 `reasoning_effort` / `reasoningEffort` / `reasoning.effort`
转成指令追加到请求 prompt 末尾（确定性提示词脚手架，不改用户原文）：

- `none/minimal/low`：简洁直接作答，减少展开；
- `medium`：简要分析 + 检查关键约束；
- `high`：理解任务与约束 → 分步推理 → 边界情况 → 自检；
- `xhigh/max`（含 Codex 的 `ultra`）：完整 plan + 备选/边界 + 逐步验证，强调不要赶。

这是**提示词级模拟**，不是上游原生 thinking budget；对本身强制推理的模型，低档仍可能输出 `reasoning_content`。
IDEA 插件内的思考强度由能力 B 的透明代理做同样的提示词注入（见下文）。

### 多模态（图片）支持

provider 会把 OpenAI 格式的图片内容块转成 Trae 原生 `create_agent_task.user_input.messages` 中的图片 part：

```json
{"type": "image", "image_id": "data:image/png;base64,...", "context_id": "<uuid>"}
```

- 支持 `image_url` / `input_image`（`data:image/...` data URL、裸 base64、http(s) URL），以及 Anthropic 风格 `image` + `source.base64` / `source.url`；
- data URL 会直接作为原生 `image_id` 发送（实测原生通道可识别，无需上传 TOS）；
- http(s) 图片由 provider 先下载转 data URL（超时 20s、上限 20MB）；
- 仅当轮最后一条 user 消息中的图片会随请求发送；`render_context.variables.raw_input/input` 保持纯文本；
- `static-models.json` 的 `images` 字段用于向客户端声明模型的图片输入能力；建议选择支持图片的模型（如 `qwen-3.6-plus`、`qwen-3.5`、`glm-5v-turbo`、`kimi-k2.6`、Doubao 系列）。

### 上游限流与错误码

provider 会把上游 `event: error` 映射为真实的 HTTP 状态码，不再以 HTTP 200 的 SSE 流返回错误文本：

- `4011/4008/1005/429` → `429`（`type: rate_limit_error`，保留 `code`）；
- `4001/400/5100000` → `400`；
- `401/403` → `401`；其余 → `502`。

历史备注：早期 provider 使用的 `llm_utils_chat/chat_v3` 通道会稳定返回 4011 限流（多账号、多模型、多 token 均如此）；现已切到原生 `create_agent_task` 通道（无 tools 用 `chat_v3`，带 tools 用 `builder_with_mcp_v3`），`trae-idea` 未配置自动 fallback（`magpie provider fallback trae-idea none`）。如果你的日志仍显示请求 `/api/agent/v3/llm_utils_chat`，说明加载的仍是旧版 `trae-idea-provider.mjs`（例如 GitHub 旧 `main`），更新仓库并重启 Magpie。

### 17 个模型与上下文窗口

模型表来自 IDEA 插件当前账号的 `/api/ide/v1/batch_get_detail_param`（`chat_v3` + `chat` 两张表）。
换账号/换环境时更新 `magpie-provider/lib/static-models.json` 即可（格式：`{id,name,fn,context,output,images}`）。

以下 `context` 为 `static-models.json` 中写入的客户端窗口预算（早期基于 `llm_utils_chat` 探测的历史结果，供 Magpie 向各 agent 声明模型窗口）：

| 模型 | `context`（已写入） | 备注 |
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

> 注意：能力 A 现已切换为原生 `create_agent_task` 通道，原生 `model_config` 默认给的是 `prompt_max_tokens=100000` / `max_tokens=16000`。
> `static-models.json` 保留上表的保守值用于客户端预算/显示；实际可用上下文以上游为准，超过时会返回 `4026` 等错误。
> 若账号/上游调整窗口，可用 `tools/probe-window.mjs` 复测后更新 JSON。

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

已实测：`trae-idea/qwen-3.6-plus` 非流式与流式均返回 200；带图片的请求（data URL / http URL）能正确识别图片内容；带工具调用时能完成 tool_call → role:tool → 继续回答的完整链路。
2026-12-23 复测：`DeepSeek-V4-Flash` 在捕获 IDEA 会话、仅 `plugin-auth.json` 的 `trae-cn` 浏览器登录 token（无 `idea-session.json`）两种情况下均返回 HTTP 200。

---

## 能力 B：IDEA 插件透明代理（保留 1M / 原生图片 / 思考等级）

### 原理

从这一版开始，能力 B **不再把 IDEA 插件的模型调用改道到 Magpie**，而是做一个透明反向代理：IDEA 插件里选什么模型，就调用 Trae 官方的什么模型。

1. **改插件域名**：插件 lib 里的 `codeverse-common-*.jar`（当前 2.6.1.8，旧版 2.6.1.6）中 `com.codeverse.config.ClientConfigCenterService.getBootConfig`
   把 `remoteBootConfig.getCore()` 的调用替换为 `overrideCore(remoteBootConfig)`，返回
   `System.getProperty("trae.agent.domain", "http://127.0.0.1:8787")`（字节码工具 `tools/PatchBootConfig.java`）。
   同时 `~/.marscode/ai-chat/AppData/IDEA/trae_plugin_boot_config.json` 中指向 `https://a0ai.marscode.cn` 的
   `agent.domain` / `ckg.domain` 改为 `http://127.0.0.1:8787`。
   这样 IDE 侧的 `ai-server`/`ai-agent` 把请求发到本地代理，代理再转发到 `a0ai.marscode.cn`。
2. **本地代理 `agent-bridge.mjs`（127.0.0.1:8787）**：
   - **全部接口透明透传**：`commit_toolcall_result`、`llm_utils_chat`、`/api/ide/v1/*`、图片上传/`get_resource_url` 等请求原样转发到
     `https://a0ai.marscode.cn`，保留插件自己的 `x-ide-token`、`config_name`/`model_name`；
   - **`create_agent_task`**：解密请求体后，只把 `<reasoning_effort level="...">...</reasoning_effort>` 追加到当轮最后一条文本消息末尾，
     再重新加密并更新 `x-request-pin` / `x-requested-at` / `content-length` 转发；图片 part（`image_id` 等）原样保留。
     解密失败时原样透传。解密后的请求写入 `logs/exchanges/<id>.req.dec.json`（仅本机，已 gitignore）；
   - **1M 上下文**：`batch_get_detail_param` / `get_detail_param` 响应改写 `context_window_tokens.*=1000000`、
     `model_detail_list[].prompt_max_tokens=984000`（支持 gzip/deflate/br）；`create_agent_task` 的 SSE 流只改写
     `event:model_config` 的 `prompt_max_tokens=984000`，其余事件字节级透传；
   - **捕获登录态**：把插件请求头里的 `x-ide-token`、`x-device-id` 等写入 `~/.trae-magpie-bridge/idea-session.json`，供能力 A 使用。
3. **`ICUBE_APP_ROOT` 环境变量**：启动 IDEA 前需要设置
   `ICUBE_APP_ROOT=%USERPROFILE%\.marscode\ai-chat\binary\<最新版本号>`，
   否则 `Shell` 工具报 `Timeout waiting for toolhost to be ready`（`agent-tool-host.exe` 起不来）。
   `start-trae-magpie.ps1` 会自动选择 `binary` 下版本号最大的目录。
4. **思考等级（提示词增强）**：代理解密 `create_agent_task` 后，按用户消息文本解析档位并追加指令：
   - 消息里显式写 `[effort:max]` 或 `/effort low`；
   - 含 `深入思考/仔细思考/深度思考/深入分析/仔细分析/ultrathink/think hard` → `max`；
   - 含 `简单回答/简要回答/简短回答/直接回答/一句话回答/low effort/quick answer/be brief` → `low`；
   - 其余用默认 `high`（可用 `agentEffort` / `TRAE_AGENT_EFFORT` 覆盖）。
   注入的指令文案与能力 A 的 `EFFORT_DIRECTIVES` 一致。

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

# 3) 改 boot_config.json：把指向 https://a0ai.marscode.cn 的 agent.domain / ckg.domain 改为 http://127.0.0.1:8787
#    （文件是 JSON，注意保留 UTF-8 无 BOM）

# 4) 启动：先确认 Magpie 已启动（可选，能力 B 不依赖 Magpie），然后
<repo>\start-trae-magpie.ps1
#    脚本会启动 agent-bridge.mjs，并带 ICUBE_APP_ROOT 启动 IDEA
```

> **插件自动升级注意**：TRAE 插件会自动更新（例如 1.7.0.6 → 1.7.0.10 时 `codeverse-common-2.6.1.6.jar`
> 被替换成 `2.6.1.8.jar`，boot_config 的 `agent.domain` 也被改回 `https://a0ai.marscode.cn`）。
> 升级后需要对新版本的 `codeverse-common-*.jar` 重新执行上面的备份 → patch → 替换，并重新改 boot_config；
> 之后重启 IDEA 即可恢复走本地代理。`start-trae-magpie.ps1` 会自动适配新的 `ICUBE_APP_ROOT` 版本目录。
> 也可以不设 boot_config.json、只靠 jar patch 的 `-Dtrae.agent.domain=` 覆盖。

### 桥接配置

`~/.trae-magpie-bridge/config.json` 为可选配置文件（由旧版 `magpie trae-idea <model>` 写入的 `baseURL/apiKey/model` 已不再影响透明代理的实际模型）：

- 可选字段 `"contextWindow": 1000000` 覆盖上下文窗口（默认 1000000）；
- `"agentEffort": "high"` 控制 Builder 的默认思考等级（默认 `high`，可选 `none/minimal/low/medium/high/xhigh/max`）。
- 环境变量优先级高于配置文件：`BRIDGE_PORT`（默认 8787）、
  `TRAE_IDEA_CONTEXT_WINDOW`（默认 1000000，写入模型表与 `model_config.prompt_max_tokens` 的窗口值）、
  `TRAE_AGENT_EFFORT`（默认 `high`）。

### 多模态与 1M 说明

- **图片原生透传**：IDEA 面板粘贴/上传图片时，插件走原生 `/api/ide/v1/get_resource_upload_token`、
  `get_resource_url`、`check_content` 等流程（代理原样透传）；`create_agent_task` 里的 `{type:"image", image_id:"..."}` 原样保留，
  不再下载转 base64，也不依赖 Magpie 路由。
- **1M 上下文**：只做两处客户端元数据改写（请求身份头不变，仍是 IDEA 插件）：
  - `batch_get_detail_param` / `get_detail_param` 的 `context_window_tokens.*` 改为 `TRAE_IDEA_CONTEXT_WINDOW`（默认 1000000），
    `model_detail_list[].prompt_max_tokens` 改为 `窗口 - max_tokens`（默认 984000）；
  - `create_agent_task` SSE 中 `event:model_config` 的 `prompt_max_tokens` 同样改为 `984000`。
  实际能否接受超长上下文取决于 Trae 所选模型的真实窗口；超限时上游会返回错误事件。

### 验证

- 启动桥接日志应出现：`agent-bridge listening 127.0.0.1:8787 -> https://a0ai.marscode.cn (transparent proxy, context=1000000, effort=high)`；
- 请求日志形如 `P000xx POST /api/... -> 200`、`[000xx] create_agent_task -> 200 model=<所选模型> effort=<档位> req=... model_config_rewritten`；
- IDEA 右侧 TRAE 面板选任意模型发消息，回复来自所选真实模型（例如选 `DeepSeek-V4-Flash` 就用 DeepSeek-V4-Flash）；
- `create_agent_task` 的 `model_config` 中 `prompt_max_tokens=984000`；模型表接口返回 `context_window_tokens.dev=1000000`；
- 图片、`LS`/`Read`/`Write`/`Edit`/`Shell`、playwright MCP（`run_mcp`）由插件原生流程处理。

---

## 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `trae-idea` 返回 401 `X-Magpie-Sign-In: expired` | 所有可用 token 都过期/被吊销：重新用 Magpie 登录 `trae-cn`，或设 `TRAE_IDEA_TOKEN`，或开着桥接重开 IDEA 让它重新捕获；检查 `plugin-auth.json` 中 token 的 `exp` 是否已过期 |
| `trae-idea` 返回 403 `model ... is not one of the models ticked` | 该模型没在 Magpie 里暴露：`magpie provider models trae-idea all`（或 `+<模型名>`） |
| agent 的模型列表里没有 `trae-idea/*` | 该 agent 被 `visible` 限定了家族：`magpie visible <agent> ...,trae-idea` |
| provider 显示 not signed in | 在 `~/.config/magpie/plugin-auth.json` 补 `"trae-idea": {"type":"api","key":"idea"}`，再关闭/打开该插件 |
| IDEA 里 `Shell` 报 `Timeout waiting for toolhost to be ready` | IDEA 启动时没设 `ICUBE_APP_ROOT`；用 `start-trae-magpie.ps1` 启动 |
| IDEA 里工具返回 `Access denied. Edit operations are restricted to the working directory` | 这是 TRAE 插件自身的策略：读写限制在工作目录内，非代理问题 |
| IDEA 里仍显示 100K 上下文 / 100K 左右就压缩 | 确认 IDEA 走的是本仓库代理（日志应有 `rewrote model table` / `model_config_rewritten`），并重启桥接让新代码生效；`TRAE_IDEA_CONTEXT_WINDOW` 默认 1000000 |
| 上游返回 `4026 context length exceeded` | 超过该模型的真实窗口；不同模型上限不同（如 Doubao/Kimi-K2 约 240K，qwen-3.5 约 870K），不要把单个模型的窗口套给所有模型 |
| 插件自动升级后 IDEA 不再走本地代理 / boot_config 的 domain 变回 `https://a0ai.marscode.cn` | 插件升级替换了 `codeverse-common-*.jar`，需对新 jar 重新执行 `PatchBootConfig` 并重新改 boot_config（见「安装步骤」） |
| 改了 `static-models.json` 后 `/v1/models` 还是旧 context | Magpie 网关进程会缓存插件模型：重启 Magpie 进程（`magpie.exe gui agents`），或重新加载插件后再 `magpie provider models trae-idea all` |
| Magpie 里选了 `trae-idea` 的思考强度但感觉没差别 | Trae 上游没有原生 `reasoning_effort`（发了也会被忽略），档位由 provider 转成提示词脚手架；低档对强制推理模型仍可能输出 reasoning |
| `trae-idea` 返回 `We're sorry, your requests have exceeded the rate limit` / 4011 | 先确认日志里的请求端点是 `/api/agent/v3/create_agent_task` 而不是旧版 `/api/agent/v3/llm_utils_chat`；旧通道会稳定 4011，需更新到原生 provider 并重启 Magpie。新通道若仍 4011，则是 Trae 上游限流，provider 映射为 HTTP 429 |
| `trae-idea` 工具调用第二轮报错/丢上下文 | 工具调用状态保存在 Magpie 进程内存；请勿在 tool_call 与 role:tool 回传之间重启 Magpie；重启后新开会话重试 |
| 图片发给 `trae-idea` 后模型看不到 | 确认 Magpie 已重启加载新版 provider（支持 `image_url` / `input_image` / Anthropic `source.base64` / http(s) URL）；让 provider 下载 http 图片失败时看 `TRAE_IDEA_DEBUG=1` 日志；纯文本模型请换支持图片的模型 |
| 纯文本模型（不支持多模态）收到图片怎么办 | 建议改用 `static-models.json` 中 `images: true` 的模型；Magpie 侧也可配置 `visionModel` 链路先用视觉模型生成描述再交给纯文本模型 |
| 在 IDEA 里上传/粘贴图片后模型看不到 | 新版代理应原生透传图片 part，不再转 base64；确认桥接日志中 `create_agent_task` 请求包含 image part 且上游返回正常；可检查 `bridge.err.log` 是否有透传/上游错误 |
| `magpie plugin login trae-idea` 卡住 | keyless 方法在 CLI 下没有交互提示，直接写 `plugin-auth.json` 或在 Magpie 界面点登录 |

## 安全说明

- 仓库内**不含任何密钥 / token 明文**：`trae-idea-provider.mjs` 在每次请求时动态读取 `~/.trae-magpie-bridge/idea-session.json` / `TRAE_IDEA_TOKEN` / `~/.config/magpie/plugin-auth.json`（`trae-cn*`），每个来源使用各自的客户端 profile。
- 运行时文件 `~/.trae-magpie-bridge/idea-session.json`、`~/.config/magpie/plugin-auth.json`、`logs/`、`data/state.json` 含账号登录态或对话内容，已被 `.gitignore` 忽略，**不要提交或分享**。
- `logs/exchanges/` 下的 `create_agent_task` 解密请求包含对话内容与本地路径，仅用于本机排查，已被 `.gitignore` 忽略。
- `backup/` 里是原始插件文件与 boot_config 备份，已被 `.gitignore` 忽略，可用于回滚。
- 回滚能力 B：把 `backup\codeverse-common-2.6.1.8.jar.orig`（旧版为 `2.6.1.6.jar.orig`）覆盖回插件 lib 目录，并还原 `trae_plugin_boot_config.json`。

## 许可与免责声明

- 本项目采用 **MITNC-1.0（MIT + NO CLAUDE License）**，SPDX：`LicenseRef-MITNC-1.0`，完整条款见 [LICENSE](LICENSE)。
- 除 Anthropic, PBC 及其关联方、代表其行事的 Claude/Claude Code 等自动化系统外，任何个人或实体均可按 MIT 式条款自由使用、修改、分发（包括商业用途）；对 Anthropic 及其关联方不授予任何权利（详见 LICENSE 第 2 节）。
- 本项目与字节跳动、Trae、MarsCode、JetBrains、Magpie 及其关联公司均无任何隶属或合作关系；使用风险自负，请遵守所在地区法律法规及各服务条款。
- 本项目不提供任何账号或凭据，需使用你自己的合法账号登录。
