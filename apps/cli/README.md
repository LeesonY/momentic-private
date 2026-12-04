# LocalQA CI CLI (T11)

Requires Node.js 24+ and a running LocalQA API. The CLI uses project-scoped
API keys; it never asks for a password on the command line and never prints a
token. API keys can only access the explicitly allowlisted endpoints.

## Create a project-scoped key

With an authorized operator/owner browser session, call:

`POST /api/v1/projects/<projectId>/api-keys`

```json
{
  "name": "pipeline-read-run",
  "scope": ["runs:create", "runs:read", "reports:read", "runs:cancel"],
  "expiresAt": null
}
```

The response contains `token` **only once**. Put it in your CI secret manager
and configure the runner with `LOCALQA_API_TOKEN`, or with
`LOCALQA_API_TOKEN_FILE` pointing to an absolute, regular, non-symlink secret
file readable only by the runner UID (0400/0600 on Linux). Configure
`LOCALQA_API_BASE_URL` as an HTTPS endpoint (HTTP is allowed for localhost
only). Do not paste a token into CLI flags, build logs or a repository.

## Usage

```sh
node apps/cli/localqa.mjs smoke --project "$PROJECT_ID" --url "https://test.example.com" --wait --json
node apps/cli/localqa.mjs run --project "$PROJECT_ID" --cases "$APPROVED_VERSION_ID" --environment "$ENV_ID" --wait
node apps/cli/localqa.mjs status --run "$RUN_ID"
node apps/cli/localqa.mjs status --run "$RUN_ID" --gate
node apps/cli/localqa.mjs stop --run "$RUN_ID"
node apps/cli/localqa.mjs report --run "$RUN_ID" --output result.json --gate
```

`smoke` starts a new smoke run; `run` starts a regression from immutable
approved saved-case version IDs. `--wait` polls and applies the strict gate,
with a 10-minute default or `--timeout 900` (seconds). `--json` emits the
full returned payload; otherwise the wait/report output is a compact summary.
Report files are new files created with restricted permissions; overwriting
an existing report is refused.

Exit codes for a gated report: `0` = all selected cases passed with complete
evidence and no coverage or warning gaps; `1` = a verified case-level issue;
`2` = configuration/transport failure, missing coverage/evidence, timeout,
inconclusive or incomplete run; `130` = interrupted by the user. Plain
`status` only queries status; use `--gate` for a CI decision. The CI
runner should preserve the CLI process exit code.

Keys may be revoked through
`POST /api/v1/api-keys/<keyId>/revoke` using an authorized browser session.
Key use rechecks project membership and the creator's current permissions.

## Limitations

The T11 scheduler (cron, timezone, catch-up, overlap and occurrences) is a
separate workstream and is **not yet available**. CI API keys do not grant
SSE, artifact-download or ordinary management access. This CLI returns report
JSON and can persist it but does not currently download artifact binaries.

---

## 给编码代理用的 MCP 服务（`localqa-mcp.mjs`）

`apps/cli/localqa-mcp.mjs` 是一个零依赖的单文件 Node.js 24+ ESM 标准输入输出（stdio）MCP 服务（协议版本 `2025-06-18`），供 Claude Code、Codex 等编码代理直接发起测试会话、等待结果、查看精简报告、回答主 AI 提问以及针对单条问题发起复测。

### 1. 在「成员与运维」创建 API 密钥并保存到 `0600` 文件

1. 使用项目所有者/管理员账号打开 LocalQA 前端，进入 **「成员与运维」** 页面。
2. 在 **API 密钥管理** 区域点击新建，可直接选择 **「给编码代理用」** 预设（或手动勾选以下全部 6 个权限范围）：
   - `runs:create`（新建会话与单条复测）
   - `runs:read`（查看会话状态）
   - `reports:read`（读取会话报告）
   - `runs:cancel`（停止会话）
   - `findings:read`（读取项目问题列表、问题详情与复测记录）
   - `runs:respond`（查看并回答提问、向运行中会话发消息）
3. 新建成功后，弹窗中的 `token` **只显示这一次**。请将其保存到仅当前用户可读写的本地密钥文件（权限必须为 `0600` 或 `0400`，必须是绝对路径普通文件且不能是符号链接），切勿写入代码仓库或日志：

```sh
mkdir -p ~/.config/localqa
umask 077
printf '%s\n' 'lqa_替换为刚生成的密钥' > ~/.config/localqa/api-token
chmod 0600 ~/.config/localqa/api-token
```

### 2. 环境变量说明

| 环境变量                     | 是否必填 | 说明                                                                                                                                                                                            |
| ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOCALQA_API_BASE_URL`       | 必填     | LocalQA API 地址。默认仅允许 `https://` 或本机 `http://localhost` / `127.0.0.1` / `[::1]`                                                                                                       |
| `LOCALQA_ALLOW_PRIVATE_HTTP` | 按需     | 设为 `1` 时，额外允许私有网段（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）使用 `http://`。例如连接内网测试环境 `http://192.168.111.66:8390` 时**必须设置 `LOCALQA_ALLOW_PRIVATE_HTTP=1`** |
| `LOCALQA_PROJECT_ID`         | 必填     | 目标项目的 UUID                                                                                                                                                                                 |
| `LOCALQA_API_TOKEN_FILE`     | 二选一   | 存放 API 密钥的绝对路径（推荐，权限 `0600`），与 `LOCALQA_API_TOKEN` 互斥                                                                                                                       |
| `LOCALQA_API_TOKEN`          | 二选一   | 直接传入 API 密钥字符串，与 `LOCALQA_API_TOKEN_FILE` 互斥                                                                                                                                       |
| `LOCALQA_DEFAULT_TARGET_URL` | 可选     | `start_session` 未显式传 `targetUrl` 时的默认被测地址                                                                                                                                           |
| `LOCALQA_ENVIRONMENT_ID`     | 可选     | 默认测试环境 UUID（当 `allowBusinessOps=true` 时必须通过参数或此变量提供）                                                                                                                      |
| `LOCALQA_AUTH_PROFILE_ID`    | 可选     | 默认登录认证配置 UUID                                                                                                                                                                           |
| `LOCALQA_WEB_URL`            | 可选     | 用于拼接工作台链接 `${webUrl}/#/workbench?runId=...`，默认取 `LOCALQA_API_BASE_URL` 去掉末尾 `/api/v1` 后的地址                                                                                 |

### 3. Claude Code 配置示例（`claude mcp add`）

以连接内网 `http://192.168.111.66:8390` 为例（注意需开启 `LOCALQA_ALLOW_PRIVATE_HTTP=1`）：

```sh
claude mcp add localqa \
  -e LOCALQA_API_BASE_URL="http://192.168.111.66:8390" \
  -e LOCALQA_ALLOW_PRIVATE_HTTP="1" \
  -e LOCALQA_PROJECT_ID="你的项目UUID" \
  -e LOCALQA_API_TOKEN_FILE="$HOME/.config/localqa/api-token" \
  -e LOCALQA_ENVIRONMENT_ID="可选-默认测试环境UUID" \
  -e LOCALQA_AUTH_PROFILE_ID="可选-默认认证配置UUID" \
  -- node /Users/dcp/Documents/公司/momentic/apps/cli/localqa-mcp.mjs
```

### 4. Codex 配置示例（`~/.codex/config.toml`）

在 `~/.codex/config.toml` 中添加 `mcp_servers.localqa`：

```toml
[mcp_servers.localqa]
command = "node"
args = ["/Users/dcp/Documents/公司/momentic/apps/cli/localqa-mcp.mjs"]

[mcp_servers.localqa.env]
LOCALQA_API_BASE_URL = "http://192.168.111.66:8390"
LOCALQA_ALLOW_PRIVATE_HTTP = "1"
LOCALQA_PROJECT_ID = "你的项目UUID"
LOCALQA_API_TOKEN_FILE = "/Users/你的用户名/.config/localqa/api-token"
# 可选默认值：
# LOCALQA_DEFAULT_TARGET_URL = "https://your-app.example.com"
# LOCALQA_ENVIRONMENT_ID = "你的测试环境UUID"
# LOCALQA_AUTH_PROFILE_ID = "你的认证配置UUID"
```

### 5. 提供的 MCP 工具一览

- **只读工具**（`readOnlyHint: true`）：
  - `get_session`：查看会话状态、阶段、标题、用例/问题统计及待回答提问
  - `wait_session`：每 15 秒轮询，直到会话结束、出现待回答提问或超时（默认 300 秒，最大 900 秒）
  - `get_report`：获取精简文本报告（控制在 8000 字以内，含用例结论、问题详情与禅道号、覆盖缺口、测试假设、复测结果）
  - `list_findings`：按状态（`needs_review` / `open` / `fixed` / `dismissed` / `all`）列出项目问题
  - `get_finding`：查看单条问题完整详情与历次复测记录
- **变更/执行工具**（`destructiveHint: false`、`openWorldHint: true`）：
  - `start_session`：新建测试会话并返回 `runId` 与工作台网页链接
  - `retest_finding`：沿用原环境与认证配置发起单条问题复测
  - `answer_question`：回答主 AI 提出的待处理提问
  - `send_message`：向运行中的会话补充说明消息
  - `cancel_session`：停止指定测试会话
