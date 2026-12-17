# has-anonymizer

HaS（Hide and Seek）端侧脱敏的 **DeepSeek Harness 插件版**：把官方
[`has-anonymizer`](https://clawhub.ai/XuanwuSkill/has-anonymizer) 技能（v1.0.3）
里靠 agent 自觉遵守的正确用法固化进插件代码——每个模型请求发出前自动把全层上下文
换成 HaS 语义标签，模型回复和工具调用参数在本地还原，原始会话日志保留。

- 官方技能是「教 agent 怎么用 CLI」；本插件是「把同一套官方 Python 实现装进 DSH 的模型上下文管线」。
- 官方 `has_text` 包原样 vendor 在 `has_text_official/`，本仓库只加了 DSH 插件外壳与传输层适配。
- 规则与实现逐条对照见 [`docs/SKILL-PLUGIN.md`](docs/SKILL-PLUGIN.md)。

## 特性

- **全层覆盖**：系统提示 / 元记忆 / 技能 / 运行环境与注入上下文 / 用户与助手文本及 reasoning /
  工具调用参数 / 工具结果，全部在送给模型前脱敏；输出流、工具参数在本地还原。
- **严格按官方技能**：类型名语言与文本语言一致（中文文本→中文类型、非中文→英文类型）；
  每语言默认一组精简开放类型；每次成功脱敏后按官方要求向模型注入一次标签格式说明
  （`<EntityType[ID].Category.Attribute>` 与三条保留规则）。
- **官方 CLI 契约**：`has_text.py` 直接调用官方 `has_text.has_text:main()`，参数、JSON 输出、
  错误码、`--timing`、`--verbose`、目录批处理、`restore`、`scan` 全部原样可用。
- **鲁棒性**：fail-open + 整轮原子 + 熔断 + 时间预算。任何文本脱敏失败/超时/超预算，
  整轮放弃脱敏、按原文继续对话，并通过 context-editor 注入一条失败通知告诉模型。
- **mapping 保护**：会话映射与缓存文件 0600、目录 0700，临时文件用完即删；
  映射是能还原所有隐私的敏感资产。
- **本地还原**：流式恢复按官方 Tool-Seek 语义（标签长度降序、取 mapping 首值）。

## 架构

```text
DSH Host
  ├─ system-prompt/assemble ── 脱敏提示段/上下文/变量；runtime-context 段改名防被 refreshContext 还原
  ├─ agent/pre-step ───────── 脱敏本步新消息；给历史消息追加 context-editor overlay；注入标签格式说明
  ├─ llm/stream ───────────── 把模型输出里的标签还原为原文
  └─ contextEditor.applyOverlay / injectUserMessage
                │
                ▼
          has_text.py（官方 text CLI 入口壳）
                │  argv 原样交给官方 has_text.has_text:main()
                ▼
          has_text_official/has_text/   ← 官方 v1.0.3 代码，未改动
                │  OpenAI 兼容 HTTP（/v1/chat/completions、/tokenize）
                ▼
          HaS_Text_0209 模型端点（llama-server / FLM 等）
```

## 依赖

- DeepSeek Harness（Host 插件，依赖已安装并启用的 `@local/dsh-context-editor`，提供通用
  `applyOverlay` / `injectUserMessage` 服务）
- Python 3.10+ 与 `requests`
- 一个 HaS_Text_0209 推理端点：官方 `llama-server`（默认 `http://127.0.0.1:8080`），
  或任何 OpenAI 兼容端点（实测 FLM NPU 服务可用）。端点通过 `config.baseUrl` 或
  环境变量 `HAS_ANONYMIZER_BASE_URL` 指定。

## 安装（DSH profile）

在 DSH profile 的 `package.json` 中把本仓库作为本地依赖，并加入 `dsh.profile.bundles`：

```json
{
  "dependencies": {
    "has-anonymizer": "link:/path/to/has-anonymizer",
    "@local/dsh-context-editor": "link:/path/to/dsh-context-editor"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "@local/dsh-context-editor",
        "has-anonymizer"
      ]
    }
  }
}
```

profile 的 `cordis.patch.yml` 可覆盖插件配置：

```yaml
- id: has-anonymizer
  name: has-anonymizer
  config:
    baseUrl: http://127.0.0.1:8080/v1
```

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用插件 |
| `types` | 自动按语言 | 显式类型列表（原样使用，官方 open-set）；留空时中文文本用 `人名/电话号码/地址/邮箱/身份证号/账号/密码/IP地址`，非中文文本用对应英文类型 |
| `baseUrl` | `HAS_ANONYMIZER_BASE_URL` 或 `http://127.0.0.1:8080/v1` | HaS OpenAI 兼容端点（自动去掉尾部 `/v1`） |
| `temperature` | `0` | 采样温度 |
| `timeout` | `180` | 单次 HTTP 超时（秒） |
| `python` | `python3` | 运行 `has_text.py` 的解释器 |
| `minChars` | `12` | 短于该非空白字数的文本跳过（0.6B 模型对极短输入容易输出空） |
| `maskBudgetMs` | `45000` | 每步脱敏时间预算 |
| `failureCooldownMs` / `maxCooldownMs` | `60000` / `300000` | 服务类错误熔断退避 |
| `charsPerSecond` | `50` | 调用前耗时估算（实测约 62–89 字/秒，留安全余量） |

## 直接使用官方 CLI

`has_text.py` 就是官方 `has text` CLI 的入口壳（可带或不带开头的 `text`）：

```bash
export HAS_ANONYMIZER_BASE_URL=http://127.0.0.1:8080/v1

python3 has_text.py hide --type "人名" --type "电话号码" --text "张三的手机号是13800000000" \
  --output /tmp/out.txt --mapping-output /tmp/map.json --timing

python3 has_text.py restore --mapping /tmp/map.json --text "<人名[1].姓名.全名>的手机号是<电话号码[1].手机号.完整号码>"

python3 has_text.py scan --type "人名" --type "电话号码" --file report.txt
```

完整参数与行为见官方技能说明（`has-anonymizer` v1.0.3 SKILL.md）与 [`docs/OFFICIAL.md`](docs/OFFICIAL.md)。

## 开发与测试

```bash
node --check index.js
python3 -m py_compile has_text.py

# 冒烟测试（需要可用的 HaS 端点；全部通过才算过）
HAS_ANONYMIZER_BASE_URL=http://127.0.0.1:8080/v1 node test/plugin-smoke.mjs
```

仓库约定：

- `has_text_official/` 是官方代码，**保持逐字节一致**，不要在里面改逻辑；适配只放 `has_text.py`。
- 改插件行为时同步更新 `docs/DETAIL.md`、`docs/SKILL-PLUGIN.md` 与 `test/plugin-smoke.mjs`。
- 不提交真实凭据、内网地址或个人数据；测试只能用合成文本。
- 提交信息用简洁祈使句：`feat: ...` / `fix: ...` / `docs: ...`。

## 文档

- [`docs/SKILL-PLUGIN.md`](docs/SKILL-PLUGIN.md)：官方技能规则 → 插件落点逐条对照
- [`docs/DETAIL.md`](docs/DETAIL.md)：插件行为、配置与限制
- [`docs/OFFICIAL.md`](docs/OFFICIAL.md)：官方代码来源、校验和与适配说明
- [`docs/BENCH.md`](docs/BENCH.md)：实测耗时与吞吐
- [`CREDITS.md`](CREDITS.md)：上游开源组件与许可
- [`SECURITY.md`](SECURITY.md)：mapping 敏感资产与部署边界

## 已知限制

- 媒体附件（图片/文件）不做脱敏；官方 `image` 命名空间未接入。
- 流式恢复只走官方 Tool-Seek（同语言确定性替换）；跨语言 Model-Seek 请用 `has_text.py restore` 对整段文本调用。
- 单步 45s 预算下约可脱敏 ≤2000 字；更长上下文会整轮 fail-open 并通知模型（吞吐受 0.6B 模型限制）。
- 默认不会改动原会话日志：脱敏视图通过 context-editor overlay 投影。

## 许可

本仓库代码以 MIT 许可发布（见 [`LICENSE`](LICENSE)）。`has_text_official/` 内为
XuanwuSkill `has-anonymizer` v1.0.3 官方代码，原许可 **MIT-0**；来源与校验和见
[`docs/OFFICIAL.md`](docs/OFFICIAL.md) 与 [`CREDITS.md`](CREDITS.md)。
