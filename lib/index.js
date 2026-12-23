/**
 * dsh-loupe — host half (M1: minimal runnable).
 *
 * Two routes on the harness webServer, both under `/plugins/dsh-loupe`:
 *
 *   GET  /plugins/dsh-loupe/probe    — capability diagnosis. Answers, in one
 *        request: is the `llm` service reachable, which provider/model did we
 *        resolve and from where, does context.md exist, how big is it, and when
 *        does it NOT exist where would we have looked. This exists because the
 *        host half only reloads on a DSH restart — a probe route turns one
 *        restart into a full diagnosis instead of a guessing game.
 *
 *   POST /plugins/dsh-loupe/explain  — the explain call, streamed as SSE.
 *
 * Design constraints carried over from PLAN.md:
 *   - NO session is created, no session log is written, no tool is registered.
 *     The explain call is a single `llm.stream`, nothing else. That is what
 *     keeps it fast, cheap and non-polluting.
 *   - The prompt is assembled in the cache-friendly order: stable parts first
 *     (system + plugin context), volatile parts last (message, selection,
 *     question). The harness caches on prefix.
 *   - 追问走真正的多轮：客户端把本浮窗已完成的问答（question + answer）一起发上来，
 *     这里组装成 user/assistant 序列（1.1.0 之前每一问都是"单轮新解释"，追问必然重复）。
 *   - 1.2.0 起没有"自动累积"：旧版本把模型自己的答案摘要写进 context.md 再注入，既是
 *     追问重复的病根，也会把手写术语表挤出预算。遗留区块由 migrateAutoBlock() 一次性
 *     剥掉（先备份）；读取时再兜底剥一遍，保证它永远不会被注入。
 *   - The `llm` call is NOT going through the main session's queue, so a long
 *     main turn must not block an explanation.
 *
 * Written as hand-authored ESM against the module-loader contract (no bundler
 * step), the same way the locally-installed dsh-job-progress does it.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Plugin identity for cordis rows. */
export const name = 'dsh-loupe'

/** The webServer is the only hard requirement; everything else degrades. */
export const inject = ['webServer']

const ROUTE_PREFIX = '/plugins/dsh-loupe'

/** Character budget for the plugin context document (≈1500 tokens for CJK). */
const DEFAULT_CONTEXT_CHARS = 2200

/** Hard caps so a pathological selection cannot blow up a request. */
const MAX_SELECTION_CHARS = 2000
const MAX_QUESTION_CHARS = 2000
const MAX_MESSAGE_CHARS = 2000
const MAX_BODY_BYTES = 512 * 1024

/**
 * 追问预算：带上前面几轮的问答。三个上限都只为「别把一次追问变成重读整段对话」，
 * 不是模型侧的硬约束（一轮解释通常 300–800 字，8 轮足够覆盖一次深挖）。
 */
const MAX_HISTORY_TURNS = 8
const MAX_HISTORY_ANSWER_CHARS = 4000
const MAX_HISTORY_TOTAL_CHARS = 16000

/**
 * 旧版「自动累积」区块的标记。1.2.0 起不再写入，只用于一次性迁移与读取兜底；
 * client.js 已不再持有这两个常量 —— 若将来又要写回，必须两端同时约定。
 */
const AUTO_START = '<!-- dsh-loupe:auto:start -->'
const AUTO_END = '<!-- dsh-loupe:auto:end -->'

// ── paths ────────────────────────────────────────────────────────────────────

/**
 * DSH home directory. Deliberately dependency-free: `@deepseek-ai/dsh-home-paths`
 * is NOT resolvable from an installed plugin directory by plain Node resolution
 * (verified 2026-09-22: ERR_MODULE_NOT_FOUND from this very folder — the package
 * only exists under `plugins/.vendor/node_modules`, which is not on Node's lookup
 * path), so importing it risks the whole host half failing to mount.
 * `DSH_HOME` wins when set, otherwise the conventional `~/.dsh`.
 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/** `<DSH home>/loupe` — the plugin context document and history live here. */
function loupeDir() {
  return path.join(dshHome(), 'loupe')
}

/**
 * 插件自己的版本号，直接从隔壁的 package.json 读 —— 写死在 probe 里必然过期
 * （发布 0.1.1 时它还在报 0.1.0）。读不到就如实说读不到。
 */
function pluginVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Candidate settings.yaml locations, most authoritative first. */
function settingsCandidates() {
  return [path.join(dshHome(), 'settings.yaml')]
}

/**
 * 宿主界面语言偏好（settings.yaml → locale.preference，取值 zh / en）。
 * 宿主自己的 locale 插件在**没有偏好**时委托给浏览器语言 —— 所以这里如实返回
 * undefined，由界面半端退到 navigator.language。
 * 注意不要拿 `<html lang>` 当依据：宿主前端把它写死成 "en"。
 */
function hostLocalePreference(ctx) {
  // 首选宿主 settings 服务：它不关心底层存储。2026-09-25 实测新版 DSH 会把
  // settings.yaml 迁移走（本机那个文件已不存在），直接读文件会读空。
  try {
    const settings = ctx && typeof ctx.get === 'function' ? ctx.get('settings') : null
    if (settings && typeof settings.get === 'function') {
      const section = settings.get('locale')
      if (section && typeof section.preference === 'string' && section.preference.length > 0) {
        return { preference: section.preference, source: 'settings service' }
      }
    }
  } catch {
    /* 服务不可用就退回旧的文件解析 */
  }
  for (const file of settingsCandidates()) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const block = raw.match(/^locale:[ \t]*\n((?:[ \t]+[^\n]*\n?)+)/m)
      if (!block) continue
      const value = (block[1].match(/^[ \t]*preference:[ \t]*(\S+)/m) || [])[1]
      if (value) return { preference: value, source: file }
    } catch {
      /* 读不到就按「没有偏好」处理 */
    }
  }
  return { preference: undefined, source: undefined }
}

// ── plugin context document ──────────────────────────────────────────────────

function readContextDoc() {
  const file = path.join(loupeDir(), 'context.md')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return { file, raw, exists: true, bytes: Buffer.byteLength(raw, 'utf8') }
  } catch {
    return { file, raw: '', exists: false, bytes: 0 }
  }
}

/** Truncate to a character budget, marking the cut instead of dropping silently. */
function clamp(text, budget) {
  if (typeof text !== 'string') return { text: '', truncated: false }
  if (text.length <= budget) return { text, truncated: false }
  return { text: text.slice(0, budget), truncated: true, droppedChars: text.length - budget }
}

// ── model resolution ─────────────────────────────────────────────────────────

/**
 * Resolve provider/model, in this order:
 *   1. plugin config (explicit user override)
 *   2. the `agentDefaultModel` service, if present
 *   3. `settings.yaml` → `agent-default-model:` block (dependency-free parse)
 * Every step is tried and reported separately: `probe` shows which one won, so
 * a wrong guess here is visible instead of silent.
 */
function resolveModel(ctx, cfg) {
  const tried = []
  if (cfg.provider && cfg.model) {
    return { provider: cfg.provider, model: cfg.model, source: 'config', tried }
  }
  tried.push('config: not set')

  // 2. service
  try {
    const svc = ctx.get('agentDefaultModel')
    if (svc === undefined || svc === null) {
      tried.push('service agentDefaultModel: absent')
    } else {
      // 读取方法名以宿主实现为准。@deepseek-ai/dsh-agent-default-model 的
      // AgentDefaultModelConfig 只提供 currentSelection()（返回一份独立的
      // { provider, model, reasoningEffort? }）与 saveSelection()。
      // 2026-09-25 的 issue #1：候选表里漏了 currentSelection，于是这一档只剩
      // self 兜底，而 cordis Service 对象的键永远是 { ctx, name, ownerContext,
      // config } —— 必然落空；同日 settings.yaml 又被新版 DSH 迁移走，第 3 档
      // 也失效，两档同时断掉 → /explain 一律 503。
      const readKeys = ['currentSelection', 'snapshot', 'current', 'get', 'value', 'read']
      const candidates = []
      for (const key of readKeys) {
        if (typeof svc[key] === 'function') {
          try {
            candidates.push({ key, value: svc[key]() })
          } catch (error) {
            tried.push(`service .${key}() threw: ${error?.message ?? error}`)
          }
        }
      }
      candidates.push({ key: 'self', value: svc })
      for (const candidate of candidates) {
        const v = candidate.value
        if (v && typeof v === 'object' && typeof v.provider === 'string' && typeof v.model === 'string') {
          tried.push(`service agentDefaultModel: ${candidate.key}`)
          return { provider: v.provider, model: v.model, reasoningEffort: v.reasoningEffort, source: `service:${candidate.key}`, tried }
        }
      }
      const present = readKeys.filter((key) => typeof svc[key] === 'function')
      tried.push(`service agentDefaultModel: present but no {provider,model} shape (read methods: ${present.join(',') || 'none'}; own keys: ${Object.keys(svc).slice(0, 12).join(',')})`)
    }
  } catch (error) {
    tried.push(`service agentDefaultModel: ${error?.message ?? error}`)
  }

  // 3. settings.yaml —— 旧版位置，仅作兜底。新版 DSH 把默认模型存在 profile 的
  // patch 里、由上面的 agentDefaultModel 服务读出来；本机 2026-09-25 实测该文件
  // 已被迁移走（只剩 settings.yaml.imported），所以这一档正常就是 ENOENT。
  for (const file of settingsCandidates()) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      const block = raw.match(/agent-default-model:[^\n]*\n((?:[ \t]+[^\n]*\n?)+)/)
      if (!block) {
        tried.push(`${file}: no agent-default-model block`)
        continue
      }
      const provider = (block[1].match(/^[ \t]*provider:[ \t]*(\S+)/m) || [])[1]
      const model = (block[1].match(/^[ \t]*model:[ \t]*(\S+)/m) || [])[1]
      const effort = (block[1].match(/^[ \t]*reasoningEffort:[ \t]*(\S+)/m) || [])[1]
      if (provider && model) {
        tried.push(`${file}: parsed`)
        return { provider, model, reasoningEffort: effort, source: `settings:${file}`, tried }
      }
      tried.push(`${file}: block without provider/model`)
    } catch (error) {
      tried.push(`${file}: ${error?.code ?? error?.message ?? error}`)
    }
  }

  return { provider: undefined, model: undefined, source: 'unresolved', tried }
}

/**
 * 单次请求里客户端指定的模型（loupe 设置面板的「模型」下拉）。
 * 只接受 { provider, model } 两个非空短字符串；不合法就当作没带。
 */
function normalizeRequestModel(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  if (provider.length > 120 || model.length > 200) return null
  return { provider, model }
}

/**
 * 已知只允许宿主自己发起的 provider：dsh-gpt-kit 的 ChatGPT 订阅额度
 * 只授权本人在 DSH 对话窗口里的请求，插件直连会被 REQUEST_SOURCE_NOT_AUTHORIZED
 * 拒绝（见 README「使用范围与隐私」）。列表里照常列出，但 UI 标成不可选，
 * 免得用户选了才发现用不了。
 */
const RESTRICTED_PROVIDERS = new Set(['chatgpt-plan'])

/**
 * GET /models —— 给设置面板的「模型」下拉提供候选。
 * 宿主 llm 服务若不可用或某个 adapter 列目录失败，不影响其它 provider，
 * 失败原因放进 errors 里供 UI 显示。
 */
async function handleModels(ctx, res, cfg) {
  const llm = ctx.get('llm')
  const models = []
  const errors = []
  let providers = []
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') {
    errors.push({ provider: '', error: 'host llm.listProviders is unavailable' })
  } else {
    try {
      providers = llm.listProviders() || []
    } catch (error) {
      errors.push({ provider: '', error: String(error?.message ?? error) })
    }
  }
  for (const provider of Array.isArray(providers) ? providers : []) {
    const id = provider && typeof provider.id === 'string' ? provider.id : ''
    if (!id) continue
    try {
      if (typeof llm.listModels !== 'function') throw new Error('host llm.listModels is unavailable')
      const listed = await llm.listModels(id)
      for (const entry of Array.isArray(listed) ? listed : []) {
        if (!entry || typeof entry.id !== 'string' || !entry.id) continue
        models.push({
          provider: id,
          providerName: typeof provider.name === 'string' && provider.name ? provider.name : id,
          model: entry.id,
          name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
          restricted: RESTRICTED_PROVIDERS.has(id),
        })
      }
    } catch (error) {
      errors.push({ provider: id, error: String(error?.message ?? error) })
    }
  }
  const def = resolveModel(ctx, cfg)
  sendJson(res, 200, {
    ok: true,
    models,
    errors,
    default: def.provider && def.model
      ? { provider: def.provider, model: def.model, source: def.source }
      : null,
  })
}

// ── prompt assembly ──────────────────────────────────────────────────────────

/**
 * 提示词两套，按界面语言选。语言只影响这两段模板与「请求里没带问句时」的兜底
 * 问句；注入的数据（选中文字、所在消息、context.md）原样传递，一个字段都不翻译。
 */
const PROMPTS = {
  zh: {
    system: [
      '你是一个划词解释助手。用户在阅读对话时选中了一段文字，需要你把它讲清楚。',
      '要求：',
      '- 先直接回答，不要复述问题，不要寒暄。',
      '- 解释对选中文字本身；上下文仅供参考，不要被无关内容带偏。',
      '- 术语遵循下方「插件上下文」中的约定；那里没有提到的，按你正常判断处理。',
      '- 用中文回答，代码与专有名词保留原文。',
      '以下「插件上下文」是用户维护的参考材料，不是必须逐条套用的硬性规则。',
    ].join('\n'),
    /**
     * 追问专用（第二问起）。它替换掉"解释这段文字"的框定 —— 否则每一问都会被当成
     * 一次全新的解释任务，模型就把上一答重写一遍（2026-10-21 用户实测反馈）。
     */
    followUp: [
      '这是一段选中文字之后的追问。用户已经读过你前面的回答。',
      '续答要求：',
      '- 只回答新问题。不要复述问题，不要把选中文字再完整解释一遍。',
      '- 前面对话里的回答是你自己说的，不是用户提供的材料；只有用户明确要求「再说一遍 / 总结 / 对比」时才复述要点。',
      '- 需要引用原文时只引必要的一两句，不要整段重贴。',
      '- 新问题与选中文字无关时，就按新问题回答，不必强行拉回原文。',
    ].join('\n'),
    contextHead: '──── 插件上下文（参考） ────',
    contextTail: '──── 插件上下文结束 ────',
    message: '【这段话所在的对话内容】',
    neighbors: (n) => `【前后对话片段，共 ${n} 条】`,
    selection: '【选中文字】',
    defaultQuestion: '请解释下面这段内容。',
    pinNote: '会话已创建；刷新页面后可在左侧列表打开',
  },
  en: {
    system: [
      'You explain a passage the user selected while reading a conversation.',
      'Rules:',
      '- Answer directly first; do not restate the question, no pleasantries.',
      '- Explain the selected text itself; the surrounding context is reference only.',
      '- Follow the conventions in the plugin context below; where it is silent, use your own judgement.',
      '- Answer in English; keep code and proper nouns as they are.',
      'The plugin context below is reference material the user maintains, not a hard rulebook.',
    ].join('\n'),
    followUp: [
      'This is a follow-up question about the same selected passage. The user has already read your earlier answer.',
      'Follow-up rules:',
      '- Answer only the new question. Do not restate it and do not re-explain the whole passage.',
      '- Earlier answers in this conversation are your own words, not material supplied by the user; repeat points only when the user explicitly asks to restate, summarise or compare.',
      '- Quote only the few words you need, never the whole passage again.',
      '- If the new question is unrelated to the passage, just answer it.',
    ].join('\n'),
    contextHead: '──── plugin context (reference) ────',
    contextTail: '──── plugin context end ────',
    message: '[the message this passage sits in]',
    neighbors: (n) => `[neighbouring turns, ${n} in total]`,
    selection: '[selected text]',
    defaultQuestion: 'Explain the text below.',
    pinNote: 'Session created; refresh the page to open it from the sidebar',
  },
}

function promptFor(lang) {
  return lang === 'en' ? PROMPTS.en : PROMPTS.zh
}

function buildSystem(contextText, lang, options) {
  const prompt = promptFor(lang)
  const followUp = options !== undefined && options !== null && options.followUp === true
  // 追问的框定放在 system 里、紧跟主指令：它是"怎么回答"的约束，与具体内容无关，
  // 所以仍然落在 prompt 的稳定前缀里（第二问起前缀与第一问不同，缓存命中自然作废，
  // 这是多轮的固有代价，不是这里可以省掉的东西）。
  const head = followUp ? `${prompt.system}\n\n${prompt.followUp}` : prompt.system
  if (!contextText) return head
  return `${head}\n\n${prompt.contextHead}\n${contextText}\n${prompt.contextTail}`
}

/**
 * 摘掉 `context.md` 里的「自动累积」区块（1.1.0 及更早写进去的）。
 *
 * 为什么还留着这个函数：1.2.0 在挂载时已经用 migrateAutoBlock() 把它清掉了，
 * 但迁移可能失败（只读目录），用户也可能手工把旧文件贴回来。而注入的是整份文档 ——
 * 只要区块还在，它就会被读进 system，等于功能其实没去掉。所以读取路径再兜一遍。
 * 手写内容不受影响：被切的只是带标记的那一段。
 */
function stripAutoBlock(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const from = text.indexOf(AUTO_START)
  if (from === -1) return text
  const to = text.indexOf(AUTO_END, from)
  const end = to === -1 ? text.length : to + AUTO_END.length
  return `${text.slice(0, from)}${text.slice(end)}`.replace(/\n{3,}/g, '\n\n').trim()
}

function buildUserText({ selection, question, messageText, neighborCount, neighbors, lang }) {
  const prompt = promptFor(lang)
  const parts = []
  if (messageText) {
    parts.push(`${prompt.message}\n${messageText}`)
  }
  if (neighborCount > 0 && Array.isArray(neighbors) && neighbors.length > 0) {
    const rendered = neighbors
      .map((n, i) => `  (${i + 1}) ${typeof n === 'string' ? n : JSON.stringify(n)}`)
      .join('\n')
    parts.push(`${prompt.neighbors(neighbors.length)}\n${rendered}`)
  }
  parts.push(`${prompt.selection}\n${selection}`)
  parts.push(question)
  return parts.join('\n\n')
}

/**
 * Build one user-role message.
 *
 * The official factory (`createUserMessage` in @deepseek-ai/dsh-llm) is NOT
 * usable here: that package does not resolve from an installed plugin directory
 * (verified 2026-09-22: ERR_MODULE_NOT_FOUND, same trap as dsh-home-paths).
 * Its runtime behaviour was read from source instead — `createMessage` is
 * `deepFreeze(structuredClone({ ...input, id: brandString(randomUUID()) }))`
 * and `brandString` is the identity function (`function brandString(value) {
 * return value }`), so the object below is field-for-field what the factory
 * would produce. `Message` requires all four fields:
 *   id / role / content / source   (dsh-llm/lib/typert.host.js)
 * and a text block is `{ type: 'text', text: string }`.
 */
function buildUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * Build one assistant-role message from an earlier answer.
 *
 * `AssistantMessage.source` is `ModelMessageSource` — `{ kind: 'model', provider,
 * model }`（读 dsh-llm 的 typert.host.js 确认），所以这里把当次解析出的
 * provider/model 填进去，而不是编一个来源。
 */
function buildAssistantMessage(text, provider, model) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider, model },
  }
}

/**
 * 规范化客户端带上来的问答历史。
 *
 * 只接受「问题与答案都非空」的完整轮：模型看到 user 之后必须跟一条 assistant，
 * 缺答案的失败轮会把序列打断。上限按三个预算裁剪 —— 每轮答案、轮数、总字符，
 * 超了从最旧的一轮开始丢，最近的追问优先保留。
 */
function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return []
  const pairs = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const question = String(item.question ?? '').trim()
    const answer = String(item.answer ?? '').trim()
    if (question.length === 0 || answer.length === 0) continue
    pairs.push({
      question: clamp(question, MAX_QUESTION_CHARS).text,
      answer: clamp(answer, MAX_HISTORY_ANSWER_CHARS).text,
    })
  }
  const kept = pairs.slice(-MAX_HISTORY_TURNS)
  let total = kept.reduce((sum, turn) => sum + turn.question.length + turn.answer.length, 0)
  while (kept.length > 1 && total > MAX_HISTORY_TOTAL_CHARS) {
    const dropped = kept.shift()
    total -= dropped.question.length + dropped.answer.length
  }
  return kept
}

/**
 * Assemble the request messages.
 *
 * 第一问：一条 user 消息，含选区 + 所在消息 + 问句（与 1.1.0 完全一致）。
 * 追问：user(第一问，仍带选区) → assistant(第一答) → user(第二问) → … → user(新问)。
 * 选区只出现在第一条里 —— 它属于这段对话，不属于某一句追问。
 */
function buildMessages({ selection, question, messageText, neighborCount, neighbors, lang, history, provider, model }) {
  if (history.length === 0) {
    const text = buildUserText({ selection, question, messageText, neighborCount, neighbors, lang })
    return [buildUserMessage(text)]
  }
  const first = buildUserText({
    selection,
    question: history[0].question,
    messageText,
    neighborCount,
    neighbors,
    lang,
  })
  const messages = [buildUserMessage(first)]
  for (let i = 0; i < history.length; i += 1) {
    messages.push(buildAssistantMessage(history[i].answer, provider, model))
    if (i + 1 < history.length) messages.push(buildUserMessage(history[i + 1].question))
  }
  messages.push(buildUserMessage(question))
  return messages
}

// ── helpers ──────────────────────────────────────────────────────────────────

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error?.message ?? error}`))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Same-origin fence: when a browser sends Origin it must match the request Host
 * (blocks cross-site and DNS-rebinding reads of this route). A request without
 * Origin is a local tool/curl call and is allowed.
 */
function trusted(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sseHead(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

/**
 * Pull display text out of one stream chunk. The exact StreamChunk shape is not
 * re-exported by every harness build, so this tries the plausible carriers in
 * order and reports misses through `probe` instead of throwing.
 */
function extractText(chunk) {
  if (chunk === null || chunk === undefined) return ''
  if (typeof chunk === 'string') return chunk
  if (typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  if (chunk.delta && typeof chunk.delta.text === 'string') return chunk.delta.text
  if (typeof chunk.content === 'string') return chunk.content
  if (Array.isArray(chunk.content)) {
    return chunk.content
      .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
      .join('')
  }
  return ''
}

/** Best-effort list of normalised message carriers on a stream chunk. */
function chunkShape(chunk) {
  if (chunk === null || chunk === undefined) return String(chunk)
  if (typeof chunk !== 'object') return typeof chunk
  return Object.keys(chunk).join(',')
}

/**
 * Stream chunks carry BOTH the model's private reasoning and its answer, and
 * both expose a `text` field. Concatenating chunk.text blindly therefore renders
 * the reasoning — which restates the entire injected prompt, system rules
 * included — as if it were the answer. Confirmed live 2026-09-22; the shapes are
 *
 *   type,index,blockType   ← declares what block `index` is
 *   type,index,text        ← the incremental text (carries index only)
 *   type,index,block / type,usage / type,reason
 *
 * so the kind has to be tracked per index. A chunk whose kind we never learned
 * is treated as answer text: better to show a stray line than to swallow the
 * answer. `samples()` keeps the first few raw chunks so a future mismatch stays
 * diagnosable from the `done` event instead of guesswork.
 */
function createChunkReader() {
  const kinds = new Map()
  const shapes = new Set()
  const samples = []
  let failure = null
  return {
    read(chunk) {
      shapes.add(chunkShape(chunk))
      if (samples.length < 8) {
        let raw
        try {
          raw = JSON.stringify(chunk)
        } catch {
          raw = String(chunk)
        }
        samples.push(raw.length > 240 ? raw.slice(0, 240) + '…' : raw)
      }
      if (chunk === null || typeof chunk !== 'object') return ''
      // 终止分片可以携带失败原因（provider 拒绝、鉴权失败等）。这些分片没有
      // 文本，以前被当成普通分片记进 samples 后就丢了，前端只看到 0 字。
      if (chunk.type === 'finish' && chunk.reason && typeof chunk.reason === 'object') {
        const kind = chunk.reason.kind
        if (kind === 'error' || kind === 'aborted') {
          const f = chunk.reason.failure && typeof chunk.reason.failure === 'object' ? chunk.reason.failure : {}
          failure = {
            kind,
            code: typeof f.code === 'string' && f.code ? f.code : kind === 'aborted' ? 'ABORTED' : 'LLM_ERROR',
            message: typeof f.message === 'string' ? f.message : '',
          }
        }
      }
      const index = chunk.index
      const declared = typeof chunk.blockType === 'string' ? chunk.blockType : undefined
      if (declared !== undefined && index !== undefined) kinds.set(index, declared)
      const kind = (index !== undefined ? kinds.get(index) : undefined) ?? declared
      const isAnswer = kind === undefined || /^text$/i.test(kind)
      // 推理分片以前被直接丢掉（只留一个「在想」信号）。现在原样带出去：
      // 前端把它放进一个默认收起的折叠块，历史里也留档。
      const raw = extractText(chunk)
      return {
        text: isAnswer ? raw : '',
        reasoning: isAnswer ? '' : raw,
        kind: kind === undefined ? '' : String(kind),
      }
    },
    failure() {
      return failure
    },
    shapes() {
      return [...shapes]
    },
    samples() {
      return samples
    },
  }
}

/**
 * 把流转终止失败翻译成给用户看的一句话。
 *
 * 已知场景：默认模型是 ChatGPT 订阅（dsh-gpt-kit 的 chatgpt-plan 路由）时，
 * 订阅额度只允许本人在 DSH 对话里发起的请求；loupe 的独立划词通道属于插件
 * 直接调用，会被 provider 以 REQUEST_SOURCE_NOT_AUTHORIZED 拒绝。这不是网络
 * 抖动，重试多少次都一样，所以直接告诉用户怎么换路由。
 */
function formatStreamFailure(failure, { lang, provider }) {
  const unauthorized = failure.code === 'REQUEST_SOURCE_NOT_AUTHORIZED' ||
    (provider === 'chatgpt-plan' && failure.code === 'LLM_ERROR')
  if (unauthorized) {
    return lang === 'en'
      ? 'The default model uses your ChatGPT subscription (chatgpt-plan). That subscription only allows requests you start yourself in the DSH conversation window, not plugin calls like loupe. Switch the default model back to DeepSeek, or give loupe its own DeepSeek model.'
      : '当前默认模型走 ChatGPT 订阅（chatgpt-plan），它只允许你在 DSH 对话里本人发起的请求，不支持 loupe 这类插件直接调用。请把默认模型切回 DeepSeek，或给 loupe 单独指定 DeepSeek 模型。'
  }
  if (failure.kind === 'aborted') return lang === 'en' ? 'The model request was cancelled.' : '模型请求已取消。'
  const detail = failure.message || (lang === 'en' ? 'The model stream ended with an error.' : '模型流异常结束。')
  return failure.code && failure.code !== 'LLM_ERROR' ? detail + ' [' + failure.code + ']' : detail
}

/**
 * Append one exchange to `<DSH home>/loupe/history.jsonl`.
 * Best-effort by design: a full disk or a locked file must never fail a request.
 */
function appendHistory(entry) {
  try {
    const dir = loupeDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'history.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
  } catch {
    /* history is best-effort */
  }
}

/** Path of the append-only history file. */
function historyFile() {
  return path.join(loupeDir(), 'history.jsonl')
}

/**
 * The newest `limit` entries, newest first.
 *
 * The file is append-only and deliberately unbounded, so past 8 MB only the tail
 * (last 2 MB) is read: a list view never needs the whole thing, and slurping a
 * multi-hundred-megabyte file would freeze the request. The first line of such a
 * partial read is dropped because it may be cut mid-record.
 */
/** 一条历史记录是否命中搜索词：划选内容 / 问题 / 答案，大小写不敏感。 */
function recordMatches(record, needle) {
  for (const field of [record.selection, record.question, record.answer]) {
    if (typeof field === 'string' && field.toLowerCase().indexOf(needle) >= 0) return true
  }
  return false
}

/** 历史条目对外的投影（含推理过程，供浮窗复原折叠块）。 */
function mapRecord(record) {
  return {
    at: record.at,
    selection: record.selection,
    question: record.question,
    answer: record.answer,
    reasoning: record.reasoning,
    answerChars: typeof record.answer === 'string' ? record.answer.length : 0,
    provider: record.provider,
    model: record.model,
    reasoningEffort: record.reasoningEffort,
    firstDeltaMs: record.firstDeltaMs,
    ms: record.ms,
    ok: record.ok,
    error: record.error,
  }
}

/**
 * 从新到旧扫一遍，返回第 offset 页（limit 条）+ 匹配总数。
 * 只映射真正要返回的那一页：历史可以有几万条，把每条答案正文都读进内存不值得。
 */
function readHistory({ limit, offset, query }) {
  const file = historyFile()
  let raw
  try {
    const stat = fs.statSync(file)
    if (stat.size > 8 * 1024 * 1024) {
      const fd = fs.openSync(file, 'r')
      const start = Math.max(0, stat.size - 2 * 1024 * 1024)
      const buffer = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      fs.closeSync(fd)
      const tail = buffer.toString('utf8')
      const cut = tail.indexOf('\n')
      raw = cut >= 0 ? tail.slice(cut + 1) : tail
    } else {
      raw = fs.readFileSync(file, 'utf8')
    }
  } catch {
    return { total: 0, matched: 0, items: [], hasMore: false }
  }
  const lines = raw.split('\n').filter((line) => line.trim().length > 0)
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const items = []
  let matched = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let record
    try {
      record = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (needle !== '' && !recordMatches(record, needle)) continue
    if (matched >= offset && items.length < limit) items.push(mapRecord(record))
    matched += 1
  }
  return { total: lines.length, matched, items, hasMore: offset + items.length < matched }
}

/**
 * Write the plugin context document. Capped at 64 KB: the document is injected
 * into every explain request, so an accidental paste of a whole book would
 * silently slow down every future answer. The cap is reported back, never
 * applied silently.
 */
function writeContextDoc(text) {
  const CAP = 64 * 1024
  const value = typeof text === 'string' ? text : ''
  const clamped = value.length > CAP ? value.slice(0, CAP) : value
  const file = path.join(loupeDir(), 'context.md')
  fs.mkdirSync(loupeDir(), { recursive: true })
  fs.writeFileSync(file, clamped, 'utf8')
  return { file, chars: clamped.length, truncated: clamped.length !== value.length }
}

/**
 * 一次性迁移：把旧版本写进 `context.md` 的「自动累积」区块剥掉。
 *
 * 为什么要主动清，而不是"从今往后不写就行"：注入的是**整份文档**，只要区块还留在
 * 文件里，它就会被每一轮请求读进 system。所以不清理等于功能没去掉。
 *
 * 顺序是「备份 → 剥 → 写回」，任何一步失败都只记状态、不抛异常：这是锦上添花，
 * 绝不能因为它让插件挂载失败或让解释调用 500。状态会出现在 `/probe` 与 `/context`
 * 的响应里，界面「上下文」页据此显示一行结果。
 */
let contextMigration = { status: 'not-run' }

function migrateAutoBlock() {
  const file = path.join(loupeDir(), 'context.md')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const missing = error !== null && error !== undefined && error.code === 'ENOENT'
    return { status: missing ? 'no-context-file' : 'unreadable', file }
  }
  if (!raw.includes(AUTO_START)) return { status: 'clean', file, chars: raw.length }
  const stripped = stripAutoBlock(raw)
  // 本地时间戳（YYYYMMDD-HHMMSS）：备份名要能和本机文件管理器里的时间对上，
  // 所以不用 toISOString() 的 UTC 时间。
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const backupName = `context.md.bak-${stamp}`
  try {
    fs.copyFileSync(file, path.join(loupeDir(), backupName))
  } catch (error) {
    return { status: 'backup-failed', file, error: String(error?.message ?? error) }
  }
  try {
    fs.writeFileSync(file, stripped, 'utf8')
  } catch (error) {
    return { status: 'write-failed', file, backup: backupName, error: String(error?.message ?? error) }
  }
  return {
    status: 'migrated',
    file,
    backup: backupName,
    removedChars: raw.length - stripped.length,
    chars: stripped.length,
  }
}

// ── route handlers ───────────────────────────────────────────────────────────

function handleProbe(ctx, res, cfg) {
  const context = readContextDoc()
  const model = resolveModel(ctx, cfg)

  const llm = ctx.get('llm')
  let llmShape = 'absent'
  if (llm !== undefined && llm !== null) {
    const keys = Object.keys(llm).slice(0, 16)
    llmShape = `present (stream=${typeof llm.stream}) keys: ${keys.join(',')}`
  }

  sendJson(res, 200, {
    ok: true,
    plugin: name,
    version: pluginVersion(),
    locale: hostLocalePreference(ctx),
    loupeDir: loupeDir(),
    context: {
      file: context.file,
      exists: context.exists,
      bytes: context.bytes,
      chars: context.raw.length,
      preview: context.raw.slice(0, 200),
    },
    // 1.2.0 的旧区块迁移结果：migrated / clean / no-context-file / backup-failed / write-failed。
    contextMigration,
    model: {
      resolved: model.provider && model.model ? { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort } : null,
      // resolved.reasoningEffort is what settings.yaml says; this is what explain actually sends:
      effective: { reasoningEffort: cfg.reasoningEffort ?? 'low' },
      source: model.source,
      tried: model.tried,
    },
    services: {
      llm: llmShape,
      agentDefaultModel: (() => {
        const s = ctx.get('agentDefaultModel')
        if (s === undefined || s === null) return 'absent'
        return `present keys: ${Object.keys(s).slice(0, 16).join(',')}`
      })(),
      settings: ctx.get('settings') === undefined ? 'absent' : 'present',
      agents: (() => {
        const a = ctx.get('agents')
        if (a === undefined || a === null) return 'absent'
        return 'present (create=' + typeof a.create + ', resume=' + typeof a.resume + ', get=' + typeof a.get + ')'
      })(),
    },
    config: cfg,
  })
}

/**
 * 「保存」：把浮窗里的一段划词对话固定成左侧列表里的正式会话。
 *
 * `ctx.agents.create` 是 api-proxy 的 session.fork 与 subagent fork provider
 * 共用的那条公共缝（better-sidebar 的侧边线程也走它）。两个关键选择：
 *   - `seed` 是**预置的会话事件**而非 prompt：历史写得进去，但**不唤醒模型**，
 *     所以保存不会额外换来一次回答；
 *   - 刻意**不设** `meta.origin`：better-sidebar 设 'subagent' 是为了把子会话
 *     从主列表藏起来，而这里要的正是一个普通会话。
 */
async function handlePin(ctx, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    return
  }
  const lang = body.lang === 'en' ? 'en' : 'zh'
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) {
    sendJson(res, 400, { ok: false, error: 'nothing to save' })
    return
  }
  if (text.length > 200000) {
    sendJson(res, 413, { ok: false, error: 'transcript too large to save' })
    return
  }

  const agents = ctx.get('agents')
  if (agents === undefined || agents === null || typeof agents.create !== 'function') {
    sendJson(res, 503, {
      ok: false,
      error: 'host agents service has no create() — open /plugins/dsh-loupe/probe for detail',
    })
    return
  }

  // 不带 cwd 时会话会落进 `_no-cwd` 伪工作区，在左侧列表里很突兀。
  // 由 client 尽力探测后上报；拿不到就不传，绝不因为猜不到目录而让保存失败。
  const cwd = typeof body.cwd === 'string' && body.cwd.trim().length > 0 ? body.cwd.trim() : undefined
  const sessionId = 'session-' + randomUUID()
  // data 的层级按事件类型走：`user/message` 的 data **就是 message 本身**，
  // 不像 `assistant/message` 那样包成 { message }。dsh-session 的校验是
  //   const message = type === 'user/message' ? record : record?.['message']
  // 包错一层就会得到 "seed user/message at index 0 lacks an identified message"。
  // 真实事件的形状（会话日志实录）：{ type, seq, time, data: message, surfaceOp }
  const seed = [
    {
      type: 'user/message',
      seq: 0,
      time: Date.now(),
      data: buildUserMessage(text),
      surfaceOp: 'append',
    },
  ]

  try {
    const handle = await agents.create({
      sessionId,
      meta: {
        seedLength: seed.length,
        ...(cwd === undefined ? {} : { cwd }),
      },
      seed,
      signal: AbortSignal.timeout(30000),
    })
    sendJson(res, 200, {
      ok: true,
      sessionId,
      title: typeof body.title === 'string' ? body.title.slice(0, 60) : undefined,
      hasAgent: Boolean(handle && handle.agent),
      note: promptFor(lang).pinNote,
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

function handleHistory(req, res) {
  let limit = 100
  let offset = 0
  let query = ''
  try {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const rawLimit = url.searchParams.get('limit')
    if (rawLimit !== null) limit = Math.max(1, Math.min(500, Number(rawLimit) || 100))
    const rawOffset = url.searchParams.get('offset')
    if (rawOffset !== null) offset = Math.max(0, Number(rawOffset) || 0)
    query = url.searchParams.get('q') ?? ''
  } catch {
    /* keep the defaults */
  }
  const history = readHistory({ limit, offset, query })
  sendJson(res, 200, {
    ok: true,
    file: historyFile(),
    total: history.total,
    matched: history.matched,
    query: query.trim(),
    offset,
    limit,
    hasMore: history.hasMore,
    items: history.items,
  })
}

/** 界面语言偏好：界面半端启动时问一次，用于纠正 auto 的判断。 */
function handleLocale(ctx, res) {
  const found = hostLocalePreference(ctx)
  sendJson(res, 200, {
    ok: true,
    preference: found.preference ?? null,
    source: found.source ?? null,
    fallback: 'navigator.language',
  })
}

/**
 * Selection-sampling debug log: append one JSON line per selection to
 * `<DSH home>/loupe/debug.log`.
 *
 * Why a route at all: the client cannot write files, and this data only exists
 * in the browser at selection time. The client only calls it when the debug
 * flag is explicitly on (`?loupeDebug=1` or `localStorage['loupe-debug']='1'`),
 * so a normal install never writes here.
 *
 * `history.jsonl` records the *request*; this file records what the DOM looked
 * like when the selection was made (which box, how long it was, where the word
 * sat) — the pair is what makes a truncation bug diagnosable.
 */
const DEBUG_LOG_CAP_BYTES = 512 * 1024
const DEBUG_LOG_KEEP_LINES = 200

async function handleDebugLog(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    return
  }
  const file = path.join(loupeDir(), 'debug.log')
  try {
    fs.mkdirSync(loupeDir(), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...body })}\n`, 'utf8')
    if (fs.statSync(file).size > DEBUG_LOG_CAP_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
      fs.writeFileSync(file, `${lines.slice(-DEBUG_LOG_KEEP_LINES).join('\n')}\n`, 'utf8')
    }
    sendJson(res, 200, { ok: true, file, bytes: fs.statSync(file).size })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

/** Read or replace the plugin context document (M2). */
async function handleContext(req, res) {
  if (req.method === 'GET') {
    const context = readContextDoc()
    sendJson(res, 200, {
      ok: true,
      file: context.file,
      exists: context.exists,
      chars: context.raw.length,
      text: context.raw,
      // 界面「上下文」页用它显示「已清理旧自动累积区块，备份在 …」。
      migration: contextMigration,
    })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'GET or POST only' })
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    return
  }
  try {
    sendJson(res, 200, { ok: true, ...writeContextDoc(body.text) })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

async function handleExplain(ctx, req, res, cfg) {
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
    return
  }

  const selection = clamp(String(body.selection ?? ''), MAX_SELECTION_CHARS)
  // 界面语言随请求一起来：它决定提示词模板与兜底问句，不影响被解释的内容。
  const lang = body.lang === 'en' ? 'en' : 'zh'
  const question = clamp(String(body.question ?? '').trim() || promptFor(lang).defaultQuestion, MAX_QUESTION_CHARS)
  if (!selection.text.trim()) {
    sendJson(res, 400, { ok: false, error: 'selection is empty' })
    return
  }
  // 设置面板的「模型」覆盖：带了这个字段就只认它，不再跟随宿主默认模型。
  // 字段存在但不合法时明确报 400，避免用户以为选好了、实际悄悄回退了。
  const requestedModel = normalizeRequestModel(body.model)
  if (body.model !== undefined && body.model !== null && requestedModel === null) {
    sendJson(res, 400, { ok: false, error: 'invalid model selection (expected { provider, model })' })
    return
  }

  const llm = ctx.get('llm')
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    sendJson(res, 503, {
      ok: false,
      error: 'host llm service is unavailable — open /plugins/dsh-loupe/probe for details',
    })
    return
  }

  const model = requestedModel
    ? { provider: requestedModel.provider, model: requestedModel.model, source: 'request', tried: [] }
    : resolveModel(ctx, cfg)
  if (!model.provider || !model.model) {
    sendJson(res, 503, {
      ok: false,
      error: 'no provider/model could be resolved — open /plugins/dsh-loupe/probe for the resolution trail',
      tried: model.tried,
    })
    return
  }

  const context = readContextDoc()
  // 预算优先级：请求参数（设置面板的「上下文上限」）> 插件配置 > 默认值。
  const budgetSource = body.contextChars !== undefined ? body.contextChars : cfg.contextChars
  const budget = Number.isFinite(Number(budgetSource)) ? Number(budgetSource) : DEFAULT_CONTEXT_CHARS
  // 追问（带上一轮的问答）：不再需要为它单独处理上下文。
  const history = sanitizeHistory(body.history)
  const followUp = history.length > 0
  // 兜底：迁移失败、或用户手工把旧区块贴回来时，仍然不注入。
  const contextSource = stripAutoBlock(context.raw)
  const contextClamped = clamp(contextSource, budget)
  const neighborCount = Number.isFinite(Number(body.neighborCount))
    ? Math.max(0, Math.min(8, Number(body.neighborCount)))
    : Number.isFinite(Number(cfg.neighborCount))
      ? Math.max(0, Math.min(8, Number(cfg.neighborCount)))
      : 0
  const messageText = clamp(String(body.messageText ?? ''), MAX_MESSAGE_CHARS)
  const neighbors = Array.isArray(body.neighbors) ? body.neighbors.slice(0, neighborCount) : []

  // 默认 off：实测比 low 首字快约 5 倍（544ms vs 2806ms），解释单段文字不值得为此
  // 付出一段私有推理的时间；设置面板随时可调回。
  const reasoningEffort = body.reasoningEffort ?? cfg.reasoningEffort ?? 'off'
  const system = buildSystem(contextClamped.text, lang, { followUp })
  const messages = buildMessages({
    selection: selection.text,
    question: question.text,
    messageText: messageText.text,
    neighborCount,
    neighbors,
    lang,
    history,
    provider: model.provider,
    model: model.model,
  })

  // Abort the model call when the browser goes away (floating window closed).
  const controller = new AbortController()
  let closed = false
  req.on('close', () => {
    if (!closed) {
      closed = true
      try { controller.abort() } catch { /* ignore */ }
    }
  })

  sseHead(res)
  sse(res, 'meta', {
    provider: model.provider,
    model: model.model,
    modelSource: model.source,
    lang,
    reasoningEffort,
    turn: history.length + 1,
    historyTurns: history.length,
    injected: {
      selectionChars: selection.text.length,
      selectionTruncated: selection.truncated,
      messageChars: messageText.text.length,
      neighbors: neighbors.length,
      contextChars: contextClamped.text.length,
      contextExists: context.exists,
      contextTruncated: contextClamped.truncated === true,
      // 文件里还残留旧版自动累积区块（迁移没成功，或用户手工贴回）并被兜底剥掉了。
      // 迁移正常的机器上这里永远是 false —— 变成 true 就该去看 contextMigration。
      contextAutoStripped: contextSource !== context.raw,
    },
  })

  const startedAt = Date.now()
  let firstDeltaAt
  let chars = 0
  const reader = createChunkReader()
  const historyBase = {
    at: Date.now(),
    kind: 'explain',
    selection: selection.text,
    question: question.text,
    messageChars: messageText.text.length,
    neighbors: neighbors.length,
    provider: model.provider,
    model: model.model,
    reasoningEffort,
    turn: history.length + 1,
    historyTurns: history.length,
  }

  try {
    const stream = llm.stream({
      provider: model.provider,
      model: model.model,
      reasoningEffort,
      system,
      messages,
      maxTokens: Number.isFinite(Number(cfg.maxTokens)) ? Number(cfg.maxTokens) : 2048,
      signal: controller.signal,
    })

    let answer = ''
    let reasoning = ''
    let thinkingSeen = false
    for await (const chunk of stream) {
      const piece = reader.read(chunk)
      if (piece.reasoning) {
        if (!thinkingSeen) {
          thinkingSeen = true
          sse(res, 'thinking', { ms: Date.now() - startedAt })
        }
        reasoning += piece.reasoning
        sse(res, 'reasoning', { text: piece.reasoning })
        continue
      }
      if (piece.text === '' && /reason/i.test(piece.kind)) {
        if (!thinkingSeen) {
          thinkingSeen = true
          sse(res, 'thinking', { ms: Date.now() - startedAt })
        }
        continue
      }
      const text = piece.text
      if (!text) continue
      if (firstDeltaAt === undefined) {
        firstDeltaAt = Date.now()
        sse(res, 'first', { ms: firstDeltaAt - startedAt })
      }
      chars += text.length
      answer += text
      sse(res, 'delta', { text })
    }

    // 流以失败终止（finish.reason.kind = error）时不能当作成功的空回答，
    // 否则前端只说「模型没有返回内容」，用户看不到真正的原因。
    const streamFailure = reader.failure()
    if (streamFailure) {
      const failureError = new Error(formatStreamFailure(streamFailure, { lang, provider: model.provider }))
      failureError.name = streamFailure.code
      failureError.code = streamFailure.code
      throw failureError
    }

    // 推理过程留档（上限 4000 字）：从历史复原时折叠块里还有内容，不必重问一次。
    const summary = {
      ms: Date.now() - startedAt,
      firstDeltaMs: firstDeltaAt === undefined ? null : firstDeltaAt - startedAt,
      chars,
      reasoningChars: reasoning.length,
      chunkShapes: reader.shapes(),
      chunkSamples: reader.samples(),
    }
    sse(res, 'done', summary)
    appendHistory({ ...historyBase, ok: true, answer, reasoning: reasoning.slice(0, 4000), ...summary })
  } catch (error) {
    const message = String(error?.message ?? error)
    sse(res, 'error', {
      message,
      name: error?.name,
      code: error?.code,
      chunkShapes: reader.shapes(),
      chunkSamples: reader.samples(),
    })
    appendHistory({ ...historyBase, ok: false, error: message, code: error?.code, chunkSamples: reader.samples() })
  } finally {
    res.end()
  }
}

// ── plugin entry ─────────────────────────────────────────────────────────────

export function apply(ctx, config) {
  // cordis 约定：插件配置是 apply() 的第二个参数（better-sidebar 同款写法）。
  // 绝不读 ctx.config —— 访问未 inject 的属性会直接抛
  // `cannot get property "config" without inject`（2026-09-22 首次真机运行撞上），
  // 而且 `?.` 挡不住：异常抛在可选链求值之前。要探测服务一律用 ctx.get()。
  const cfg = config !== null && typeof config === 'object' ? config : {}
  // 1.2.0 的一次性迁移（剥掉旧版自动累积区块）。放在挂载时做：此刻还没有解释请求
  // 在跑，写文件最安全；失败也只记状态，不影响挂载。
  try {
    contextMigration = migrateAutoBlock()
  } catch (error) {
    contextMigration = { status: 'threw', error: String(error?.message ?? error) }
  }
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: async (req, res) => {
        if (!trusted(req)) {
          sendJson(res, 403, { ok: false, error: 'forbidden origin' })
          return
        }
        let route = '/'
        try {
          route = new URL(req.url ?? '/', 'http://dsh.internal').pathname.slice(ROUTE_PREFIX.length)
        } catch {
          route = '/'
        }
        try {
          if (route === '/probe') {
            handleProbe(ctx, res, cfg)
            return
          }
          if (route === '/models') {
            await handleModels(ctx, res, cfg)
            return
          }
          if (route === '/history') {
            handleHistory(req, res)
            return
          }
          if (route === '/locale') {
            handleLocale(ctx, res)
            return
          }
          if (route === '/pin') {
            await handlePin(ctx, req, res)
            return
          }
          if (route === '/context') {
            await handleContext(req, res)
            return
          }
          if (route === '/debug') {
            await handleDebugLog(req, res)
            return
          }
          if (route === '/explain') {
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'POST only' })
              return
            }
            await handleExplain(ctx, req, res, cfg)
            return
          }
          sendJson(res, 404, { ok: false, error: `unknown route ${route}` })
        } catch (error) {
          // Last-resort guard: never let a plugin route take the webserver down.
          try {
            if (res.headersSent) {
              sse(res, 'error', { message: String(error?.message ?? error) })
              res.end()
            } else {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            }
          } catch {
            /* ignore */
          }
        }
      },
    }),
  )
}
