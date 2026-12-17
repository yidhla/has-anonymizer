# 官方技能 → 插件版对照

官方技能 `has-anonymizer` v1.0.3（`SKILL.md`）教 agent 怎么正确使用 `has text` /
`has image`。插件版把其中“靠 agent 自觉遵守”的部分变成插件代码的强制流程；
官方 Python 算法与 CLI 契约原样复用（vendor 在 `has_text_official/`）。

## 已落地的规则

| 官方技能规则 | 插件版落点 |
|---|---|
| 纯文本走 `has text`；位图走 `has image` | 插件只做模型上下文的文本层脱敏；`has_text.py` 透传官方 text CLI。`image` 命名空间未接入（`has_text.py image ...` 返回 `unsupported_namespace`），消息里的图片/文件附件原样保留 |
| 类型名语言与源文本语言一致：中文→中文类型（`人名`/`电话号码`/`地址`），非中文→英文类型（`person name`/`phone number`/`address`） | `index.js` 的 `detectScriptLang()` + `pickTypes()`：按每条文本的主语言选 `DEFAULT_TYPES_BY_LANG.zh` / `.en`；显式 `config.types` 覆盖时原样使用（官方 open-set） |
| `--type` 是开放集合；类型措辞影响结果（如 `personal location` 比 `location` 安全）；默认类型要精简不重叠 | 每语言默认 8 个不重叠核心类型（官方 eval 用例常用 1–5 个）；旧的 30 个重叠中文类型已移除；仍可用 `config.types` 传任意开放类型/带括号描述 |
| 意图不明确时先 `scan` 再 `hide` | 插件场景意图明确（每轮模型上下文全量脱敏），直接 `hide`；`has_text.py scan` 保留官方入口供手动排查 |
| 不覆盖/不删原文件 | 插件不改会话原始日志，只追加 context-editor overlay 投影；官方 CLI 的 `refusing_overwrite` 校验原样生效 |
| 单文件 `hide` 必须 `--mapping-output`，mapping 不内联 | 插件每次调用 `hide --file ... --output ... --mapping-output ...`，映射只落临时文件并 0600 权限，读完即删 |
| 增量脱敏用 `--mapping`（已有 mapping 一致） | 插件把会话已有 mapping（过滤掉非官方格式的遗留键）经 `--mapping` 传入，官方 `hide` 负责一致性 |
| **发给模型时必须附标签格式说明**（`<EntityType[ID].Category.Attribute>`；同类型同 ID 同一实体；原样保留/不翻译/不省略/不改写；不猜真实值） | `ensureTagGuide()`：会话首次成功脱敏后，用一个 `source.kind=has-anonymizer` 的用户消息注入官方说明（按会话语言选中/英文），每会话一次；该消息不再被脱敏，也不重复注入 |
| `restore` 用 mapping：同语言本地替换（Tool-Seek）→ 自检；跨语言走 Model-Seek → 自检 | 流式输出用官方 Tool-Seek 语义（标签长度降序、取 mapping 首值、无标签残留自检）；官方完整 restore（含 Model-Seek）仍在 `has_text.py restore` 可用，面向非流式文本 |
| mapping 是敏感资产，放访问受控位置、用完删除 | 会话状态/mapping 目录 0700、文件 0600；临时文本与 mapping 0600 并在 `finally` 删除；官方 `save_mapping` 自带 0600 |
| 成功/失败都是紧凑 JSON；失败含 `error.code`/`error.message`；返回路径绝对；非法组合立刻失败 | 适配器直接跑官方 `main()`，契约原样；插件 `runHide` 解析官方 `{output,mapping_output}` 与错误 JSON，按错误码触发熔断/fail-open |
| `--timing`/`--verbose`/`--text`/`--file`/`--dir`/`--output`/`--output-dir`/`--mapping-dir`/`--max-chunk-tokens`/`--max-parallel-requests`/`--no-tool-pair`/stdin | 适配器原样透传官方 argparse；插件运行时只用单文件 `--file/--output/--mapping-output`（批量/目录留给手动 CLI） |
| 多行文本优先文件中间产物（而非 shell 变量） | 插件全程写临时文件传 `--file`，不走命令行参数 |
| 输出 `--verbose` 写 stderr；stdout 只放 JSON | 官方行为，插件不改 |
| 目录批处理非递归、`skipped`/`skipped_count`、批扫描汇总 | 官方 CLI 行为，手动调用 `has_text.py --dir` 时可用；插件运行时不走目录模式 |
| 官方 `image` 全套（21 类、mosaic/blur/fill、qr/barcode 自动强度、cv2 兜底、不可逆） | 未接入。它不是模型上下文文本脱敏；需要时请直接用官方 `has image` CLI |
| 官方自带评测脚本 `references/eval/eval.py` | 未纳入插件包（zip 未 vendor）；可按官方包单独跑 |

## 插件在执行层额外强制的东西（官方技能没有的部分）

- 全上下文分层覆盖：系统提示、元上下文、消息文本/reasoning、工具调用参数、工具结果
- fail-open + 整轮原子：任一文本失败就整轮不脱敏、不写半截 overlay，通过 `context-editor` 注入失败通知，绝不抛错中断会话
- 后端失败熔断（60s 起指数退避，封顶 300s）
- 时间预算：单步 45s；调用前按 `5000ms + 字数 / 50 字/秒` 估算，预计超预算的文本跳过而不启动调用
- 输出健全性校验：空输出、NER JSON 回显、长度异常、出现无法还原的标签 → 该文本判失败并触发整轮跳过
- 流式恢复降级：任一分块恢复失败即原样透传后续分块，不中断模型流
- 脱敏后 runtime-context 段改名 `has-anonymizer/<原名>`，避免 DSH `refreshContext()` 用未脱敏 provider 文本覆盖
- 缓存键覆盖文本 + 类型列表，类型变更不会复用旧脱敏结果
