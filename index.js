/**
 * has-anonymizer
 *
 * Independent Host plugin: automatic layered context anonymization using the
 * local HaS_Text_0209 CLI/HTTP service. It does not modify
 * @local/dsh-context-editor; the two plugins are independent.
 *
 * Layers masked before model requests:
 *   system prompt / meta-memory / skills / runtime context / injected context
 *   user + assistant text/reasoning
 *   tool-call arguments (JSON string leaves) + tool results
 * Restored on output:
 *   assistant text, reasoning, tool-call arguments
 * Kept local:
 *   original session log; per-session mapping + already-masked seq set
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

export const name = 'has-anonymizer'
export const inject = ['sessions', 'contextEditor']

const CLI_PATH = fileURLToPath(new URL('./has_text.py', import.meta.url))

// Message-source kind for everything this plugin injects into a session, and
// the kind used by earlier versions (kept so old injected notices stay
// recognizable and are never anonymized).
const SOURCE_KIND = 'has-anonymizer'
const LEGACY_SOURCE_KIND = 'has-privacy'

function isPluginSource(kind) {
  return kind === SOURCE_KIND || kind === LEGACY_SOURCE_KIND
}

// Masked runtime-context sections are renamed so the system-prompt service's
// refreshContext() cannot re-resolve them from the unmasked provider text; a
// context name without a provider is kept verbatim (this is how the service
// treats plugin-added contexts).
const MASKED_CONTEXT_PREFIX = `${SOURCE_KIND}/`

// Official skill rule (has-anonymizer v1.0.3): --type names must match the
// source text language (Chinese text -> Chinese type names; non-Chinese text ->
// English type names), and types should be concise open-set descriptions that
// do not overlap. The official eval cases use 1-5 such types per text.
const DEFAULT_TYPES_BY_LANG = {
  zh: ['人名', '电话号码', '地址', '邮箱', '身份证号', '账号', '密码', 'IP地址'],
  en: ['person name', 'phone number', 'address', 'email address', 'ID number', 'account', 'password', 'IP address'],
}

// Tag-format explanation required by the official workflow whenever masked
// text is forwarded to a model. Chinese is used for Chinese conversations and
// English otherwise (official: "adjust language to match the conversation").
const TAG_GUIDE = {
  zh: [
    '以下文本中的部分内容已被脱敏（匿名化）：敏感实体被替换成形如 <EntityType[ID].Category.Attribute> 的标签。',
    '',
    '- EntityType：实体类型（与 --type 的值一致，例如 人名、地址、电话号码）。',
    '- [ID]：数字编号。相同类型 + 相同 ID 始终指向同一个真实实体（例如每个 <人名[1]> 都是同一个人；<人名[2]> 是另一个人）。',
    '- .Category.Attribute：该实体的附加语义分类。',
    '',
    '规则：',
    '1. 回复中原样保留每一个标签——不要修改、翻译、改写、省略或展开任何标签。',
    '2. 提到被脱敏的实体时，复用原标签并使用正确的 ID。',
    '3. 不要尝试猜测标签背后的真实值。',
  ].join('\n'),
  en: [
    'Some text in this conversation has been anonymized. Sensitive entities are replaced by tags in the format <EntityType[ID].Category.Attribute>:',
    '',
    '- EntityType — the kind of entity (matches the --type value, e.g. person name, address, phone number).',
    '- [ID] — a numeric identifier. The same type + same ID always refers to the same real-world entity (e.g. every <person name[1]> is the same person; <person name[2]> is a different person).',
    '- .Category.Attribute — additional semantic classification of the entity.',
    '',
    'Rules:',
    '1. Preserve every tag exactly as-is in your response — do not modify, translate, paraphrase, omit, or expand any tag.',
    '2. When referring to an anonymized entity, reuse the original tag with the correct ID.',
    '3. Do not attempt to guess the real values behind the tags.',
  ].join('\n'),
}

class CliError extends Error {
  constructor(message, code = 'cli_error') {
    super(message)
    this.code = code
  }
}

const execFileAsync = promisify(execFile)

function log(...args) {
  try { console.error('[has-anonymizer]', ...args) } catch {}
}

function toCfg(config) {
  const c = config && typeof config === 'object' ? config : {}
  return {
    enabled: c.enabled !== false,
    // Explicit types override the official language-matched default (used as-is).
    types: Array.isArray(c.types) && c.types.length ? c.types.map(String) : null,
    baseUrl: typeof c.baseUrl === 'string' && c.baseUrl
      ? c.baseUrl
      : (process.env.HAS_ANONYMIZER_BASE_URL || process.env.HAS_PRIVACY_BASE_URL || 'http://127.0.0.1:8080/v1'),
    temperature: typeof c.temperature === 'number' ? c.temperature : 0,
    timeout: typeof c.timeout === 'number' ? c.timeout : 180,
    python: typeof c.python === 'string' && c.python
      ? c.python
      : (process.env.HAS_ANONYMIZER_PYTHON || process.env.HAS_PRIVACY_PYTHON || 'python3'),
    minChars: typeof c.minChars === 'number' ? c.minChars : 12,
    // Robustness defaults: masking must never block or break a conversation.
    // On any failure or budget overrun the plugin fails open for that step and
    // tells the model (through the context-editor plugin) that masking failed.
    maskBudgetMs: typeof c.maskBudgetMs === 'number' && c.maskBudgetMs > 0 ? c.maskBudgetMs : 45000,
    failureCooldownMs: typeof c.failureCooldownMs === 'number' && c.failureCooldownMs > 0 ? c.failureCooldownMs : 60000,
    maxCooldownMs: typeof c.maxCooldownMs === 'number' && c.maxCooldownMs > 0 ? c.maxCooldownMs : 300000,
    // Observed with the official pipeline on the NPU endpoint (8 zh types):
    // ~89 chars/s for a 1800-char text (20s) and ~62 chars/s for a 15k-char
    // text (249s, 4 chunks). 50 chars/s keeps a ~1.2x margin over the slowest
    // measured case and still lets a ~1800-char text fit the 45s budget.
    charsPerSecond: typeof c.charsPerSecond === 'number' && c.charsPerSecond > 0 ? c.charsPerSecond : 50,
  }
}

function describeError(error) {
  if (!error) return 'unknown error'
  const code = error.code || error.name || 'error'
  const message = String(error.message || error).split('\n')[0]
  return `${code}: ${message}`.slice(0, 400)
}

function briefError(error) {
  if (!error) return 'unknown error'
  const code = error.code || error.name || 'error'
  const message = String(error.message || error).split('\n')[0]
  return `${code}: ${message}`.slice(0, 160)
}

// ---- step job + circuit breaker -------------------------------------------

function newJob(cfg) {
  const now = Date.now()
  return { startedAt: now, deadline: now + cfg.maskBudgetMs, failures: [], breakerTripped: false }
}

function remainingMs(job) {
  return job ? job.deadline - Date.now() : Infinity
}

const breaker = { failures: 0, until: 0, lastReason: '' }

function breakerIsOpen() {
  return Date.now() < breaker.until
}

function breakerOk() {
  breaker.failures = 0
  breaker.until = 0
  breaker.lastReason = ''
}

function breakerFail(cfg, error) {
  breaker.failures += 1
  const base = Math.max(1000, cfg.failureCooldownMs)
  const wait = Math.min(base * Math.pow(2, Math.max(0, breaker.failures - 1)), cfg.maxCooldownMs)
  breaker.until = Date.now() + wait
  breaker.lastReason = describeError(error)
  log(`breaker open for ${wait}ms (failures=${breaker.failures})`, breaker.lastReason)
}

function recordFailure(job, error, extra = {}) {
  const item = { code: error?.code || error?.name || 'error', message: String(error?.message || error).slice(0, 240), ...extra }
  if (job) job.failures.push(item)
  return item
}

function summarizeFailures(failures) {
  if (!failures || failures.length === 0) return ''
  const counts = new Map()
  for (const f of failures) {
    const key = `${f.code}: ${f.message}`
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const parts = [...counts.entries()].slice(0, 3).map(([k, n]) => (n > 1 ? `${k} (x${n})` : k))
  return `${failures.length} 处未脱敏：${parts.join('；')}${counts.size > 3 ? '；…' : ''}`
}

// Errors that indicate the HaS backend itself is unusable (rather than a
// single text the model could not process).
const SERVICE_ERROR_CODES = new Set(['timeout', 'python_missing', 'cli_exec', 'model_unreachable', 'http_error', 'bad_response', 'empty_response'])

// Official mapping keys are semantic tags. Older/foreign mapping entries that
// do not match are kept for output restoration but never sent to the official
// CLI (whose load_mapping rejects them).
const OFFICIAL_TAG_RE = /<([^<>\[\]]+)\[(\d+)\]\.([^<>\[\].]+)\.([^<>\[\].]+)>/

function splitLegacyMapping(mapping) {
  const valid = {}
  const legacy = {}
  for (const [tag, values] of Object.entries(mapping || {})) {
    if (OFFICIAL_TAG_RE.test(tag)) valid[tag] = values
    else legacy[tag] = values
  }
  return { valid, legacy }
}

function classifyCliError(code, message) {
  if (code !== 'runtime_error') return code
  const text = String(message || '').toLowerCase()
  if (text.includes('timed out') || text.includes('timeout')) return 'timeout'
  if (text.includes('cannot connect') || text.includes('connection')) return 'model_unreachable'
  if (/returned \d{3}/.test(text) || text.includes('http error')) return 'http_error'
  if (text.includes('context full') || text.includes('output truncated') || text.includes('exceeds context')) return 'context_overflow'
  return code
}

function storageRoot() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'has-anonymizer')
}

function safeFilePart(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_')
}

function sessionFile(sessionId) {
  return path.join(storageRoot(), `${safeFilePart(sessionId)}.json`)
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

// Mirror the official has_text.lang.detect_script_lang heuristic closely enough
// to choose the type language: Han-dominant text is Chinese; everything else
// (English, French, German, Japanese, Korean, ...) uses English type names.
function detectScriptLang(text) {
  const counts = { han: 0, kana: 0, hangul: 0, latin: 0 }
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0)
    if (code >= 0x4e00 && code <= 0x9fff) counts.han += 1
    else if (code >= 0x3040 && code <= 0x30ff) counts.kana += 1
    else if (code >= 0xac00 && code <= 0xd7af) counts.hangul += 1
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) counts.latin += 1
  }
  const total = counts.han + counts.kana + counts.hangul + counts.latin
  if (!total) return null
  if (counts.kana / total > 0.15 && counts.han / total < 0.6) return 'ja'
  if (counts.hangul / total > 0.2) return 'ko'
  if (counts.han / total > 0.2 && counts.kana / total < 0.1) return 'zh'
  if (counts.latin / total > 0.4) return 'en'
  return null
}

function pickTypes(text, cfg) {
  if (configuredTypes(cfg)) return cfg.types
  return detectScriptLang(text) === 'zh' ? DEFAULT_TYPES_BY_LANG.zh : DEFAULT_TYPES_BY_LANG.en
}

function configuredTypes(cfg) {
  return Array.isArray(cfg.types) && cfg.types.length > 0 ? cfg.types : null
}

function cacheKey(text, types) {
  // Types change what hide returns, so the cache key covers the type list too.
  return sha256(`${types.join('\u0000')}\u0001${text}`)
}

function extractTags(text) {
  const out = new Set()
  const re = /<[^<>\n]{1,200}>/g
  let m
  while ((m = re.exec(text)) !== null) out.add(m[0])
  return [...out]
}

function deepFreeze(value) {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

// Already-committed messages are re-projected through the context-editor
// service's programmatic overlay API (`ctx.contextEditor.applyOverlay`).

// ---- plugin state (per session) -------------------------------------------

const stateCache = new Map()

async function loadState(sessionId) {
  const key = String(sessionId)
  if (stateCache.has(key)) return stateCache.get(key)
  let state
  try {
    const raw = await fsp.readFile(sessionFile(key), 'utf8')
    const parsed = JSON.parse(raw)
    state = {
      version: 1,
      sessionId: key,
      mapping: parsed.mapping && typeof parsed.mapping === 'object' ? parsed.mapping : {},
      maskedSeqs: Array.isArray(parsed.maskedSeqs) ? parsed.maskedSeqs.map(Number) : [],
      cache: parsed.cache && typeof parsed.cache === 'object' ? parsed.cache : {},
      tagGuideInjected: parsed.tagGuideInjected === true,
      tagGuideLang: parsed.tagGuideLang === 'zh' || parsed.tagGuideLang === 'en' ? parsed.tagGuideLang : null,
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    state = { version: 1, sessionId: key, mapping: {}, maskedSeqs: [], cache: {}, tagGuideInjected: false, tagGuideLang: null }
  }
  stateCache.set(key, state)
  return state
}

async function persistState(state) {
  const file = sessionFile(state.sessionId)
  // Mappings and cached originals are sensitive assets: directory 0700,
  // files 0600 (same protection the official save_mapping applies).
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await fsp.writeFile(temp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 })
  await fsp.chmod(temp, 0o600)
  await fsp.rename(temp, file)
}

// ---- cross-session text cache (same prompt text, stable tags) -------------

let globalCache = null

function globalCacheFile() {
  return path.join(storageRoot(), 'cache.json')
}

async function loadGlobalCache() {
  if (globalCache) return globalCache
  try {
    const parsed = JSON.parse(await fsp.readFile(globalCacheFile(), 'utf8'))
    globalCache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    globalCache = {}
  }
  return globalCache
}

async function persistGlobalCache() {
  try {
    await fsp.mkdir(storageRoot(), { recursive: true, mode: 0o700 })
    const temp = `${globalCacheFile()}.${process.pid}.${randomUUID()}.tmp`
    await fsp.writeFile(temp, JSON.stringify(globalCache), { encoding: 'utf8', mode: 0o600 })
    await fsp.chmod(temp, 0o600)
    await fsp.rename(temp, globalCacheFile())
  } catch (error) {
    log('persistGlobalCache failed', error?.message ?? error)
  }
}

function tagsOfMasked(text, mapping) {
  const tags = {}
  for (const tag of extractTags(text)) {
    if (mapping[tag] !== undefined) tags[tag] = mapping[tag]
  }
  return tags
}

function canReuse(entry, mapping) {
  if (!entry || typeof entry.masked !== 'string' || !entry.tags || typeof entry.tags !== 'object') return false
  for (const [tag, vals] of Object.entries(entry.tags)) {
    if (mapping[tag] !== undefined && !isDeepStrictEqual(mapping[tag], vals)) return false
  }
  return true
}

function entryUsable(entry, mapping, cfg) {
  if (!canReuse(entry, mapping)) return false
  if (entry.masked.trim() === '') return false
  const types = Array.isArray(entry.types) && entry.types.length ? entry.types : configuredTypes(cfg)
  if (looksLikeEntityJson(entry.masked, types)) return false
  for (const vals of Object.values(entry.tags)) {
    if (!Array.isArray(vals) || vals.length === 0) return false
  }
  if (typeof entry.origLen === 'number' && entry.origLen > 0) {
    const outLen = entry.masked.length
    if (outLen > entry.origLen * 8 + 200 || outLen < entry.origLen * 0.25 - 20) return false
  }
  return true
}

function applyReuse(entry, state) {
  for (const [tag, vals] of Object.entries(entry.tags)) {
    if (state.mapping[tag] === undefined) state.mapping[tag] = cloneJson(vals)
  }
}

// ---- HaS CLI invocation ----------------------------------------------------

async function runHide(text, state, cfg, job) {
  const budgetLeft = remainingMs(job)
  if (budgetLeft <= 500) {
    throw new CliError('脱敏时间预算已用完，跳过本次脱敏', 'budget_exceeded')
  }
  const types = pickTypes(text, cfg)
  const httpTimeoutSec = Math.max(1, Math.floor(Math.min(cfg.timeout, budgetLeft / 1000)))
  const execTimeoutMs = Math.max(1000, Math.min((cfg.timeout + 30) * 1000, budgetLeft))
  const tmpDir = path.join(storageRoot(), 'tmp')
  await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 })
  const id = randomUUID()
  const textPath = path.join(tmpDir, `${id}.txt`)
  const outPath = path.join(tmpDir, `${id}.out.txt`)
  const mapIn = path.join(tmpDir, `${id}.in.json`)
  const mapOut = path.join(tmpDir, `${id}.out.json`)
  await fsp.writeFile(textPath, text, { encoding: 'utf8', mode: 0o600 })
  // The official CLI contract: repeated --type, --file in, --output and
  // --mapping-output files out; mapping is never emitted inline.
  const args = [
    CLI_PATH, 'hide',
    ...types.flatMap(type => ['--type', type]),
    '--file', textPath,
    '--output', outPath,
    '--mapping-output', mapOut,
  ]
  const { valid: validMapping, legacy: legacyMapping } = splitLegacyMapping(state.mapping)
  if (Object.keys(validMapping).length > 0) {
    await fsp.writeFile(mapIn, JSON.stringify(validMapping), { encoding: 'utf8', mode: 0o600 })
    args.push('--mapping', mapIn)
  }
  try {
    let stdout
    try {
      ({ stdout } = await execFileAsync(cfg.python, args, {
        timeout: execTimeoutMs,
        maxBuffer: 128 * 1024 * 1024,
        env: {
          ...process.env,
          HAS_ANONYMIZER_BASE_URL: cfg.baseUrl,
          HAS_ANONYMIZER_TEMPERATURE: String(cfg.temperature),
          HAS_ANONYMIZER_TIMEOUT: String(httpTimeoutSec),
        },
      }))
    } catch (error) {
      const rawOut = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
      let parsed = null
      try { parsed = rawOut ? JSON.parse(rawOut) : null } catch {}
      if (parsed && parsed.error) {
        const err = parsed.error
        const mappedCode = classifyCliError(err.code || 'hide_failed', err.message)
        throw new CliError(`hide failed: ${err.code || 'unknown'} ${err.message || ''}`.trim(), mappedCode)
      }
      const stderr = typeof error?.stderr === 'string' ? error.stderr.trim().slice(0, 400) : ''
      const killed = error?.killed === true || error?.signal === 'SIGTERM'
      const code = killed ? 'timeout' : (error?.code === 'ENOENT' ? 'python_missing' : 'cli_exec')
      const msg = killed
        ? `has_text.py 调用超时（超过 ${execTimeoutMs}ms，已中止）`
        : `has_text.py exec failed: ${String(error?.message ?? error).split('\n')[0]}${stderr ? `; stderr: ${stderr}` : ''}`
      throw new CliError(msg, code)
    }
    let result
    try { result = JSON.parse(stdout) } catch {
      throw new CliError(`has_text.py returned non-JSON: ${String(stdout).slice(0, 300)}`, 'bad_json')
    }
    if (result.error) {
      const err = result.error || {}
      const mappedCode = classifyCliError(err.code || 'hide_failed', err.message)
      throw new CliError(`hide failed: ${err.code || 'unknown'} ${err.message || ''}`.trim(), mappedCode)
    }
    if (typeof result.output !== 'string' || !result.output) {
      throw new CliError('hide 返回缺少 output 路径', 'bad_response')
    }
    let masked, mapping
    const outputPath = typeof result.output === 'string' && result.output ? result.output : outPath
    const mappingPath = typeof result.mapping_output === 'string' && result.mapping_output ? result.mapping_output : mapOut
    try { masked = await fsp.readFile(outputPath, 'utf8') } catch (error) {
      throw new CliError(`hide output unreadable: ${error?.message ?? error}`, 'bad_response')
    }
    try { mapping = JSON.parse(await fsp.readFile(mappingPath, 'utf8')) } catch (error) {
      throw new CliError(`mapping output unreadable: ${error?.message ?? error}`, 'bad_mapping')
    }
    validateHideResult(text, masked, mapping, types)
    return { text: masked, mapping: { ...legacyMapping, ...mapping }, types }
  } finally {
    await Promise.allSettled([
      fsp.rm(textPath, { force: true }),
      fsp.rm(outPath, { force: true }),
      fsp.rm(mapIn, { force: true }),
      fsp.rm(mapOut, { force: true }),
    ])
  }
}

function shouldSkip(text, cfg) {
  if (typeof text !== 'string') return true
  const visible = text.replace(/\s+/g, '')
  if (!visible) return true
  if (visible.length < cfg.minChars) return true
  // no letters/digits/CJK: nothing for the entity model to mask
  if (!/[\p{L}\p{N}]/u.test(visible)) return true
  return false
}

function looksLikeEntityJson(text, types) {
  const s = String(text || '').trim()
  if (!s.startsWith('{')) return false
  // A NER echo is the JSON entity object itself: {"<type>":["..."], ...}.
  // Require every top-level key to be a configured type and every value to be
  // a list, so ordinary anonymized JSON text is not rejected by mistake.
  let parsed
  try { parsed = JSON.parse(s) } catch { return false }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const keys = Object.keys(parsed)
  if (keys.length === 0) return false
  const typeSet = new Set(types || [])
  if (typeSet.size === 0) {
    return keys.every(key => Array.isArray(parsed[key]))
  }
  return keys.every(key => typeSet.has(key) && Array.isArray(parsed[key]))
}

// Validate what HaS hide handed back. The 0.6B model occasionally echoes its
// NER JSON (or other garbage) instead of the anonymized text; accepting that
// would corrupt prompts/history. Such outputs are treated as a failed mask for
// this text and the original text is kept instead.
function validateHideResult(original, masked, mapping, types) {
  if (typeof masked !== 'string' || masked.trim() === '') {
    throw new CliError('hide 输出为空', 'empty_output')
  }
  if (looksLikeEntityJson(masked, types)) {
    throw new CliError('hide 输出疑似 NER JSON，拒绝作为脱敏文本', 'invalid_output')
  }
  const origLen = original.length
  const outLen = masked.length
  if (origLen > 0 && (outLen > origLen * 8 + 200 || outLen < origLen * 0.25 - 20)) {
    throw new CliError(`hide 输出长度异常（原文 ${origLen}，输出 ${outLen}）`, 'invalid_output')
  }
  const origTags = new Set(extractTags(original))
  for (const tag of extractTags(masked)) {
    if (origTags.has(tag)) continue
    const vals = mapping && mapping[tag]
    if (!Array.isArray(vals) || vals.length === 0) {
      throw new CliError(`hide 输出含不可还原的标签 ${tag.slice(0, 60)}`, 'invalid_output')
    }
  }
}

async function maskText(text, state, cfg, job) {
  if (shouldSkip(text, cfg)) return text
  const types = pickTypes(text, cfg)
  const key = cacheKey(text, types)
  const sessionEntry = state.cache?.[key]
  if (entryUsable(sessionEntry, state.mapping, cfg)) {
    applyReuse(sessionEntry, state)
    return sessionEntry.masked
  }
  if (sessionEntry) delete state.cache[key]
  const gcache = await loadGlobalCache()
  const globalEntry = gcache[key]
  if (entryUsable(globalEntry, state.mapping, cfg)) {
    applyReuse(globalEntry, state)
    state.cache = state.cache || {}
    state.cache[key] = globalEntry
    return globalEntry.masked
  }
  if (globalEntry) {
    // Drop a cached entry that failed validation (e.g. older code cached a
    // garbage hide output) instead of poisoning later requests with it.
    delete gcache[key]
    await persistGlobalCache()
  }
  if (breakerIsOpen()) {
    recordFailure(job, { code: 'breaker_open', message: `脱敏服务冷却中：${breaker.lastReason || '先前失败'}` })
    return text
  }
  // Estimate cost before spawning the CLI. HaS hide does three model calls per
  // chunk; on the NPU endpoint this is roughly charsPerSecond chars/sec. A
  // call that cannot fit the remaining step budget is skipped instead of
  // being killed mid-flight (which would also keep the NPU busy).
  const visibleChars = text.replace(/\s+/g, '').length
  const estimatedMs = 5000 + (visibleChars / cfg.charsPerSecond) * 1000
  if (estimatedMs > remainingMs(job)) {
    const err = new CliError(`文本约 ${visibleChars} 字，预计脱敏耗时超过本轮预算(${cfg.maskBudgetMs}ms)，跳过脱敏`, 'budget_estimate')
    log('maskText skipped', describeError(err))
    recordFailure(job, err, { chars: visibleChars })
    return text
  }
  try {
    const result = await runHide(text, state, cfg, job)
    state.mapping = result.mapping
    const entry = { masked: result.text, tags: tagsOfMasked(result.text, state.mapping), origLen: text.length, types: result.types }
    state.cache = state.cache || {}
    state.cache[key] = entry
    gcache[key] = entry
    await persistGlobalCache()
    return result.text
  } catch (error) {
    const visible = text.replace(/\s+/g, '')
    if (error instanceof CliError && error.code === 'empty_output' && visible.length < 40) {
      log('short OOD text left unmasked', JSON.stringify(text.slice(0, 80)))
      return text
    }
    log('maskText failed, fail-open for this text', describeError(error))
    const failure = recordFailure(job, error, { chars: visible.length })
    if (SERVICE_ERROR_CODES.has(failure.code) && job && !job.breakerTripped) {
      job.breakerTripped = true
      breakerFail(cfg, error)
    }
    return text
  }
}

async function maskTemplateText(text, state, cfg, job) {
  if (typeof text !== 'string' || !text) return text
  if (!/\{\{[^{}]+\}\}/.test(text)) return maskText(text, state, cfg, job)
  const parts = text.split(/(\{\{[^{}]+\}\})/)
  let out = ''
  for (const part of parts) {
    if (!part) continue
    if (/^\{\{[^{}]+\}\}$/.test(part)) out += part
    else out += await maskText(part, state, cfg, job)
  }
  return out
}

async function maskJsonValue(value, state, cfg, job) {
  if (typeof value === 'string') return maskText(value, state, cfg, job)
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) out.push(await maskJsonValue(item, state, cfg, job))
    return out
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = await maskJsonValue(v, state, cfg, job)
    return out
  }
  return value
}

async function maskJsonArguments(argsStr, state, cfg, job) {
  if (typeof argsStr !== 'string') return argsStr
  try {
    const obj = JSON.parse(argsStr)
    return JSON.stringify(await maskJsonValue(obj, state, cfg, job))
  } catch {
    return maskText(argsStr, state, cfg, job)
  }
}

async function maskContentBlocks(blocks, state, cfg, job) {
  if (!Array.isArray(blocks)) return blocks
  const out = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') { out.push(block); continue }
    if (block.type === 'text' || block.type === 'reasoning') {
      out.push({ ...block, text: await maskText(typeof block.text === 'string' ? block.text : '', state, cfg, job) })
    } else if (block.type === 'tool-call') {
      out.push({ ...block, arguments: await maskJsonArguments(block.arguments, state, cfg, job) })
    } else {
      out.push(block)
    }
  }
  return out
}

// ---- overlay preparation + pre-step ---------------------------------------

/**
 * Compute overlays for already-committed surface messages without committing
 * anything. The caller commits only after the whole step succeeded, so a
 * failure at any point leaves no half-masked context behind.
 */
async function collectOverlay(session, state, cfg, job) {
  const nodes = Array.from(session.surface.nodes)
  const changes = []
  const newSeqs = []
  for (const seq of nodes) {
    if (state.maskedSeqs.includes(seq)) continue
    const event = session.eventAt(seq)
    if (!event) { newSeqs.push(seq); continue }
    // system messages are masked at system-prompt/assemble before admission
    if (event.type === 'system/message') { newSeqs.push(seq); continue }
    const message = session.deriveEventMessage(event)
    // runtime context snapshots are masked at system-prompt/assemble before
    // the agent projects them; plugin-owned notices are meta text and must
    // stay readable to the model.
    if (message?.source?.kind === 'runtime-context' || isPluginSource(message?.source?.kind)) {
      newSeqs.push(seq)
      continue
    }
    if (!message || !Array.isArray(message.content)) { newSeqs.push(seq); continue }
    const masked = await maskContentBlocks(message.content, state, cfg, job)
    if (!isDeepStrictEqual(message.content, masked)) changes.push({ seq, content: masked })
    newSeqs.push(seq)
  }
  return { changes, newSeqs }
}

async function maskUserMessages(messages, state, cfg, job) {
  const out = []
  for (const m of messages) {
    // Runtime context was already anonymized at system-prompt/assemble; plugin
    // notices (tag guide, failure notice) are instructions, not user data.
    if (m?.source?.kind === 'runtime-context' || isPluginSource(m?.source?.kind)) { out.push(m); continue }
    if (!m || !Array.isArray(m.content)) { out.push(m); continue }
    const content = await maskContentBlocks(m.content, state, cfg, job)
    out.push({ ...m, content })
  }
  return out
}

// ---- failure notices (through the context-editor plugin) -------------------

const pendingNotices = new Map()
const lastInjected = new Map()
// Shared outcome of one step's system-prompt assembly, consumed by the
// agent/pre-step that follows it in the same step. Used to keep the step
// all-or-nothing: if the system prompt could not be fully masked, the
// message layer skips masking too (and vice versa the messages are dropped
// when this gate reports failure).
const stepGate = new Map()
const STEP_GATE_TTL_MS = 60000

function markStepGate(sessionId, ok, reason = '') {
  stepGate.set(sessionId, { ok, reason, at: Date.now() })
}

function consumeStepGate(sessionId) {
  const gate = stepGate.get(sessionId)
  stepGate.delete(sessionId)
  if (!gate || Date.now() - gate.at > STEP_GATE_TTL_MS) return null
  return gate
}

function failureNoticeText(reason, where) {
  return `【has-anonymizer 脱敏通知】${where ? `${where}：` : ''}本次脱敏未完成，已按整轮原子策略放弃本次脱敏，消息按原文发送（${String(reason).slice(0, 300)}）。本次发给模型的上下文可能包含未脱敏的敏感信息；请继续正常对话，不要在回复中复述敏感原文，并可在合适时提醒用户检查 HaS 脱敏服务。`
}

function noticeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  }
}

function appendNotice(messages, text) {
  if (!Array.isArray(messages)) return messages
  return [...messages, noticeMessage(text)]
}

function queuePending(sessionId, text) {
  const list = pendingNotices.get(sessionId) || []
  list.push(text)
  pendingNotices.set(sessionId, list.slice(-5))
}

function takePending(sessionId) {
  const list = pendingNotices.get(sessionId)
  if (!list || list.length === 0) return []
  pendingNotices.delete(sessionId)
  return list
}

async function injectFailureNotice(ctx, session, state, text, key, cfg) {
  const previous = lastInjected.get(session.id)
  // One durable notice per failure episode. The same failure keeps being
  // reported inline to the model on every step (ephemeral), but the session
  // must not accumulate duplicate user messages until masking fully works
  // again (see resetInjected on a clean step).
  if (previous && previous.key === key) {
    return false
  }
  try {
    const result = await ctx.contextEditor.injectUserMessage(session, noticeMessage(text))
    lastInjected.set(session.id, { key, time: Date.now() })
    if (state && result && Number.isFinite(result.seq)) {
      try {
        state.maskedSeqs.push(result.seq)
        await persistState(state)
      } catch (error) {
        log('persist injected notice seq failed', describeError(error))
      }
    }
    return true
  } catch (error) {
    log('inject failure notice failed', describeError(error))
    queuePending(session.id, text)
    return false
  }
}

function resetInjected(sessionId) {
  lastInjected.delete(sessionId)
}

// Official workflow step 2: whenever anonymized text is sent to a model, the
// tag-format explanation must accompany it. The plugin injects one durable
// user-role note per session (source has-anonymizer, never anonymized itself).
function detectConversationLang(messages) {
  let seen = null
  for (const m of messages || []) {
    if (!m || m.role !== 'user') continue
    if (m.source?.kind === 'runtime-context' || isPluginSource(m.source?.kind)) continue
    if (!Array.isArray(m.content)) continue
    const text = m.content.filter(b => b?.type === 'text').map(b => b.text ?? '').join('\n')
    const lang = detectScriptLang(text)
    if (lang === 'zh') return 'zh'
    if (lang === 'en') seen = 'en'
  }
  return seen
}

async function ensureTagGuide(ctx, session, state, decisionMessages) {
  if (state.tagGuideInjected) return false
  if (!state.mapping || Object.keys(state.mapping).length === 0) return false
  if (!state.tagGuideLang) {
    state.tagGuideLang = detectConversationLang(decisionMessages) || 'en'
  }
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: TAG_GUIDE[state.tagGuideLang] || TAG_GUIDE.en }],
    source: { kind: SOURCE_KIND },
  }
  try {
    const result = await ctx.contextEditor.injectUserMessage(session, message)
    state.tagGuideInjected = true
    if (result && Number.isFinite(result.seq)) state.maskedSeqs.push(result.seq)
    await persistState(state)
    return true
  } catch (error) {
    log('inject tag guide failed', describeError(error))
    return false
  }
}

// ---- output restoration ----------------------------------------------------

function makeRestoreTable(mapping) {
  return makeRestoreTableWith(mapping, value => String(value))
}

function makeRestoreTableWith(mapping, transform) {
  const entries = []
  for (const [k, v] of Object.entries(mapping || {})) {
    if (typeof k !== 'string' || !k) continue
    let rep = ''
    if (Array.isArray(v)) rep = v.length > 0 ? String(v[0]) : ''
    else if (v !== undefined && v !== null) rep = String(v)
    entries.push([k, transform(rep)])
  }
  entries.sort((a, b) => b[0].length - a[0].length)
  return { entries, table: new Map(entries), maxLen: entries.reduce((m, [k]) => Math.max(m, k.length), 0) }
}

function restoreAll(text, tableInfo) {
  let out = String(text ?? '')
  for (const [tag, rep] of tableInfo.entries) {
    if (out.includes(tag)) out = out.split(tag).join(rep)
  }
  return out
}

function makeTagBuffer(tableInfo) {
  let buf = ''
  const { table, maxLen } = tableInfo
  return {
    push(text) {
      buf += String(text ?? '')
      let out = ''
      while (buf.length > 0) {
        const i = buf.indexOf('<')
        if (i === -1) { out += buf; buf = ''; break }
        if (i > 0) { out += buf.slice(0, i); buf = buf.slice(i) }
        const j = buf.indexOf('>')
        if (j === -1) {
          if (buf.length > maxLen + 1) { out += buf[0]; buf = buf.slice(1); continue }
          break
        }
        const cand = buf.slice(0, j + 1)
        const hit = table.get(cand)
        if (hit !== undefined) { out += hit; buf = buf.slice(j + 1); continue }
        out += buf[0]; buf = buf.slice(1)
      }
      return out
    },
    flush() { const x = buf; buf = ''; return x },
  }
}

function restoreBlock(block, tableInfo) {
  if (!block || typeof block !== 'object') return block
  if (block.type === 'text' || block.type === 'reasoning') {
    return { ...block, text: restoreAll(block.text ?? '', tableInfo) }
  }
  if (block.type === 'tool-call') {
    return { ...block, arguments: restoreToolArguments(block.arguments ?? '', tableInfo) }
  }
  return block
}

function restoreJsonValue(value, tableInfo) {
  if (typeof value === 'string') return restoreAll(value, tableInfo)
  if (Array.isArray(value)) return value.map(item => restoreJsonValue(item, tableInfo))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = restoreJsonValue(item, tableInfo)
    return out
  }
  return value
}

function restoreToolArguments(argsStr, tableInfo) {
  if (typeof argsStr !== 'string') return argsStr
  try {
    return JSON.stringify(restoreJsonValue(JSON.parse(argsStr), tableInfo))
  } catch {
    return restoreAll(argsStr, tableInfo)
  }
}

function jsonEscapeReplacement(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
}

async function* restoreStream(iterable, mapping) {
  let tableInfo
  let toolDeltaTable
  try {
    tableInfo = makeRestoreTable(mapping)
    toolDeltaTable = makeRestoreTableWith(mapping, jsonEscapeReplacement)
  } catch (error) {
    log('restore table init failed; passing stream through', describeError(error))
    yield* iterable
    return
  }
  const buffers = new Map()
  const getBuf = (key, meta) => {
    if (!buffers.has(key)) buffers.set(key, { meta, buf: makeTagBuffer(meta.tableInfo || tableInfo) })
    return buffers.get(key)
  }
  const transformChunk = (chunk) => {
    if (chunk.type === 'text-delta') {
      const key = `text:${chunk.index}`
      const entry = getBuf(key, { kind: 'text', index: chunk.index })
      const out = entry.buf.push(chunk.text ?? '')
      return out ? [{ ...chunk, text: out }] : []
    }
    if (chunk.type === 'reasoning-delta') {
      const key = `reasoning:${chunk.index}`
      const entry = getBuf(key, { kind: 'reasoning', index: chunk.index })
      const out = entry.buf.push(chunk.text ?? '')
      return out ? [{ ...chunk, text: out }] : []
    }
    if (chunk.type === 'tool-call-delta') {
      const key = `tool:${chunk.id}`
      const entry = getBuf(key, { kind: 'tool-call', id: chunk.id, index: chunk.index, tableInfo: toolDeltaTable })
      const out = entry.buf.push(chunk.argumentsDelta ?? '')
      return out ? [{ ...chunk, argumentsDelta: out }] : []
    }
    if (chunk.type === 'block-end') {
      const block = chunk.block
      const bt = block?.type
      if (bt === 'text') buffers.delete(`text:${chunk.index}`)
      else if (bt === 'reasoning') buffers.delete(`reasoning:${chunk.index}`)
      else if (bt === 'tool-call' && block?.id) buffers.delete(`tool:${block.id}`)
      return [{ ...chunk, block: restoreBlock(block, tableInfo) }]
    }
    if (chunk.type === 'finish') {
      const out = []
      for (const [key, entry] of [...buffers.entries()]) {
        const text = entry.buf.flush()
        buffers.delete(key)
        if (!text) continue
        if (entry.meta.kind === 'text') out.push({ type: 'text-delta', index: entry.meta.index, text })
        else if (entry.meta.kind === 'reasoning') out.push({ type: 'reasoning-delta', index: entry.meta.index, text })
        else if (entry.meta.kind === 'tool-call') out.push({ type: 'tool-call-delta', index: entry.meta.index, id: entry.meta.id, argumentsDelta: text })
      }
      out.push(chunk)
      return out
    }
    return [chunk]
  }
  let degraded = false
  for await (const chunk of iterable) {
    if (degraded || !chunk || typeof chunk !== 'object') { yield chunk; continue }
    let outputs
    try {
      outputs = transformChunk(chunk)
    } catch (error) {
      // Never break the model stream because of restoration. If a chunk
      // cannot be restored, pass this and all following chunks through raw.
      log('restore chunk failed; passing stream through from here', describeError(error))
      degraded = true
      buffers.clear()
      yield chunk
      continue
    }
    for (const out of outputs) yield out
  }
}

// ---- DSH plugin entry ------------------------------------------------------

export async function apply(ctx, config) {
  const cfg = toCfg(config)
  if (!cfg.enabled) {
    log('disabled by config')
    return
  }
  async function failOpenPreStep(ctx, session, messages, error, where) {
    const reason = describeError(error)
    const text = failureNoticeText(reason, where)
    try {
      const state = await loadState(session.id)
      await injectFailureNotice(ctx, session, state, text, `${where}:${reason.slice(0, 120)}`, cfg)
    } catch (inner) {
      log('failure notice injection failed; keeping inline notice only', describeError(inner))
      queuePending(session.id, text)
    }
    return appendNotice(messages, text)
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter') return decision
    const session = payload?.agent?.session
    if (!session || typeof session.id !== 'string') return decision
    const queuedTexts = takePending(session.id)
    let messages = decision.messages
    for (const text of queuedTexts) messages = appendNotice(messages, text)
    try {
      const state = await loadState(session.id)
      for (const text of queuedTexts) {
        await injectFailureNotice(ctx, session, state, text, `queued:${sha256(text).slice(0, 16)}`, cfg)
      }
      const gate = consumeStepGate(session.id)
      if (gate && !gate.ok) {
        const reason = `系统提示词脱敏未通过（${gate.reason || '未知原因'}），按整轮原子策略放弃本轮全部脱敏`
        const text = failureNoticeText(reason, '上下文脱敏')
        log('step gate closed; skipping all masking', gate.reason || '')
        await injectFailureNotice(ctx, session, state, text, `gate:${String(gate.reason || '').slice(0, 120)}`, cfg)
        return { ...decision, messages: appendNotice(messages, text) }
      }
      if (breakerIsOpen()) {
        const reason = `脱敏服务处于失败冷却中（上次失败：${breaker.lastReason || '未知'}）`
        const text = failureNoticeText(reason, '上下文脱敏')
        await injectFailureNotice(ctx, session, state, text, 'breaker', cfg)
        return { ...decision, messages: appendNotice(messages, text) }
      }
      const job = newJob(cfg)
      const { changes, newSeqs } = await collectOverlay(session, state, cfg, job)
      const masked = await maskUserMessages(decision.messages, state, cfg, job)
      if (job.failures.length > 0) {
        // All-or-nothing: no new overlay, no masked message is committed.
        await persistState(state)
        const reason = summarizeFailures(job.failures)
        const text = failureNoticeText(reason, '上下文脱敏')
        log('masking failed; whole step stays unmasked', reason)
        await injectFailureNotice(ctx, session, state, text, `atomic:${job.failures[0].code}`, cfg)
        return { ...decision, messages: appendNotice(messages, text) }
      }
      // Persist mapping/cache first so a later persist failure cannot leave
      // committed overlays without their restore table.
      await persistState(state)
      if (changes.length > 0) await ctx.contextEditor.applyOverlay(session, changes)
      if (newSeqs.length > 0) {
        state.maskedSeqs.push(...newSeqs)
        await persistState(state)
      }
      await ensureTagGuide(ctx, session, state, decision.messages)
      breakerOk()
      resetInjected(session.id)
      let out = masked
      for (const text of queuedTexts) out = appendNotice(out, text)
      return { ...decision, messages: out }
    } catch (error) {
      breakerFail(cfg, error)
      log('pre-step anonymization failed; continuing without masking', describeError(error))
      try {
        messages = await failOpenPreStep(ctx, session, messages, error, '上下文脱敏')
      } catch (inner) {
        log('pre-step failure notice failed; continuing with original messages', describeError(inner))
      }
      return { ...decision, messages }
    }
  })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const presentation = await next()
    const session = context?.session
    if (!session || typeof session.id !== 'string') return presentation
    if (breakerIsOpen()) {
      markStepGate(session.id, false, `脱敏服务处于失败冷却中（${breaker.lastReason || '未知'}）`)
      return presentation
    }
    try {
      const state = await loadState(session.id)
      const job = newJob(cfg)
      const sections = []
      for (const section of presentation.sections || []) {
        sections.push({ ...section, text: await maskTemplateText(section.text ?? '', state, cfg, job) })
      }
      const contexts = []
      for (const item of presentation.contexts || []) {
        const name = typeof item.name === 'string' && item.name.startsWith(MASKED_CONTEXT_PREFIX)
          ? item.name
          : `${MASKED_CONTEXT_PREFIX}${item.name ?? 'context'}`
        contexts.push({ ...item, name, text: await maskTemplateText(item.text ?? '', state, cfg, job) })
      }
      const variables = {}
      for (const [key, value] of Object.entries(presentation.variables || {})) {
        variables[key] = typeof value === 'string' ? await maskText(value, state, cfg, job) : value
      }
      await persistState(state)
      if (job.failures.length > 0) {
        const reason = summarizeFailures(job.failures)
        log('system prompt masking failed; whole step stays unmasked', reason)
        markStepGate(session.id, false, reason)
        return presentation
      }
      markStepGate(session.id, true)
      return { ...presentation, sections, contexts, variables }
    } catch (error) {
      breakerFail(cfg, error)
      log('system prompt anonymization failed; continuing with original prompt', describeError(error))
      markStepGate(session.id, false, describeError(error))
      return presentation
    }
  })

  ctx.on('llm/stream', (options, next) => {
    const iterable = next()
    const sessionId = options?.sessionId
    if (!sessionId) return iterable
    return (async function* () {
      let state
      try {
        state = await loadState(String(sessionId))
      } catch (error) {
        log('loadState failed in stream; passing through', describeError(error))
        yield* iterable
        return
      }
      const mapping = state?.mapping || {}
      if (!mapping || Object.keys(mapping).length === 0) {
        yield* iterable
        return
      }
      yield* restoreStream(iterable, mapping)
    })()
  })

  log('ready (all model providers; all text layers; fail-open with context-editor notice)')
}
