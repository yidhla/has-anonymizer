# 官方实现来源与适配

## 来源

- 官方 skill：XuanwuSkill / `has-anonymizer`，ClawHub 版本 `1.0.3`（许可 MIT-0）
- 下载地址：`https://clawhub.ai/api/download?slug=has-anonymizer&ownerHandle=xuanwuskill&version=1.0.3`
- 下载 zip 的 sha256：`51a71b38e58c344f0c4d3152602d24dd04e61294e68fa0e4baa9b6f7ffe980f5`
- 官方模型卡：<https://huggingface.co/xuanwulab/HaS_Text_0209_0.6B_Q8>
- 官方技能说明：`SKILL.md`（428 行，技能版全部正确用法见 `docs/SKILL-PLUGIN.md` 的对照）

## 已 vendor 的官方代码

`has_text_official/has_text/` 逐文件复制自 skill 包 `scripts/has_text/`（去掉 `tests` 与 `__pycache__`），
内容与官方 zip 一致，未改一行：

- `prompts.py`：官方 6 个原子能力的 prompt 模板（逐字符一致，模型卡要求）
- `chunker.py` / `client.py`：token 分块（调 `/tokenize`）与 OpenAI 兼容客户端
- `commands/hide.py`：官方 `run_hide`（Model-NER → Model-Hide → 本地 Tool-Pair → Mapping Merge 自检；复合标签时 Model-Split；Tool-Pair 自检失败才回退 Model-Pair）
- `commands/scan.py` / `commands/seek.py`：官方 scan 与 restore（同语言 Tool-Seek / 跨语言 Model-Seek，自检）
- `pair.py` / `mapping.py` / `validation.py`：本地 diff 对齐提取 mapping、mapping 合并与校验（`save_mapping` 自带 0600 权限）
- `parallel.py` / `server_runtime.py`：并发上限、llama-server 管理（后者在当前适配里被替换）
- `has_text.py`：官方 argparse 与 CLI 契约（成功/失败紧凑 JSON、绝对路径、错误码）

## 适配器改了什么（`has_text.py`）

`has_text.py` 不再自己拼装流程，直接调用官方 `has_text.has_text:main(argv)`，因此
官方 CLI 的全部参数与契约原样可用（`text hide/scan/restore`、`--text/--file/--dir`、
`--output/--output-dir/--mapping-dir/--mapping-output/--mapping`、`--timing`、`--verbose`、
`--max-chunk-tokens`、`--max-parallel-requests`、`--no-tool-pair`、stdin）。
仅替换模型传输：

1. **服务管理替身**：官方命令函数内部调用 `server_runtime.acquire_server()` 自动起
   本机 `llama-server`。适配器在调用 `main()` 之前把
   `has_text.server_runtime.acquire_server` 换成一个不启进程的 lease，它返回的
   client 连环境变量指定的 HaS 端点。
2. **端点与请求参数**：`FlmClient` 是官方 `HaSClient` 的子类，只改了 base URL
   （`HAS_ANONYMIZER_BASE_URL`，缺省 `http://127.0.0.1:8080/v1`，自动去掉 `/v1`
   后缀后由官方 client 拼 `/v1/chat/completions`）、采样温度
   （`HAS_ANONYMIZER_TEMPERATURE`，默认 0）、请求超时（`HAS_ANONYMIZER_TIMEOUT`，默认 180s）
   与部分运行时需要的 `max_tokens`（官方模型卡没有这个参数；在不能自行停止 NER 生成的
   OpenAI 兼容运行时上，实测按调用类型给 NER 2048、其余 8192）。响应处理沿用官方逻辑：
   HTTP 400 `exceed_context_size_error` 与 `finish_reason=length` 都抛官方
   `ContextOverflowError`，`/tokenize`、`count_tokens` 沿用官方实现。
3. **入口**：接受官方 umbrella 形式 `has_text.py text <hide|scan|restore> ...`，也接受
   直接 `has_text.py <hide|scan|restore> ...`。官方 `image` 命名空间不在这份文本 CLI
   里，传 `image ...` 返回官方风格的错误 JSON（`unsupported_namespace`）。

## 旧实现

之前的自研 `has_text.py` 保留为 `has_text_custom_legacy.py` 仅作回滚参考，不再是默认路径。

## 与官方部署方式的差异

- 官方：`uv` + 本机 `llama-server` + Q8 GGUF（默认 8080），由 `has.sh` 自动拉起。
- 本仓库不绑定具体推理栈：可用官方 `llama-server`（`python3` + `requests`），也可接
  其他 OpenAI 兼容端点（实测 FLM NPU 服务 + `qwen3:0.6b-0209` 可用）。
- 官方 `llama-server` 可用 `-np` 多 slot 并发；部分 OpenAI 兼容运行时（如实测的 FLM）
  并发请求串行排队（2 并发墙钟 ≈ 2×单请求），`--max-parallel-requests` 在这类端点上暂无吞吐收益。
- 官方风险提示：模型和依赖未锁校验和。本包 vendor 的代码 zip sha256 见上；模型文件
  请从官方模型仓库下载并自行校验。
