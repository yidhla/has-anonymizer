// Smoke test for has-anonymizer: runs the real Host plugin hooks with a fake
// ctx/session and the real official adapter against the configured HaS
// endpoint. Run:
//   HAS_ANONYMIZER_BASE_URL=http://127.0.0.1:8080/v1 node test/plugin-smoke.mjs
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = fileURLToPath(new URL('../../.tmp-test/home', import.meta.url))
await fsp.rm(HOME, { recursive: true, force: true })
process.env.DSH_HOME = HOME
process.env.HAS_ANONYMIZER_BASE_URL = process.env.HAS_ANONYMIZER_BASE_URL || 'http://127.0.0.1:8080/v1'

const { apply } = await import('../index.js')

function makeSession(id) {
  let seq = 100
  const events = new Map()
  const surfaces = []
  return {
    id,
    surface: {
      get nodes() { return surfaces },
    },
    appended: [],
    append(type, data) {
      const s = ++seq
      events.set(s, { seq: s, type, data })
      surfaces.push(s)
      const entry = { seq: s, type, data }
      this.appended.push(entry)
      return { seq: s, type }
    },
    eventAt(s) { return events.get(s) },
    deriveEventMessage(event) { return event.data },
  }
}

function makeCtx(session) {
  const handlers = new Map()
  const injected = []
  const overlays = []
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
    },
    contextEditor: {
      async injectUserMessage(sess, message) {
        injected.push(message)
        return sess.append('user/message', message)
      },
      async applyOverlay(sess, changes) {
        overlays.push(changes)
      },
    },
  }
  return { ctx, handlers, injected, overlays }
}

const getHook = (handlers, name) => handlers.get(name)?.[0]
const textOf = (message) => message?.content?.[0]?.text || ''

const results = []
function check(name, ok, extra = '') {
  results.push([name, ok, extra])
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` :: ${extra}` : ''}`)
}

// --- Case 1: Chinese session: assemble + pre-step + guide + overlay + restore
{
  const session = makeSession('smoke-zh')
  const { ctx, handlers, injected, overlays } = makeCtx(session)
  await apply(ctx, { maskBudgetMs: 180000, charsPerSecond: 50, timeout: 120 })

  const assemble = getHook(handlers, 'system-prompt/assemble')
  const preStep = getHook(handlers, 'agent/pre-step')
  const stream = getHook(handlers, 'llm/stream')

  const presentation = {
    sections: [{ name: 'base', order: 1, text: '你是编码助手。操作员张伟，电话13866667777。' }],
    contexts: [{ name: 'env', order: 1, text: '工作目录：/workspace。用户：张伟，电话 13866667777。' }],
    variables: {},
  }
  const out = await assemble(presentation, { session }, () => Promise.resolve(presentation))
  check('assemble masks system section', out.sections[0].text !== presentation.sections[0].text, out.sections[0].text.slice(0, 90))
  check('assemble masks + renames context', out.contexts[0].name.startsWith('has-anonymizer/') && out.contexts[0].text !== presentation.contexts[0].text, out.contexts[0].text.slice(0, 90))
  check('assemble keeps variables object', typeof out.variables === 'object')

  // Pre-existing committed message: its masked view must be recorded as an overlay.
  session.append('user/message', {
    id: 'old1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '历史消息：王五的手机号是13900001111。' }],
  })

  const userMsg = {
    id: 'u1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '张伟的手机号是13866667777，请安排回访。' }],
  }
  const decision = await preStep(
    { agent: { session }, messages: [userMsg], turn: 1, step: 1 },
    () => Promise.resolve({ kind: 'enter', messages: [userMsg] }),
  )
  const maskedText = textOf(decision.messages[0])
  check('pre-step masks Chinese message', maskedText.includes('<人名[') && maskedText.includes('<电话号码['), maskedText)
  check('pre-step injects tag guide once', injected.length === 1 && textOf(injected[0]).includes('<EntityType[ID].Category.Attribute>'), textOf(injected[0]).slice(0, 40))
  check('tag guide language matches conversation', textOf(injected[0]).includes('以下文本中的部分内容已被脱敏'), textOf(injected[0]).slice(0, 30))
  check('overlay recorded', overlays.length === 1 && overlays[0].some(c => /<人名\[|<电话号码\[/.test(c.content?.[0]?.text || '')) && !/王五|13900001111/.test(JSON.stringify(overlays[0] || [])), JSON.stringify(overlays[0] || []).slice(0, 160))

  // Restore stream
  const maskedReply = `联系人：${maskedText.replace(/，.*$/, '')}。`
  async function* chunks() {
    yield { type: 'text-delta', index: 0, text: maskedReply.slice(0, 8) }
    yield { type: 'text-delta', index: 0, text: maskedReply.slice(8) }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: maskedReply } }
    yield { type: 'finish' }
  }
  const restored = []
  for await (const chunk of stream({ sessionId: session.id }, () => chunks())) restored.push(chunk)
  const restoredText = restored.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  check('stream restores tags', restoredText.includes('张伟') && restoredText.includes('13866667777') && !restoredText.includes('<人名['), restoredText)

  const stateDir = path.join(HOME, 'storages', 'has-anonymizer')
  const st = await fsp.stat(path.join(stateDir, 'smoke-zh.json'))
  check('state file mode 0600', (st.mode & 0o777) === 0o600, (st.mode & 0o777).toString(8))
  const dirSt = await fsp.stat(stateDir)
  check('state dir mode 0700', (dirSt.mode & 0o777) === 0o700, (dirSt.mode & 0o777).toString(8))
}

// --- Case 2: English session uses English type names --------------------------
{
  const session = makeSession('smoke-en')
  const { ctx, handlers, injected } = makeCtx(session)
  await apply(ctx, { maskBudgetMs: 180000, charsPerSecond: 50, timeout: 120 })
  const preStep = getHook(handlers, 'agent/pre-step')
  const enMsg = {
    id: 'e1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'John Smith lives at 12 Main Street and his phone number is 555-0100.' }],
  }
  const decision = await preStep(
    { agent: { session }, messages: [enMsg], turn: 1, step: 1 },
    () => Promise.resolve({ kind: 'enter', messages: [enMsg] }),
  )
  const maskedEn = textOf(decision.messages[0])
  check('English text uses English types', /<(person name|phone number|address)\[/.test(maskedEn), maskedEn)
  check('English session gets English tag guide', injected.length === 1 && /Some text in this conversation has been anonymized/.test(textOf(injected[0])), textOf(injected[0]).slice(0, 40))
  const state = JSON.parse(await fsp.readFile(path.join(HOME, 'storages', 'has-anonymizer', 'smoke-en.json'), 'utf8'))
  const keys = Object.keys(state.mapping)
  check('mapping keys use English types', keys.length > 0 && keys.every(k => /^<(person name|phone number|address|email address|ID number|account|password|IP address)\[/.test(k)), keys.join(', '))
}

// --- Case 3: failure path stays fail-open ------------------------------------
{
  const session = makeSession('smoke-fail')
  const { ctx, handlers, injected } = makeCtx(session)
  await apply(ctx, { baseUrl: 'http://127.0.0.1:9/v1', maskBudgetMs: 30000, timeout: 5, minChars: 12 })
  const preStep = getHook(handlers, 'agent/pre-step')
  const userMsg = {
    id: 'f1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '这是需要脱敏的一段测试文本，包含电话号码13866667777。' }],
  }
  const decision = await preStep(
    { agent: { session }, messages: [userMsg], turn: 1, step: 1 },
    () => Promise.resolve({ kind: 'enter', messages: [userMsg] }),
  )
  const texts = decision.messages.map(textOf)
  check('failure keeps original message', texts[0] === userMsg.content[0].text, texts[0])
  check('failure appends notice message', decision.messages.some(m => m.source?.kind === 'has-anonymizer' && /has-anonymizer 脱敏通知/.test(textOf(m))), texts[1]?.slice(0, 60))
  check('failure injects durable notice', injected.length === 1 && /has-anonymizer 脱敏通知/.test(textOf(injected[0])), textOf(injected[0]).slice(0, 60))
}

const failed = results.filter(([, ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
