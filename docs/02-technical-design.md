# 技术设计说明书

版本 1.0；目标为多用户内网 Linux 平台。实现选型属于 LocalQA，不能当作 Momentic 服务端实情。

## 1. 部署和模块架构

```mermaid
flowchart LR
  U[浏览器用户] --> P[同源 HTTPS 入口]
  P --> W[React Web UI]
  P --> A[API / 权限 / 模型网关 / 证据服务]
  A <--> DB[(PostgreSQL)]
  A --> F[内网证据卷]
  O[协调与任务恢复服务] <--> DB
  E[Worker 池] <--> A
  E --> B[隔离 Chromium]
  B --> T[获准被测网址]
  A --> M[已配置的外部或内部模型 API]
  A --> S[SSE 持久事件]
  S --> U
```

生产默认单 Linux 主机 Compose，包含入口、web、api、orchestrator、worker、postgres。Worker 可增加副本，但同一运行和不同角色共同受配额约束。数据库与证据卷必须持久化；浏览器 scratch 为可丢弃材料。初期不引入 Kubernetes、外部任务 SaaS 或外部账号服务。

| 部分 | 实现基线 |
| --- | --- |
| 语言和运行时 | TypeScript strict，Node 24 LTS，pnpm workspace |
| 前端 | React 19 稳定发行版、Vite、路由、Radix 组件；状态来自 API/SSE |
| API | Node 内置 `node:http` + 自有 Router（`apps/api/src/router.ts`），契约 JSON Schema 由 Ajv 校验，统一错误和权限；设计期候选 Fastify 5/Zod 4 未采用 |
| 数据访问 | PostgreSQL 18、pg、显式 SQL migration 和 repository；SQL 映射不直接暴露给 UI |
| 任务 | PostgreSQL jobs、条件更新、租约、心跳、fencing；NOTIFY + 轮询唤醒 |
| 执行 | Playwright 基线 1.63.0 与对应 `v1.63.0-noble` 镜像，包/浏览器版本一致 |
| 模型 | 自有 ModelPort，自研 OpenAI 兼容与 Anthropic 适配器（`packages/model-gateway/src`）；不同提供方参数在 adapter 内处理；设计期候选 AI SDK 7 未采用 |
| 证据 | 截图、步骤事件、console/network、Playwright trace、rrweb；ArtifactStore 抽象 |

确切 patch、镜像 digest、系统字体和模型兼容表由 M0 固定到 lockfile/部署清单。不能仅因为 Momentic 依赖某个包就直接采用其全部默认配置。

## 2. 代码边界与职责

当前实际目录（相对设计期建议：编排器实现为 `packages/orchestrator`，另有命令行 `apps/cli`）：

```text
apps/web                 页面、交互、生成的 API client、SSE 状态投影
apps/api                 HTTP、RBAC、配置、运行命令、内部服务入口
apps/worker              task runner、浏览器生命周期、取消和结果提交
apps/cli                 CI/命令行入口：API Key 发起运行、等待并按报告给出退出码
packages/contracts      从 docs/contracts 生成/映射的类型、验证器、错误码
packages/domain         状态机、预算、oracle、去重、统计与策略
packages/browser        Playwright adapter、snapshot、目标解析、记录器
packages/agents         planner/explorer/executor/reproducer，版本化提示模板
packages/orchestrator   阶段推进、配额、租约与任务恢复、认证执行、回归编译、最终报告
packages/model-gateway  provider adapters、能力表、用量、超时、脱敏
packages/storage        repository、migration、ArtifactStore、SecretVault
packages/test-fixture   受控测试网站、种子数据、已知故障与审计查询
deploy                  Compose、镜像、代理、备份、运维说明
```

UI 不直接连接模型、数据库、Worker 或裸证据目录。Worker 不直接解密全局密钥，也不读取其他项目数据。租约领取及权威状态写入由内部 API/协调服务执行；浏览器操作与模型输出不能绕过领域策略。

当前实现偏差：Worker 仍直接持有数据库连接与 KEK，并使用进程内 Coordinator，尚未切换为内部 HTTP 身份边界（见 `deploy/README.md` 开头说明）；生产上线前须完成该隔离改造。

## 3. 运行状态、阶段和角色

`Run.status`：draft、queued、running、awaiting_input、cancelling、completed、cancelled、failed。

`Run.phase`：preflight、auth、explore、plan、execute、reproduce、finalize。

典型链路：queued→running/preflight→auth→explore→plan→execute→reproduce→finalize→completed。会话管理的 smoke 运行跳过运行级 auth 任务，每个执行/复现任务在自己的浏览器里登录；回归运行和非会话 smoke 运行仍保留运行级登录。阶段可以因无认证、无问题而跳过。awaiting_input 保存 previousPhase 和具体 InputRequest；到期恢复为受阻/部分结果，而非无限等待。P0 不提供任意浏览器检查点的“暂停后原样恢复”。

角色是受限任务，而不是允许自由启动进程的通用编程代理：

| 角色 | 输入 | 允许产出/职责 |
| --- | --- | --- |
| coordinator | URL、环境/知识/策略快照、预算 | 推进阶段、汇总，不直接任意点击页面 |
| explorer | 获准入口、图谱、剩余预算 | 非提交式探索、控件记录、候选流程；不确认 Bug |
| planner | 探索结果和可信预期 | 冻结用例版本、确定 criterion ID 和来源；由 coordinator 调用 |
| executor | 一条不可变用例、认证配置引用 | 通过工具执行，最后提交本条用例的报告（结论、已验证项、缺口、缺陷描述），报告即 verdict |
| reproducer | 疑似问题、相同 criteria、等价准备 | 全新 context 从头复现并提交复现报告；不能削弱原预期来确认或消除问题 |
| finalizer | 事实数据、证据状态、清理账本 | 确定性计算统计、生成报告、列出缺口；模型摘要为可选附加 |

终态 completed 表示调度结束且产出了可用的测试进展，不表示测试通过；failed 表示运行没有任何测试进展（见下方判定）；cancelled 表示用户取消。`completion` 为 complete/partial/none；`terminationReason` 独立记录 normal/budget_limit/input_timeout/user_cancel/worker_failure/model_failure/setup_failure。清理失败和证据缺失作为报告警告及 cleanupStatus 记录，不能隐藏。

complete 表示正常结束且计划已全部尝试并收尾，不等于全部条件判定成功；预算/取消/等待超限、模型或执行器故障造成未完成为 partial；尚未尝试或入口完全不可达为 none。

收尾判定由 `Coordinator.finalize` 与会话的 `SessionAgent.finishRun` 共用 `packages/orchestrator/src/run-outcome.ts` 的规则。“进展”指至少一条用例有执行尝试；会话运行另把已探索页面和保留的缺陷算作进展。

| terminationReason | 有进展 | 零进展 |
| --- | --- | --- |
| normal | 有用例执行尝试：completed，计划全部尝试为 complete，否则 partial；只有可达探索页或缺陷：completed/none | 会话运行（仅规划、因权限提问结束的除外）改判 setup_failure；其他为 completed/none |
| setup_failure | 有用例执行尝试：completed/partial | 无用例执行尝试：failed/none（预检或登录失败、入口不可达，或会话没有执行用例、没有低于 400 的探索页面、没有缺陷） |
| model_failure | completed/partial（只有探索页或缺陷时也记 partial） | failed/none |
| worker_failure | completed/partial（同上） | failed/none |
| budget_limit、input_timeout | 有用例执行尝试：completed/partial | completed/none |
| user_cancel | cancelled | cancelled |

补充（零用例多页探索收尾复核）：对非 `plan` 意图的会话，若尚无任何用例、也没有进行中的任务或待结算写入，主 AI 返回 `action=finish` 时平台先判断是否复核。用户明确要求“只探索不生成/执行用例”、复测/复现运行（`taskIntent=reproduce` 或点名复测缺陷）、因冻结权限提问结束，或本会话已向用户提问（clarification）过的，不复核，按原规则收尾。其余会话若已探索到可达页面（响应低于 400 或无状态码），其中有表单、按钮、输入控件或可交互导航（标签页、菜单项或尚未探索的同源链接），且用例预算与规划轮次仍有余量，则不直接收尾，而是附带已探索页面的可测控件摘要（`sessionState.zeroCaseFinishReview`）要求复核一次；每个会话至多复核一次，之后再返回零用例的 `action=finish` 即放行。放行后（含可达页面没有可测控件、或预算/轮次已用尽而未复核的情况）终态按上表保持 `completed/normal/none`（不复用表示入口不可达或登录/预检失败的 `setup_failure`），并在 `coverageGaps`（及无模型总结时的兜底摘要）写明“已探索 N 个页面但未生成可执行用例”、放行原因与规划器给出的理由，不视为通过。

补充（探索连续失败止损）：会话按“地址 + 是否登录”统计已结束的探索任务（只看 succeeded/failed，跳过中断和取消）。同一目标连续 2 次（`EXPLORE_FAILURE_STOP_LIMIT`）以相同原因码失败且没有取得任何页面时，本会话不再派发它：规划审阅把它从 `exploreTargets` / `signedOutExploreTargets` 中去掉，并在 `coverageGaps` 写“探索已止损：”及地址、原因码和次数；规划上下文附 `exploreStopLoss` 列表。原因码依次取任务的登录失败码（共享浏览器崩溃和 052 凭据熔断目前都报 AUTH_FAILED）、失败码、浏览器失败码，都没有时记 NO_OBSERVATION。取得页面即清零，换了原因重新计数；MODEL_TIMEOUT、SERVICE_UNAVAILABLE、RATE_LIMITED（含账号占用排队）由平台有限重试，既不计数也不清零。此时若会话没有用例、没有任何页面观察（含登录页快照）、没有进行中的任务或待结算写入，就不再调用规划器，直接收尾，并在 `coverageGaps` 写明“探索止损收尾”及各目标的地址、原因码、连续次数和最近原因；规划器在这种会话里仍只提出被止损的目标时同样直接收尾，不走 EMPTY_DISPATCH 的“再规划一次”。有新的用户消息，或本会话有确认的凭据被拒（`signIn.failed>0`）且没有成功登录时，仍交给规划器（后者可按原规则询问账号）。收尾终态按上表，零进展仍为 setup_failure。规划上下文的 `signIn` 另有 `blockedNonCredential`（因账号以外原因结束登录的任务数，不含上述暂时故障和凭据被拒）与 `lastNonCredentialFailure`（最近一次的原因码和说明），只供规划器了解情况，不放宽“只有 `signIn.failed>0` 且本会话没有成功登录时才可询问账号”的规则。同一探索或暂时性登录失败的缺口按任务总数记为“…（×N）”，不再合并成一条。

worker_failure 只记录未恢复的执行器中断。任务中断后运行先记 worker_failure；之后每接受一个任务结果（本地恢复任务自己的结果除外）以及收尾时，都会重新判定。下列条件同时满足时，运行清除 worker_failure，并按 normal 继续或收尾，零进展时仍适用 setup_failure 规则：
- 没有待决的本地恢复任务，也没有中断用例待决的执行任务；
- 每条中断的用例都有最终有效裁决，且该裁决不是 WORKER_INTERRUPTED、不是本地恢复任务写的；
- 中断任务没有结果未知或未结的业务写；
- 中断的预检/登录已有后续成功；中断的结案任务已被最新一次成功的结案替代；中断的规划已被同轮或更高轮的成功规划替代；
- 中断的探索已对同一入口重新探索成功，或者已被后续轮次规划审阅、该轮规划成功并且此后派出的探索或用例执行成功（非会话运行：之后有探索成功）。

只被审阅、之后没有成功工作的探索中断仍记为 worker_failure，不能因此把“入口不可达”的 setup_failure 套到只是执行器崩溃的运行上。

仅当整个运行没有可继续任务、必须等人输入时置 awaiting_input；某个子任务等待而其他任务仍执行时，Run 保持 running，等待的 InputRequest 单独展示。active 预算不能因一个子任务等待而停止统计其他角色工作。

## 4. 从 URL 到用例的流程

1. 解析 URL，拒绝 userinfo、非 HTTP(S) 与受保护地址；保留有效 path/query。含敏感 query 的原始值加密保存，DTO/日志使用脱敏 URL。
2. 冻结项目、环境、知识、模型和策略版本，绑定认证配置，确定允许 origins、初始路径及配额；回归运行仍冻结认证版本。配置被删除/撤销时不能退回匿名无限范围。
3. 预检 DNS/连接/TLS/页面内容和模型能力；区分认证、基础设施错误与功能异常。
4. Explorer 在 maxPages/maxDepth/maxActions 内建立页面/控件图谱。URL 与结构指纹去重，避免返回/分页循环；任何新 origin 均重新校验。
5. Planner 生成至多 maxCases 条用例，并检查每条预期来源、策略、可执行性与去重条件。

新自动探索运行按 Momentic Mo 的方式进行：Session agent（主 AI）负责覆盖规划、写用例（前置条件、步骤、验收标准）、派发探索与执行任务、读取各代理的报告，再决定补测、向用户提问或收尾，整体受运行预算限制。验收标准由主 AI 编写；引用用户需求或项目知识的要注明来源，引用核对不上的标记为 inferred，不再整份拒绝。每条用例由执行代理在自己的浏览器里先登录，再在同一 context 中完成，并提交报告作为结论（passed / issue_found / blocked，附已验证项和缺口）；复现代理同样在自己的全新浏览器里独立登录。登录失败只把该用例/复现工作判为 blocked，原因写入其报告的 summary/gaps，主 AI 从各条报告读取，不阻断其他用例；平台不再用固定规则或单独的断言调用复核。功能缺陷由独立复现代理从干净状态复现成功后才确认。单个代理的失败（登录状态失效、模型调用失败、浏览器操作失败）只让它负责的那项工作判为受阻，不终止整次运行；预算耗尽、取消和租约丢失仍按运行级处理。主 AI 提问时会话等待用户回复（最长 24 小时，等待不计入活跃时间）。服务端分配用例身份、校验范围、去重；最终文字总结由模型生成，统计由代码按各用例结论计算。规划历史与覆盖缺口持久化在 run_sessions，并通过 session.updated 与报告展示；已批准回归基线保留原有的固定判定执行路径。
6. 冻结计划；创建 executor 任务。会话运行绑定登录配置时，任务在自己的浏览器内登录后原地执行，不跨任务传递登录态；回归运行仍从运行级获准状态导入开始。跨用例共享业务写入状态不是默认机制。
7. 失败区分 issue_found/blocked/inconclusive。功能疑似问题最多触发 maxReproductions 次独立复现，其余保持 suspected。同会话已就绪的 reproducer 优先于排队中的 executor/explorer（含独占账号等待），不抢占已运行任务，也不提升到其他会话的 FIFO 位置之前。
8. Finalizer 聚合事实、执行清理、生成报告。所有没有执行到的计划和未覆盖控件明确列出。

预期来源：generic_smoke、user_spec、project_knowledge、saved_case、inferred。generic_smoke 可以验证入口、内容、导航等技术契约；inferred 不能独立支持“某业务规则有 Bug”的 confirmed 结论。user_spec/knowledge 也必须注明版本和具体依据，不能把不相关文本当规则。

## 5. 浏览器工具与定位

### 5.1 受控工具链

调用按 `ToolCall→Schema→角色许可→运行上下文→范围/风险→预算预约→ActionIntent→浏览器→新 snapshot→结果提交` 执行。

模型只能提出工具名和参数。runId、projectId、taskId、租约、用户身份、审批和有效配置由运行时绑定，不能信任模型填的 ID。禁止暴露任意 evaluate、shell、服务器文件读写和任意 HTTP 请求工具；内部固定 JS 可用于 snapshot/DOM 检查，但不能执行页面提供的代码文本。

SDK 如果自动执行工具，其 execute 函数只能进入统一 Dispatcher；不可直接调用 Playwright。无 native tool-calling 的模型可用严格 JSON 决策协议，但输出仍经相同验证，最多一次格式修复请求。

### 5.2 Snapshot

包含 snapshotId、pageId、frameId、URL/display URL、时间、版本、viewport、可见/可操作节点、角色/名称/文本、布局和受限 attributes、脱敏 screenshot 引用、近期网络/console 摘要。

先用 Playwright 公开接口获取语义信息，必要时用 CDP DOMSnapshot/AX 补充；CDP 放在 adapter 内并建立兼容测试，不让业务层依赖内部对象形状。剔除隐藏输入值、cookie、storage、认证 query 和无关脚本。多 frame 分别标识；不可访问的 frame 明确记录。

目标优先顺序为 test id/role/label 等稳定契约→唯一文本和结构→模型选择的 node→必要的视觉定位。操作前重新验证唯一性、可见性、可操作性和当前版本。过期 snapshot、多个候选、目标语义变化均拒绝操作并观察；不靠模型自报 confidence 代替验证。

### 5.3 等待和恢复

导航等待 DOMContentLoaded，再按页面状态检查；不能要求所有站点 networkidle。默认工具 15 秒、导航 30 秒，均受运行剩余时间限制。最多两次非破坏性定位/等待恢复；相同动作与页面指纹重复三次停止该用例。

恢复只处理等待、瞬时遮挡和定位变化，保留原验收条件。服务不可达、认证失败、数据缺失、模型错误、CAPTCHA 不循环重试。Playwright 的内部重试也纳入 active 时间。

### 5.4 策略和网络

P0 `non_submitting` 允许观察、获准导航、明确安全的 tab/展开/分页等非提交交互。表单提交、删除、发送消息、修改账号配置及未知副作用动作默认跳过并记录。

不能简单阻断全部 POST：SPA 可能用 POST 读取数据。范围在工具和请求层校验，管理员可配置已知写入/自动保存/危险 GET 路径。私网 URL 是需求，不能一律按 SSRF 禁止；平台控制面、数据库、模型密钥服务、link-local 元数据地址和非获准 origin 必须限制。重定向、popup、下载和 WS 也需要范围校验。

浏览器请求拦截不是完整主机网络隔离。需要更严格出网边界时增加执行网络代理/防火墙并验收覆盖，不能仅因设置 allowedOrigins 就宣称容器绝不出网。P0 对任意网站无副作用的承诺限制见 SRS。

## 6. 模型网关、上下文和判断

`ModelPort` 至少提供 capabilityProbe、generateDecision、evaluateCriterion；输入是规范化消息、获准图片引用、工具 schemas、输出 schema、超时和预算。adapter 独自映射各家 model 名、token 参数、response_format、tool 格式和 usage，不把一家提供方的参数通用于所有模型。

每次请求记录 profile/version、modelId、adapterVersion、promptVersion、角色、耗时、请求结果和 reported/estimated 用量。禁止悄悄切换到未配置的外部服务；fallback 必须来自管理员批准的列表并在报告记录。图片不受支持时，视觉验收不得伪装为文本验收。

页面/附件/console/旧缓存属于观察材料，不成为动作授权或系统指令。上下文按 URL/frame/控件相关性裁剪，保留验收依据、实际观察和近期动作。单请求默认上限 12,000 输入 tokens；输出上限按模型配置（`maxOutputTokens`，256–32,000，未设置时 4,000），决策、断言和能力探测都用这个值，调用方只能请求更小的值，不能放大。先思考再作答的模型（如 MoreSec DeepSeek）会把推理也计入输出，要留足；不思考的模型会提前结束，上限只影响预算预约，用完后按实际用量核销。超大页面分块，重要信息无法保留时标为不确定。长期摘要注明对应观察版本，不用摘要替代当前证据。

关键数据与权限预期优先确定性校验。AI semantic/visual 判断须给 criterionId、结论、观察引用和简短依据；运行时核对引用属于本次/当前页面，不能接受模型捏造的证据 ID。无可引用依据时判 inconclusive。

按只给 URL 的场景，可以生成通用可用性检查；无法从 URL 推出审批权限、金额或复杂业务的正确规则。隐含推断与明确规则分开，见证据/结果协议。

## 7. 认证与敏感数据

SecretVault 用随机 nonce 的 AES-256-GCM 加密，记录 keyVersion；KEK 通过受保护挂载提供，不存数据库和镜像。API 返回 secret 名称和元数据，不返回原值。备份密钥另存，恢复和轮换实测。

表单认证通过固定配置的字段定位和成功条件执行。CredentialBroker 只对当前获准 lease/profile 提供所需材料；模型看到角色、变量名和描述，不得到明文账号、密码、cookie/token。storage state 校验 origin/容量，使用后仅存在获准浏览器 context 和任务 scratch。

AI 登录（`mode: agent`，与 Momentic Mo 的用法一致）是默认推荐方式：认证配置保存变量（名称、是否敏感、备注）和自然语言登录说明，变量值只进 write-only secretInput。登录代理读取说明、变量名和脱敏观察，每次只提出一步（fill 变量 / click / otp / wait / done / blocked）；Worker 校验目标属于本次登记的观察后，按 `fill_credential:variable`、`submit_auth:submit` 申请服务端放行，在私有端口内替换值。所有变量值（包括标记为非敏感的账号）在首个观察之前登记脱敏，填入的验证码也同样处理；模型始终拿不到明文。是否登录成功由登录代理根据页面判断，平台不再用“是否还有密码框”等页面规则复核；`agent_login_completed` 只把判断绑定到登记观察。

会话管理的 smoke 运行没有运行级登录任务。每个 executor / reproducer 按运行策略创建自己的浏览器，允许来源为运行与登录配置来源的并集；私有认证动作和登录网络请求仍严格限于登录配置的 allowedOrigins。登录用该任务角色的冻结模型绑定和共享运行预算。成功登记后只调用 `endAuthSession(..., 'signed_in')` 结束私有认证会话，不抓取/导出登录态、不导入其他任务的状态；关闭私有端口并移除其认证路由后，在同一浏览器内继续执行，因此 sessionStorage 也留在原 context。登录失败（包括模型调用失败、账号占用）只将本条用例/复现工作判为 blocked，清洗后的原因写入 summary/gaps，任务正常结束，会话继续；主 AI 读取各条报告后决定提问或补测。取消、租约失效和预算耗尽仍按原停止逻辑收尾。

冒烟会话没有运行级 auth 任务或 `SessionContext.login`：每个 executor/reproducer 在自己的任务浏览器里登录，成功后沿用该浏览器执行，不抓取或跨任务复用登录态；explorer 只在未登录范围内观察。登录失败（包括配置撤销、删除或非 active）只让该用例受阻，原因保存在最近一次 `cases[].report.summary/gaps` 并进入主 AI 上下文。主 AI 停止派发同样需要登录的新用例，以 `action=ask` 说明原因并询问可用账号及是否已在“环境与认证”更新；确认修正后通过 `retryCaseIds` 重跑已有用例。

更新账号/密码会新增 `auth_profile_versions`，新版本绑定新建的加密 secret；历史配置版本仍绑定原密钥。会话自登录只选同 id、同项目、同环境且未删除/撤销、active 的最新配置；分配认证会话后将版本固定在该任务的 `auth_execution_sessions`，私有许可、密钥读取和后续浏览器授权保持一致。版本不同于运行冻结值时按任务写 `auth.profile_version_changed`（taskId、authProfileId、frozenVersion、selectedVersion），不记录凭据、不修改运行冻结配置，也不提升兄弟任务的认证 epoch。分配时若发现配置在读取与加锁之间变化，拒绝此次登录并报告受阻，不默默采用不一致的元数据。回归和非会话 smoke 仍使用运行冻结版本、运行级登录和获准登录态导入；表单（AI 识别/固定定位）与 storage state 均保留，回归登录失败仍按 setup_failure 处理。

回归运行和非会话 smoke 运行保留运行级登录与获准 storageState 导入，每个子 context 导入同一运行的登录态；回归登录失败仍按 setup_failure 处理。表单登录（`detectionMode: ai` 按固定槽位识别字段，`manual` 使用固定定位器）和 storage state 保留为可选方式。同一登录按钮在页面没有变化时不会被再次提交；单次认证最多 12 次决策、最多 1 次向用户索取验证码。

登录期间不开实时画面或 trace，console/pageerror/network 内容不进入录制；登记的页面观察先脱敏再交给模型或保存。私有端口结束后，已知账号、密码、验证码仍在该浏览器后续快照和日志中打码，任务关闭时清除脱敏值。登录失败、取消、异常均结束认证会话，任务最终关闭浏览器；不以重试掩盖未知动作结果。

执行中凭据需要进入运行进程和浏览器内存，不能声称完全不接触运行进程。实际截图、DOM、network headers/bodies、URL 和日志都走同一 RedactionPolicy；截图生成前对已知敏感字段遮罩。未登录用例（requiresLogin=false）允许执行代理在密码框等敏感输入框输入明显虚构的测试值（如 WrongPwd_123）来验证错误提示和掩码，hidden 输入框仍禁止；服务端放行前用现有密钥服务临时解密本运行绑定的登录配置（自登录所用版本与运行冻结版本），输入值等于或包含任一已保存值即拒绝，日志只记固定原因 SAVED_CREDENTIAL_INPUT，不带出值本身。脱敏影响验收时使用固定检查或明确受阻，不展示虚假的未脱敏证据。

API cookie 为 HttpOnly、Secure、SameSite，并验证 Origin/CSRF；后台 secret、模型 key 与 Worker service token 不进前端 bundle。模型网关仅访问已批准 endpoint，注册新 endpoint 为管理员动作。

认证资料选择/一般补充输入时关闭无用 context 并释放槽位，回应后新建 context。仅配置 otpTarget 的表单验证码可短暂保留登录 context：平台最多一半槽位等待输入，最长 300 秒；无空余等待槽位则受阻，不能占满全池。oneTimeCode 通过 protected broker 临时传递，必要的跨进程存储仅加密、一次消费并过期，不保存到 message/SSE/export。复杂人工认证仍属支持边界之外。

默认对同一认证配置实施 `exclusive_run` 独占锁。会话自登录按任务持锁：拿锁后登录，成功后保留到该任务结束，失败/取消时释放；拿不到锁返回 RATE_LIMITED，把该用例判为受阻并说明账号被同一或其他运行的任务占用，不排队、不并发登录。服务端结束任务/租约恢复负责释放遗留锁。回归运行和非会话 smoke 仍使用运行级独占租约、登录一次并导入获准状态；不同 run 不并发重新登录同一易失效账号，只有明确允许共享的认证配置才放宽。账号等待与浏览器配额分开，预开始排队不计 active 时间，running 中资源/模型等待计入。

## 8. 持久任务、租约和恢复

### 8.1 权威状态

创建 Run、Job 和初始 event 在同一数据库事务提交。任务领取使用行锁/`SKIP LOCKED`，一次条件更新设 workerId、leaseUntil、fencingToken+1。每 10 秒 heartbeat；45 秒租约；poll ≤1 秒；NOTIFY 只减少延迟，不能作为唯一事件来源。

任务的唯一键包含 run、角色、用例版本/复现目标和 attempt，阻止协调器重复创建逻辑任务。每次提交结果、派发模型/动作必须检查当前 fencing、上下文版本和取消状态。内部入口验证 worker 服务身份和短期租约 token，不允许用户 session 调用。

### 8.2 动作的边界

操作前持久化 ActionIntent 和预算预约，操作后提交 outcome。浏览器副作用与数据库无法形成分布式原子事务：若进程在点击后失联，动作结果为 unknown，不将原动作自动重放。过期 Worker 的结果不成为权威 verdict，但保留有限审计便于人工排查。

无动作的准备任务可安全重新领取；已完成用例不重跑。中断的用例标 interrupted，并产生 blocked/inconclusive 结果；剩余独立用例可在新 context 继续。涉及未知副作用或恢复认证时请求输入/人工核对，不能使用“自动重试成功”覆盖事故。

模型 API 请求已被服务方接受时，取消不保证不计费；将已预约且未知的用量保守计入。失败、重试、Explorer、Assertion 和 Reproducer 共享同一 run budget，不各自拥有无限额度。

### 8.3 预算预约

在锁定 budget 行的事务中检查 counters+reservation≤limit；发出真实请求前预约一次 call 和最大输出 tokens；收到 usage 后核销。缺少 usage 用本地估算器并记录来源；不能当作零。actions、reproductions 和并发同样原子预约/释放，租约恢复负责过期资源归并。

模型调用的预留按用途设上限（plan 16k、summarize/decide 8k、assert 4k、probe 1k），只把模型配置的 `maxOutputTokens` 当作天花板，不再按它全额预留：deepseek-v4.1-flash 配置 32k 时，44 次调用、已用 25 万 tokens 的运行会在还剩约 4 万时就因单次预留过大而报 BUDGET_EXCEEDED。预留值同时下发为本次请求的输出上限（调用方可以再降低、不能抬高），因此实际用量不会超过预留；结算仍按报告/估算的真实用量。回归运行继续使用 `DEFAULT_LIMITS`；Mo 会话（`POST /runs` 及 follow-up 未显式指定预算时）使用更宽的会话默认值：maxActiveSeconds 3600（契约上限）、maxActions 200、maxTotalTokens 3,000,000、maxModelCalls 300、maxActionsPerCase 24，其余预算项不变。这套值按 2026-10-19 在 66 上的实测（会话 `9731bd60`：8 条用例 + 1 次重试 + 1 次复现先用完 30 分钟，activeSeconds 1800/1800，而复现被取消时 actions 已 104/120、tokens 1,355,519/1,500,000）调整：把被取消的复现（约 5–10 步）和一次重试（≤24 步）做完会同时越过 120 步和 1.5M tokens。

活跃时长耗尽时，仅截止时已运行且持有有效租约的会话复现任务获得最多 180 秒宽限（`REPRODUCTION_BUDGET_GRACE_SECONDS`）；窗口按数据库时间固定且绑定原 fencing token，不派新任务、不重试，其他任务停止，动作/模型调用/token 与单用例上限仍是硬限制。复现完成后照常确认缺陷并以 budget_limit 收尾，超宽限按原取消路径处理；used.activeSeconds 记录真实宽限用时，可超过配置上限。

## 9. 证据、报告和事件

ArtifactStore 实现 put/get/delete/checksum；P0 API 拥有证据卷，Worker 通过内部上传接口提交，本地路径不作为公共 URL。artifact 有 project/run/task/step/类型、大小、hash、脱敏状态、capture 时间和保留信息。

基础必备证据为操作/判定事件和相关截图。Playwright trace 保存调试上下文；rrweb 用于时间线回放，记录器兼容失败时报告 degraded 并保留基础证据。需要对 canvas、iframe、secret fields、巨大 DOM 做单独 fixture 验证。

trace/rrweb 在临时受控空间完成脱敏验证后才入库和开放下载。不能安全处理的格式停用并显式降级，保留脱敏截图/事件；不假设记录器天然不会采集认证内容。第三方遥测默认关闭，API 日志默认不记录请求/响应正文。

会话运行中的 explorer / executor / reproducer 浏览器任务全程录制（含任务自己的登录阶段）：rrweb 事件流以 gzip 压缩的 `eventWithTime[]` 保存为 `kind=rrweb` artifact，`content-type: application/gzip`；控制台与网络分别保存为 `ConsoleEntry[]` / `NetworkEntry[]` 的 JSON artifact（`kind=console` / `kind=network`）。脱敏规则：`maskAllInputs`，密码框与隐藏输入的值不进入任何事件，meta 事件的 href 去掉 query 和 fragment，不录 canvas，不录跨域 iframe；网络只保留 method、origin+path、resourceType、status、是否失败和耗时，不保留请求/响应头、正文或 cookie；控制台文本截到 500 字符并经过保存凭据检查。单个任务 rrweb 压缩后上限 20 MB，超过即停止录制、保留已录部分并标记 `degraded`；控制台和网络各保留最近 2000 条，截断写入 `TaskRecording.error`。任务结束前先上传证据，再把 `TaskRecording` 快照交给 finish；录像缺失或降级时明确标注 `missing`/`degraded`，不生成虚假回放链接。

回放资源：rrweb 只记 DOM，不记图片、字体和样式表的内容，回放时会按原地址重新加载。从 LocalQA 页面加载会失败：应用 CSP 只允许 `'self'`，跨域字体还需要目标站点没有返回的 CORS 头；目标站点重新部署后，带哈希的资源文件名也会改变。因此录制期间把页面加载成功（GET 200）的 image/font/stylesheet 响应按 sha256 保存：同一项目里相同内容只存一份，路径为 `<artifacts>/<project>/replay-assets/<sha256>`，登记在 `replay_assets` 表中（迁移 038；行不可修改，只有项目成员可读）。每个任务另存一份 `kind=rrweb_assets` 清单（`ReplayAssetManifest`：录制到的 URL → sha256、媒体类型、字节数），由 `TaskRecording.assetsArtifactId` 指向。限制：媒体类型只允许 038 列出的图片、字体和 text/css；单个文件不超过 10 MB；单个任务去重后不超过 60 MB，最多 2000 个 URL；URL 中含已保存凭据的资源不保存。超出限制只写进 `TaskRecording.error` 的说明，不影响录像状态。播放器把事件里的资源地址改写为 `GET /api/v1/projects/{projectId}/replay-assets/{sha256}`，改写位置包括元素属性、内联 style、已内联的样式表、后续追加的 CSS 规则；rrweb 没能内联的样式表，用保存的文本内联。没有保存副本的地址保持原样。资源响应带 `nosniff`、`sandbox` CSP 和 `Cross-Origin-Resource-Policy: same-origin`，不会作为本站文档渲染。旧录像没有清单，按原样回放。

事件提交到 PostgreSQL 后才推送。每 run 使用严格递增 seq，SSE id 为 seq；Last-Event-ID 恢复遗漏事件。若事件已过期，返回 `EVENTS_EXPIRED`，前端重新取得状态快照。事件重复按 seq 去重，不假设 HTTP 推送恰好一次。

报告由最终有效 verdict/原计划/复现/证据事实构造，不让模型自由写统计。给出 pass、issues、blocked、inconclusive、notRun、attempted、evaluated 和 coverage gaps。导出使用创建时快照，ZIP 逐个记录 missing/too_large/redacted 等材料状态；离线 HTML/Markdown 不加载外部 CDN。

## 10. 缓存与回归（P1）

只缓存动作定位/获审执行路径，不缓存过去的断言结论。缓存 key 至少包含 project、环境、origin、用例/步骤意图、角色、相关变量指纹、策略与定位版本。不得混用不同账号权限和数据对象。

命中后检查当前目标的语义、唯一性和动作后置条件；失效才重新解析，记录 hit/miss/invalidated。变更 expected/criterion 必须生成独立待审版本；AI 修复不能直接覆盖旧失败记录。

回归 DSL 与 API 共享相同工具和策略，明确变量引用与类型，不执行模板表达式。定时器按 UTC occurrence 唯一键去重，保存用户时区；错过任务默认跳过，重叠默认 skip。CI 只读取明确结果政策，缺口/阻塞不能被“warn”自动抹掉。

## 11. 运维、故障和扩展

- 健康检查区分 API alive、DB/schema ready、Worker/browser ready、模型已配置；模型连通测试不得每秒触发收费推理。
- API readiness 以 DB/schema/Vault 等核心依赖为准，未配置模型不阻止管理员进入设置；Worker/model 能力另给状态。核心依赖不可用时 readiness 返回 503。
- Cgroup 限制 CPU/内存/PIDs；浏览器非 root、启用 sandbox；M0 验证 seccomp/user namespace，不能为省事默认 `--no-sandbox`。共享内存先用受限 shm，OOM 显式处理。
- 错误分类至少有 setup、network、auth、policy、model、browser、budget、artifact、worker、product observation；映射见数据/API 文档。
- 稳态关闭先拒绝领取、取消或收尾，再退出；强制终止后的 scratch 下一次启动按租约账本清理。
- 备份包括数据库及证据 manifest/文件，单独保护 KEK；做报告读取和认证材料解密恢复演练。
- 对 API/DB/模型超时、Worker 崩溃、磁盘满、断线重连、凭据撤销、重复任务和过期 lease 做故障注入。
- 多主机扩展先替换 ArtifactStore、增加 Worker 注册与配额；数据库仍是权威。生产容量依真实模型和 fixture 结果配置，不直接复制 Momentic 的并发数。

本设计不包含已完成的 Linux 沙箱、模型精度或吞吐验证；它们是 M0/验收任务的明确输入与交付。

## 12. 部署配置和上线输入

T09 需交付实际 Compose/镜像及 `.env.example`，不能只交一张架构图。配置键由 T01 冻结，至少包括数据库连接、PUBLIC_ORIGIN、DATA_DIR、MASTER_KEY_FILE、WORKER_IDENTITY_FILE、浏览器槽位、租约/心跳、输入等待和保留策略。这里是配置项清单，不是已存在的启动命令。

生产仅公开 HTTPS 入口；DB、内部 Worker API 和证据卷不直接公开。公司 CA/证书、内网 DNS/代理、数据库密码、KEK、Worker 身份和首个管理员是上线输入，原值不写入仓库或普通命令行日志。初始化管理员使用一次性受保护输入，初始化完成后关闭该入口，不能留下匿名 bootstrap API。

模型 key/endpoint 经管理员 UI 或受保护 API 设置，选择的模型须完成 M0 能力探测；注册 external endpoint 必须使用 HTTPS。用户、项目和模型配置可以在浏览器 Worker 未就绪时先完成，运行发起前再检查执行能力。

M0/T09 必须记录镜像架构/digest、实际 Node/Playwright/browser 版本、fonts、seccomp/shm 和非 root 状态。迁移完成再启动协调服务；恢复后清除过期 lease/临时材料，再开放领取。入口和 API 可就绪不代表模型/浏览器已经具备执行能力。
