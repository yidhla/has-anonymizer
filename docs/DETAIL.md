# HaS 全层脱敏

独立的 DSH Host 插件。脱敏能力在本插件内，不写进 `@local/dsh-context-editor`；
它调用 context-editor 的通用程序化 overlay 服务 `applyOverlay` 来把已提交消息的
脱敏视图喂给模型。默认对所有模型请求启用，把模型可见上下文按层替换为 HaS
语义标签，原始 session 日志保留本地；模型回复和工具调用参数在本地还原。

插件是官方 `has-anonymizer` 技能（v1.0.3）的插件版：技能里要求 agent 手动遵守的
正确用法固化进插件（见 `docs/SKILL-PLUGIN.md` 的逐条对照），官方 Python 实现原样
vendor 在 `has_text_official/` 下。

## 默认包含的层

1. 系统提示与元记忆、技能、运行环境、注入上下文
2. 用户消息、助手文本与 reasoning
3. 工具调用参数（JSON 值）、工具结果
4. 图片/文件附件目前原样保留（HaS 文本模型不处理媒体）

工具名、JSON 键、代码语法等结构标识符不会被替换，否则工具调用和 JSON 解析会失效。

## 工作方式

- `has_text.py` 是官方 `has-text` CLI 的入口壳（见 `docs/OFFICIAL.md`）：命令行参数、
  输出契约、错误契约全部交给官方 `has_text.has_text:main()`；只把官方自动启动
  本机 `llama-server` 的部分换成连接配置的 HaS 端点（config.baseUrl / `HAS_ANONYMIZER_BASE_URL`，默认 `http://127.0.0.1:8080/v1`），
  并用官方 `HaSClient` 的子类补上该端点需要的请求参数
- 每次 `hide` 用官方 CLI 契约：重复 `--type`、`--file`、`--output`、`--mapping-output`，
  映射只落文件不内联；有旧 mapping 时传 `--mapping` 做增量
- 类型按官方规则选：**中文文本用中文类型名，非中文文本用英文类型名**；每语言默认
  一组精简、不重叠的开放类型（中文：`人名/电话号码/地址/邮箱/身份证号/账号/密码/IP地址`；
  英文：对应英文名）。`config.types` 可显式覆盖，覆盖时原样使用（官方 open-set）
- 官方工作流第 2 步（发给模型的脱敏文本必须附标签格式说明）：插件在每个会话首次
  成功脱敏后，通过 `ctx.contextEditor.injectUserMessage` 注入一条
  `source.kind=has-anonymizer` 的说明（中文会话用中文、英文会话用英文），内容为官方要求的
  `<EntityType[ID].Category.Attribute>` 格式说明与三条保留规则；之后不再重复注入，
  也不再对它做脱敏
- `system-prompt/assemble`：对提示段、上下文与变量值脱敏。脱敏后的 runtime-context
  段重命名为 `has-anonymizer/<原名>`，这样 DSH `refreshContext()` 不会用未脱敏的 provider
  文本覆盖它（该服务对找不到 provider 的 context 原样保留）；`refreshContext` 不再把
  脱敏后的上下文换回原文
- `agent/pre-step`：把进入本步的新消息先送 HaS `hide`，同时为会话表面中尚未覆盖的
  历史消息调用 `contextEditor.applyOverlay` 追加 overlay 记录
- `llm/stream`：在回复进入会话/工具执行前把标签还原为原文。恢复采用官方 Tool-Seek
  语义（同语言确定性替换：按标签长度降序、取 mapping 首值、替换后自检无标签残留）；
  官方 `restore`（含跨语言 Model-Seek）仍可通过 `has_text.py restore` 对非流式文本调用
- 每会话 mapping、已脱敏 seq、标签说明注入标记存在
  `$DSH_HOME/storages/has-anonymizer/<sessionId>.json`；mapping 与缓存属于敏感资产：
  目录 0700、文件 0600，临时文件 0600 且用完即删
- 失败默认 fail-open，绝不抛错中断会话，且按**整轮原子**处理：
  - 本步内任一文本脱敏失败/超时/预计超出本轮预算时，**放弃本步全部新脱敏**：不提交任何新 overlay、不发送任何脱敏后的消息，全部按原文发送；之前成功轮次已提交的旧 overlay 保留
  - 系统提示脱敏与消息脱敏通过 `stepGate` 协调：系统提示未全部脱敏时，pre-step 也跳过消息脱敏（整轮原文）；系统提示成功但 pre-step 失败时，因 DSH 先 `assemble` 后 `pre-step` 的钩子顺序，本轮已是"系统提示脱敏 + 消息原文"的混合态，无法在本轮回滚（需要 DSH 核心支持才能完全消除）
  - 通过 `ctx.contextEditor.injectUserMessage` 向会话注入一条 `source.kind=has-anonymizer` 的用户消息（同一故障期去重），并在本步 `messages` 末尾追加一条同类临时通知，告诉模型"本次脱敏失败，已整轮跳过"
  - 后端服务类错误（不可达、HTTP 错误、超时、空响应、启动失败）触发熔断，冷却期内直接跳过脱敏并通知模型；冷却后自动重试，成功后复位
- `llm/stream` 单个 chunk 还原失败时放弃后续还原并原样透传，不再中断模型流
- 每步时间预算 `maskBudgetMs`（默认 45s）；调用前按 `5000ms + 字数 / charsPerSecond`
  （默认 50 字/秒，实测官方链路约 62–89 字/秒）估算，预计超时的文本直接跳过而不启动
  调用，避免卡住会话与占用 NPU
- hide 输出做健全性校验：空输出、疑似把 NER JSON 当脱敏结果返回、长度异常、含无法从
  mapping 还原的新标签，均按该条失败处理（不写缓存、不污染提示词/历史，并触发整轮跳过）
- 同一失败重复出现时，持久化通知（context-editor 注入）每次故障期只写一条；每步仍会在本轮 `messages` 里附加临时通知；彻底成功一次后重置
- 配置项：`enabled`、`types`、`baseUrl`、`temperature`、`timeout`、`python`、`minChars`、`maskBudgetMs`、`failureCooldownMs`、`maxCooldownMs`、`charsPerSecond`

## 依赖

- 本包内 `has_text.py` = 官方 CLI 入口壳 + `has_text_official/has_text`（XuanwuSkill/has-anonymizer skill v1.0.3 官方代码，sha256 见 `docs/OFFICIAL.md`）
- 调配置的 HaS 端点（通过环境变量 `HAS_ANONYMIZER_BASE_URL`、`HAS_ANONYMIZER_TEMPERATURE`、`HAS_ANONYMIZER_TIMEOUT` 传给子进程；官方 client 通过 `/v1/chat/completions` 与 `/tokenize` 访问；`max_tokens`：NER 2048、其余 8192，以适配不能自行停止的运行时（如 FLM））
- 运行时需要 `python3` 与 `requests`（当前宿主 requests 2.28.1 实测可用；官方元数据写的是 >=2.31.0）

## 限制

- 媒体附件未脱敏；官方 `image` 命名空间未接入（`has_text.py image ...` 返回 `unsupported_namespace`）
- 流式恢复只有官方 Tool-Seek 路径；跨语言 Model-Seek 不在流里做（需要整段文本）
- 同一会话的 mapping 同时含中文与英文标签时，0.6B 模型的 Model-Hide 偶尔会把 NER JSON 当结果回显；插件校验会拒绝该输出并整轮 fail-open（见 `docs/BENCH.md`）
- 极短文本（默认 < 12 个非空白字符）跳过 HaS，避免 0.6B 模型对过短输入直接输出 EOS；短文本 HaS 返回空输出时也静默跳过
- pre-step 替换新用户消息后，会话表面记录的是脱敏文本（原文仍在 inbox 事件中）
- 系统提示脱敏会影响模型可用信息与响应质量，首次请求有 HaS 调用延迟
- 实测官方链路（8 个中文类型）约 62–89 字/秒：1800 字约 20s，15344 字约 249s（4 chunks）；超过本轮预算的文本会整轮跳过并通知，全量上下文在预算内完整脱敏仍受吞吐限制，详见 `docs/BENCH.md`

## 回滚

停用插件后，新会话不再脱敏；overlay 记录属于 context-editor 的通用投影类型，
原会话仍可由 context-editor 读取，只是不再自动追加脱敏 overlay。
