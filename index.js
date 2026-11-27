/**
 * wanyan-func-doc —— 功能进展文档
 *
 * 两件事：
 *   1. 新项目（= 一个工作目录还没有这份文档）自动建骨架。
 *   2. 每轮结束自动记录：完成了哪些功能 / 完成了哪些内容 / 完善了什么功能。
 *
 * 两条轨道：
 *   - 机械轨道（插件自己写，一定发生）：本轮几次工具调用、动了哪些文件、耗时。
 *   - 语义轨道（模型写，插件负责落盘）：模型调 update_func_doc，写人话的功能条目。
 *   两条轨道落在同一个条目里，用 <!-- turn:N --> 标记对齐，互不覆盖。
 *
 * 失败策略：任何异常都吞掉。文档坏了不能连累对话，也不能让一轮结束失败。
 */
import { mkdir, readFile, writeFile, appendFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

export const name = 'wanyan-func-doc' // ui-copy-ignore
export const inject = ['tools', 'systemPrompt'] // ui-copy-ignore

/**
 * 不导出 Config：本插件用 link 安装，解析不到 @deepseek-ai/schemastery，
 * 导出个 null 反而会让整行激活失败。可调项仍能在 cordis.patch.yml 的 config 里改
 * （Cordis 会把 config 原样传给 apply），settingsOf() 负责默认值。
 */

const PLUGIN = 'wanyan-func-doc' // ui-copy-ignore
const DEFAULT_DOC = 'docs/FUNCTIONS.md' // ui-copy-ignore
const MAX_DOC_BYTES = 512 * 1024
const PATH_KEYS = ['file_path', 'filePath', 'path', 'target', 'targetPath'] // ui-copy-ignore
const WRITE_TOOL = /write|edit|patch|create|append|move|rename|copy|delete|remove|mkdir/i // ui-copy-ignore
const SHELL_TOOL = /^(bash|pwsh|shell|ops_bash|run_code|terminal)/i // ui-copy-ignore

function log(...a) {
  try {
    console.log('[' + PLUGIN + ']', ...a)
  } catch {}
}

function safeProp(target, key) {
  try {
    if (target === null || target === undefined) return undefined
    return target[key]
  } catch {
    return undefined
  }
}

/** 拿 ctx.effect；拿不到就直接调用（Cordis 的 effect 是标准路径，这是兜底）。 */
function effectOf(ctx, factory) {
  const effect = safeProp(ctx, 'effect')
  if (typeof effect === 'function') {
    try {
      const disposer = effect.call(ctx, factory)
      return typeof disposer === 'function' ? disposer : function () {}
    } catch (error) {
      log('ctx.effect 失败，改为直接注册:', error && error.message)
    }
  }
  try {
    const disposer = factory()
    return typeof disposer === 'function' ? disposer : function () {}
  } catch (error) {
    log('直接注册失败:', error && error.message)
    return function () {}
  }
}

function serviceOf(ctx, key) {
  try {
    const get = safeProp(ctx, 'get')
    if (typeof get === 'function') {
      const found = get.call(ctx, key)
      if (found !== undefined && found !== null) return found
    }
  } catch {}
  const direct = safeProp(ctx, key)
  if (direct !== undefined && direct !== null) return direct
  return null
}

// ── 配置 ──────────────────────────────────────────────────────────────
function settingsOf(config) {
  const c = config !== null && typeof config === 'object' ? config : {}
  return {
    docPath: typeof c.docPath === 'string' && c.docPath.trim() ? c.docPath.trim() : DEFAULT_DOC,
    recordEveryTurn: c.recordEveryTurn !== false,
    skipSubagents: c.skipSubagents !== false,
    promptRule: c.promptRule !== false,
    ensureOnCreate: c.ensureOnCreate !== false,
  }
}

// ── 路径 ──────────────────────────────────────────────────────────────
function cwdOf(agent, ctx) {
  // 优先用「当前生效目录」：用户中途 cd 到新项目后，header.cwd 仍是创建时的旧目录，
  // 照 header 写会把文档写到另一个项目里去。
  try {
    const wd = serviceOf(ctx, 'workingDirectory')
    const session = safeProp(agent, 'session')
    if (wd && session && typeof wd.get === 'function') {
      const current = wd.get(session)
      if (typeof current === 'string' && current.trim()) return current
    }
  } catch {}
  try {
    const header = safeProp(safeProp(agent, 'session'), 'header')
    const recorded = safeProp(header, 'cwd')
    if (typeof recorded === 'string' && recorded.trim()) return recorded
  } catch {}
  return null
}

function docFileFor(cwd, docPath) {
  try {
    return isAbsolute(docPath) ? docPath : join(cwd, docPath)
  } catch {
    return null
  }
}

function isSubagent(agent) {
  try {
    const header = safeProp(safeProp(agent, 'session'), 'header')
    if (!header) return false
    if (safeProp(header, 'origin') === 'subagent') return true
    if (typeof safeProp(header, 'parentSession') === 'string') return true
    const depth = safeProp(header, 'delegationDepth')
    if (typeof depth === 'number' && depth > 0) return true
  } catch {}
  return false
}

function sessionIdOf(agent) {
  try {
    const id = safeProp(safeProp(agent, 'session'), 'id')
    if (typeof id === 'string' && id) return id
  } catch {}
  const raw = safeProp(agent, 'id')
  return typeof raw === 'string' && raw ? raw : 'unknown'
}

// ── 时间 ──────────────────────────────────────────────────────────────
function pad(n) {
  return String(n).padStart(2, '0')
}

function stamp(ms) {
  const d = new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now())
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes())
  )
}

function shortId(sessionId) {
  const raw = String(sessionId)
  const trimmed = raw.startsWith('session-') ? raw.slice(8) : raw
  return trimmed.slice(0, 8) || 'unknown'
}

// ── 从会话日志里读这一轮 ──────────────────────────────────────────────
function eventsOf(agent) {
  const session = safeProp(agent, 'session')
  if (!session) return []
  try {
    if (typeof session.ownEvents === 'function') {
      const owned = session.ownEvents()
      if (Array.isArray(owned)) return owned
    }
  } catch {}
  try {
    if (typeof session.snapshotEvents === 'function') {
      const all = session.snapshotEvents()
      if (Array.isArray(all)) return all
    }
  } catch {}
  return []
}

function pathFromArgs(toolName, argsText) {
  if (typeof toolName !== 'string' || SHELL_TOOL.test(toolName)) return null
  if (!WRITE_TOOL.test(toolName)) return null
  let parsed
  try {
    parsed = JSON.parse(argsText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  for (const key of PATH_KEYS) {
    const value = safeProp(parsed, key)
    if (typeof value === 'string' && value.trim() && value.length < 600) return value.trim()
  }
  return null
}

function collectTurn(agent, turn) {
  const result = { calls: 0, files: [], startedAt: null, endedAt: null }
  const events = eventsOf(agent)
  for (const event of events) {
    const type = safeProp(event, 'type')
    const data = safeProp(event, 'data')
    if (!data) continue
    if (type === 'turn/start' && safeProp(data, 'turn') === turn) {
      const t = safeProp(event, 'time')
      if (typeof t === 'number') result.startedAt = t
    }
    if (type === 'tool/call' && safeProp(data, 'turn') === turn) {
      result.calls += 1
      const path = pathFromArgs(safeProp(data, 'name'), safeProp(data, 'arguments'))
      if (path && !result.files.includes(path)) result.files.push(path)
    }
  }
  const last = events.length ? safeProp(events[events.length - 1], 'time') : null
  if (typeof last === 'number') result.endedAt = last
  return result
}

function currentTurn(agent) {
  const events = eventsOf(agent)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (safeProp(event, 'type') === 'turn/start') {
      const turn = safeProp(safeProp(event, 'data'), 'turn')
      if (typeof turn === 'number') return turn
    }
  }
  return 0
}

// ── 文档内容 ──────────────────────────────────────────────────────────
function skeleton() {
  return [
    '# 功能进展',
    '',
    '> 这份文档由 `dsh-wanyan-func-doc` 自动维护。',
    '> 新项目（工作目录里还没有它时）自动建骨架，每轮结束自动追加一条。',
    '> 人也可以手写；插件只追加、只补写自己那条，不覆盖你写的内容。',
    '',
    '记录三件事：**完成了哪些功能** / **完成了哪些内容** / **完善了什么功能**。',
    '',
    '---',
    '',
    '## 时间线',
    '',
  ].join('\n')
}

function listLine(label, items) {
  const cleaned = Array.isArray(items)
    ? items
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean)
        .map((item) => item.replace(/^[-*·]\s*/, ''))
    : []
  if (cleaned.length === 0) return `- **${label}**：—`
  if (cleaned.length === 1) return `- **${label}**：${cleaned[0]}`
  return [`- **${label}**：`, ...cleaned.map((item) => `  - ${item}`)].join('\n')
}

function renderSemanticEntry(turn, sessionId, semantic) {
  const lines = []
  lines.push(`### ${stamp()} · 会话 ${shortId(sessionId)} · 第 ${turn} 轮 <!-- turn:${turn} -->`)
  lines.push(listLine('完成的功能', semantic.doneFeatures))
  lines.push(listLine('完成的内容', semantic.doneContent))
  lines.push(listLine('完善的功能', semantic.improved))
  return lines.join('\n')
}

/** 自由说明单独成段，永远排在机械记录行之后。 */
function noteBlock(semantic) {
  const note = typeof semantic.note === 'string' ? semantic.note.trim() : ''
  return note ? '\n\n' + note : ''
}

function renderMechanicalEntry(turn, sessionId, info, cwd) {
  const lines = []
  lines.push(`### ${stamp(info.startedAt || Date.now())} · 会话 ${shortId(sessionId)} · 第 ${turn} 轮 <!-- turn:${turn} -->`)
  lines.push(listLine('完成的功能', null))
  lines.push(listLine('完成的内容', null))
  lines.push(listLine('完善的功能', null))
  lines.push(mechanicalLine(turn, info, cwd))
  lines.push('')
  return lines.join('\n')
}

function formatDuration(totalSeconds) {
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

function relativeish(cwd, target) {
  try {
    if (typeof target !== 'string') return String(target)
    const normalized = target.replace(/\\/g, '/')
    const base = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '')
    // 工作目录内的文件显示相对路径，一眼能看出改了哪个文件
    if (normalized.toLowerCase().startsWith(base.toLowerCase() + '/')) {
      const rel = normalized.slice(base.length + 1)
      return rel.length > 64 ? '…/' + rel.slice(-61) : rel
    }
    // 目录外的绝对路径：不截半截目录名，改成「…/父目录/文件名」
    const parts = normalized.split('/').filter(Boolean)
    if (parts.length >= 2) {
      const tail = parts.slice(-2).join('/')
      return '…/' + tail
    }
    return normalized
  } catch {
    return String(target)
  }
}

function mechanicalLine(turn, info, cwd) {
  const parts = [`本轮 ${info.calls} 次工具调用`]
  if (info.files.length > 0) {
    const shown = info.files.slice(0, 12).map((file) => relativeish(cwd, file))
    const more = info.files.length > shown.length ? ` 等共 ${info.files.length} 个` : ''
    parts.push(`改动 ${shown.join('、')}${more}`)
  }
  if (typeof info.startedAt === 'number' && typeof info.endedAt === 'number' && info.endedAt > info.startedAt) {
    const seconds = Math.round((info.endedAt - info.startedAt) / 1000)
    if (seconds >= 1) parts.push(`耗时约 ${formatDuration(seconds)}`)
  }
  return `- 机械记录 <!-- mech:${turn} -->：${parts.join('；')}`
}

// ── 文件操作（每份文档一把锁） ────────────────────────────────────────
const locks = new Map()

function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve()
  const run = prev.then(fn, fn)
  locks.set(
    key,
    run.then(
      () => {},
      () => {},
    ),
  )
  return run
}

async function readDoc(file) {
  try {
    const info = await stat(file)
    if (!info.isFile()) return { text: null, tooBig: false }
    if (info.size > MAX_DOC_BYTES) return { text: null, tooBig: true }
    return { text: await readFile(file, 'utf8'), tooBig: false }
  } catch {
    return { text: null, tooBig: false }
  }
}

async function ensureDoc(file) {
  const { text } = await readDoc(file)
  if (text !== null) return false
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(file, skeleton(), { encoding: 'utf8', flag: 'wx' })
    return true
  } catch (error) {
    if (error && error.code === 'EEXIST') return false
    throw error
  }
}

/** 找这一轮的条目段落（从 ### 行到下一个 ### 或文件尾）。 */
function entryRange(text, turn) {
  const marker = `<!-- turn:${turn} -->`
  const idx = text.lastIndexOf(marker)
  if (idx < 0) return null
  const start = text.lastIndexOf('\n', idx) + 1
  let end = text.indexOf('\n### ', idx)
  if (end < 0) end = text.length
  return { start, end, marker }
}

/**
 * 从旧条目里抠出某个栏目已有的值。
 * 用途：同一轮第二次调用只补一项时，不能把没传的栏目清成「—」。
 */
function existingItems(block, label) {
  const head = `- **${label}**：`
  const idx = block.indexOf(head)
  if (idx < 0) return []
  // 单行形式：「- **X**：a」
  const lineEnd = block.indexOf('\n', idx)
  const line = block.slice(idx + head.length, lineEnd < 0 ? block.length : lineEnd).trim()
  if (line && line !== '—') return [line]
  // 多行形式：后续缩进的「  - a」直到别的栏目
  const items = []
  let cursor = lineEnd < 0 ? block.length : lineEnd + 1
  while (cursor < block.length) {
    const nextEnd = block.indexOf('\n', cursor)
    const next = block.slice(cursor, nextEnd < 0 ? block.length : nextEnd)
    if (/^\s*-\s+\*\*/.test(next)) break
    const m = /^\s{2,}-\s+(.*)$/.exec(next)
    if (m && m[1].trim() && m[1].trim() !== '—') items.push(m[1].trim())
    cursor = nextEnd < 0 ? block.length : nextEnd + 1
  }
  return items
}

/** 合并语义：这一轮传什么写什么，没传的继承旧条目。 */
function mergeSemantic(block, semantic) {
  const merged = { ...semantic }
  for (const [key, label] of [
    ['doneFeatures', '完成的功能'],
    ['doneContent', '完成的内容'],
    ['improved', '完善的功能'],
  ]) {
    const provided = Array.isArray(semantic[key]) ? semantic[key].filter((v) => typeof v === 'string' && v.trim()) : []
    if (provided.length === 0 && block) {
      const old = existingItems(block, label)
      if (old.length > 0) merged[key] = old
    }
  }
  // note 同理：这次没写说明，就别把上次写的说明冲掉
  if ((typeof semantic.note !== 'string' || !semantic.note.trim()) && block) {
    const old = existingNote(block)
    if (old) merged.note = old
  }
  return merged
}

/** 取出旧条目的自由说明（三个栏目与机械行之后的纯文本）。 */
function existingNote(block) {
  const lines = block.split('\n')
  const kept = []
  for (const line of lines) {
    if (!line.trim()) continue
    if (line.startsWith('### ')) continue
    if (/^\s*-\s/.test(line)) continue
    kept.push(line.trim())
  }
  return kept.join('\n').trim()
}

// ── 三条行为 ──────────────────────────────────────────────────────────
function makeEnsureDoc(settings, ctx) {
  const done = new Set()
  return async function ensureDocFor(agent, force) {
    if (!settings.ensureOnCreate) return
    if (settings.skipSubagents && isSubagent(agent)) return
    const cwd = cwdOf(agent, ctx)
    if (!cwd) return
    const file = docFileFor(cwd, settings.docPath)
    if (!file) return
    // 同一个会话同一个目录，检查一次就够；换了目录要重新检查
    const key = sessionIdOf(agent) + '|' + file
    if (!force && done.has(key)) return
    const created = await ensureDoc(file)
    done.add(key)
    if (created) log('新建功能文档:', file)
  }
}

/** 会话中途 cd 到新项目：目录变了就补建一次。 */
function makeWatchCwd(settings, ctx) {
  const lastCwd = new Map()
  return function watchCwd(agent) {
    if (!settings.ensureOnCreate) return
    if (settings.skipSubagents && isSubagent(agent)) return
    const cwd = cwdOf(agent, ctx)
    if (!cwd) return
    const id = sessionIdOf(agent)
    if (lastCwd.get(id) === cwd) return
    lastCwd.set(id, cwd)
    const file = docFileFor(cwd, settings.docPath)
    if (!file) return
    // 不 await：不能拖住一轮的开头
    ensureDoc(file)
      .then((created) => {
        if (created) log('目录已切换，补建功能文档:', file)
      })
      .catch(() => {})
  }
}

function makeRecordTurn(settings, ctx) {
  return async function recordTurn(agent, turn) {
    if (!settings.recordEveryTurn) return
    if (typeof turn !== 'number' || turn <= 0) return
    if (settings.skipSubagents && isSubagent(agent)) return
    const cwd = cwdOf(agent, ctx)
    if (!cwd) return
    const file = docFileFor(cwd, settings.docPath)
    if (!file) return
    await ensureDoc(file)

    const info = collectTurn(agent, turn)
    const sessionId = sessionIdOf(agent)
    await withLock(file, async () => {
      const { text, tooBig } = await readDoc(file)
      if (text === null || tooBig) {
        await appendFile(file, '\n' + renderMechanicalEntry(turn, sessionId, info, cwd), 'utf8')
        return
      }
      const range = entryRange(text, turn)
      if (!range) {
        await appendFile(file, renderMechanicalEntry(turn, sessionId, info, cwd), 'utf8')
        return
      }
      const block = text.slice(range.start, range.end)
      if (block.includes(`<!-- mech:${turn} -->`)) return
      // 机械行永远紧跟三个栏目，排在自由说明之前
      const head = renderSemanticEntry(turn, sessionId, mergeSemantic(block, {})).replace(/\s+$/, '')
      const tail = existingNote(block)
      const rebuilt = head + '\n' + mechanicalLine(turn, info, cwd) + (tail ? '\n\n' + tail : '') + '\n\n'
      await writeFile(file, text.slice(0, range.start) + rebuilt + text.slice(range.end), 'utf8')
    })
  }
}

function makeUpsert(settings, ctx) {
  return async function upsert(agent, turn, semantic, docPathOverride) {
    const cwd = cwdOf(agent, ctx)
    if (!cwd) throw new Error('这个会话没有工作目录，写不了功能文档')
    const docPath =
      typeof docPathOverride === 'string' && docPathOverride.trim() ? docPathOverride.trim() : settings.docPath
    const file = docFileFor(cwd, docPath)
    if (!file) throw new Error('文档路径解析失败')
    await ensureDoc(file)
    const sessionId = sessionIdOf(agent)
    // 语义条目自己就能带真实机械行，不必等 turn-stopping 再补
    const info = collectTurn(agent, turn)
    const mechLine = mechanicalLine(turn, info, cwd)
    let action = 'appended'
    await withLock(file, async () => {
      const { text, tooBig } = await readDoc(file)
      if (text === null || tooBig) {
        await appendFile(
          file,
          '\n' +
            renderSemanticEntry(turn, sessionId, semantic).replace(/\s+$/, '') +
            '\n' +
            mechLine +
            noteBlock(semantic) +
            '\n\n',
          'utf8',
        )
        return
      }
      const range = entryRange(text, turn)
      if (!range) {
        await appendFile(
          file,
          renderSemanticEntry(turn, sessionId, semantic).replace(/\s+$/, '') +
            '\n' +
            mechLine +
            noteBlock(semantic) +
            '\n\n',
          'utf8',
        )
        return
      }
      const block = text.slice(range.start, range.end)
      // 这一轮只补了一部分时，没传的栏目继承旧值，不能清成「—」
      const merged = mergeSemantic(block, semantic)
      const keptMechanical = block
        .split('\n')
        .filter((line) => line.includes(`<!-- mech:${turn} -->`))
        .filter((line) => !line.includes('本轮记录待补'))
        .join('\n')
      const rebuilt =
        renderSemanticEntry(turn, sessionId, merged).replace(/\s+$/, '') +
        '\n' +
        (keptMechanical || mechLine) +
        noteBlock(merged) +
        '\n\n'
      await writeFile(file, text.slice(0, range.start) + rebuilt + text.slice(range.end), 'utf8')
      action = 'updated'
    })
    return { file, action, turn }
  }
}

// ── 给模型的说明 ──────────────────────────────────────────────────────
function ruleText(settings) {
  return [
    '## 功能进展文档（wanyan-func-doc）',
    '',
    `这个工作目录有一份功能进展文档 \`${settings.docPath}\`，由插件自动维护。`,
    '',
    '规则：',
    '1. 一个功能/任务做完，收尾之前调用 `update_func_doc`，写清三件事：**完成了哪些功能**、**完成了哪些内容**、**完善了什么功能**。',
    '2. 写具体，别写「做了些修改」——要能当变更日志读。',
    '3. 插件已经机械记录了「本轮几次工具调用、动了哪些文件」，你只补语义部分，不要重复它。',
    '4. 纯问答、纯查询的轮次不用写；一旦动了代码或文档，就要写。',
  ].join('\n')
}

// ── 工具 ──────────────────────────────────────────────────────────────
function arrayParam(description) {
  return { type: 'array', items: { type: 'string' }, description }
}

function toolDefinition(settings, ctx, upsert) {
  return {
    name: 'update_func_doc', // ui-copy-ignore
    description:
      '把这一轮完成的功能写进本项目的功能进展文档（' +
      settings.docPath +
      '）。写三件事：完成了哪些功能、完成了哪些内容、完善了什么功能。同一轮重复调用会更新该条目，不会重复追加。',
    parameters: {
      type: 'object', // ui-copy-ignore
      properties: {
        doneFeatures: arrayParam('这次完成了哪些功能（新做出来的能力，一条一句）'),
        doneContent: arrayParam('完成了哪些内容（交付物：文件、接口、页面、文档、测试等）'),
        improved: arrayParam('完善了什么功能（修好的问题、优化的旧机制、补全的缺口）'),
        note: { type: 'string', description: '补充说明，可省略' },
        docPath: { type: 'string', description: '覆盖默认文档路径（相对工作目录），一般不用填' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', // ui-copy-ignore
        properties: {
          ok: { type: 'boolean' },
          file: { type: 'string' },
          action: { type: 'string', enum: ['appended', 'updated', 'failed'] },
          turn: { type: 'number' },
        },
        required: ['ok', 'file'], // ui-copy-ignore
        additionalProperties: false,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            value && value.ok
              ? `功能文档已更新 · ${value.file}（${value.action === 'updated' ? '更新本轮条目' : '新增本轮条目'}）`
              : `功能文档没写进去 · ${(value && value.file) || '未知路径'}`,
        },
      ],
    },
    execute: async (args, exec) => {
      const agent = safeProp(exec, 'agent')
      const turn = currentTurn(agent)
      const semantic = {
        doneFeatures: safeProp(args, 'doneFeatures'),
        doneContent: safeProp(args, 'doneContent'),
        improved: safeProp(args, 'improved'),
        note: safeProp(args, 'note'),
      }
      try {
        const result = await upsert(agent, turn, semantic, safeProp(args, 'docPath'))
        log('语义条目写入:', result.file, result.action, '轮', turn)
        return { ok: true, file: result.file, action: result.action, turn: result.turn }
      } catch (error) {
        log('语义条目写入失败:', error && error.message)
        const cwd = cwdOf(agent, ctx)
        const fallback = cwd ? String(docFileFor(cwd, settings.docPath)) : settings.docPath
        return { ok: false, file: fallback, action: 'failed', turn }
      }
    },
  }
}

// ── 入口 ──────────────────────────────────────────────────────────────
export function apply(ctx, config) {
  const settings = settingsOf(config)
  const disposers = []
  const ensureDocFor = makeEnsureDoc(settings, ctx)
  const watchCwd = makeWatchCwd(settings, ctx)
  const recordTurn = makeRecordTurn(settings, ctx)
  const upsert = makeUpsert(settings, ctx)

  const on = safeProp(ctx, 'on')
  if (typeof on === 'function') {
    disposers.push(
      effectOf(ctx, () =>
        ctx.on('agent/created', async (payload) => {
          try {
            await ensureDocFor(safeProp(payload, 'agent'), true)
          } catch (error) {
            log('建文档失败（忽略）:', error && error.message)
          }
        }),
      ),
    )

    // 用户中途 cd 到新项目：每个 step 开头看一次目录，变了就补建。
    // 不挂 turn/start 是因为那可能还没开始就有目录变化；pre-step 最稳。
    disposers.push(
      effectOf(ctx, () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          let decision
          try {
            decision = await next()
          } catch {
            return
          }
          try {
            if (decision && decision.kind === 'enter') watchCwd(safeProp(payload, 'agent'))
          } catch {}
          return decision
        }),
      ),
    )

    disposers.push(
      effectOf(ctx, () =>
        ctx.on('agent/turn-stopping', async (payload) => {
          try {
            await recordTurn(safeProp(payload, 'agent'), safeProp(payload, 'turn'))
          } catch (error) {
            log('机械记录失败（忽略）:', error && error.message)
          }
        }),
      ),
    )
  } else {
    log('ctx.on 不可用，自动建文档/记录关闭（工具仍可用）')
  }

  if (settings.promptRule) {
    const prompt = serviceOf(ctx, 'systemPrompt')
    if (prompt && typeof prompt.section === 'function') {
      disposers.push(
        effectOf(ctx, () =>
          prompt.section({
            name: PLUGIN,
            order: 900,
            text: ruleText(settings),
          }),
        ),
      )
    }
  }

  const tools = serviceOf(ctx, 'tools')
  if (tools && typeof tools.register === 'function') {
    disposers.push(effectOf(ctx, () => tools.register(toolDefinition(settings, ctx, upsert))))
  } else {
    log('tools 不可用，update_func_doc 没有注册')
  }

  log('已启用 · 文档:', settings.docPath)

  return function dispose() {
    for (const disposer of disposers) {
      try {
        disposer()
      } catch {}
    }
    disposers.length = 0
  }
}

export default { name, inject, apply } // ui-copy-ignore
