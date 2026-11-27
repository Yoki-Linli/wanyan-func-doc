/**
 * 离线自测：不装载进 DSH，直接用假 ctx / 假 agent 跑插件逻辑。
 * 目的：验证建骨架、机械条目、语义条目、同轮更新去重、多轮追加这五件事。
 *
 * 跑法：node selftest.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'funcdoc-'))
const cwd = join(dir, 'proj')
await import('node:fs/promises').then((m) => m.mkdir(cwd, { recursive: true }))

const handlers = new Map()
const sections = []
const registered = []

function fakeCtx() {
  return {
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    effect(factory) {
      return factory()
    },
    get(key) {
      if (key === 'systemPrompt') return { section: (s) => (sections.push(s), () => {}) }
      if (key === 'tools') return { register: (d) => (registered.push(d), () => {}) }
      return undefined
    },
  }
}

// 假会话：3 轮事件，第 2 轮有两次写入
let turnNow = 2
function makeAgent(turn, events) {
  return {
    id: 'session-testabc1234',
    session: {
      id: 'session-testabc1234',
      header: { cwd, version: 1, id: 'session-testabc1234', createdAt: Date.now(), isSeeded: false },
      ownEvents: () => events,
    },
  }
}

const events = [
  { type: 'turn/start', time: Date.now() - 60000, data: { turn: 2 } },
  {
    type: 'tool/call',
    time: Date.now() - 50000,
    data: { turn: 2, name: 'write', arguments: JSON.stringify({ file_path: join(cwd, 'a.js') }) },
  },
  {
    type: 'tool/call',
    time: Date.now() - 40000,
    data: { turn: 2, name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'b.js') }) },
  },
  { type: 'assistant/message', time: Date.now() - 10000, data: { turn: 2, step: 1 } },
]

const { apply } = await import('./index.js')
apply(fakeCtx(), {})

const agent = makeAgent(turnNow, events)
const docPath = join(cwd, 'docs', 'FUNCTIONS.md')

// 1) 新建项目 -> agent/created 建骨架
await handlers.get('agent/created')({ agent })
let text = await readFile(docPath, 'utf8')
console.log('1. 骨架建好:', text.includes('# 功能进展') && text.includes('## 时间线'))

// 2) 语义条目（模型先写）
const tool = registered[0]
const first = await tool.execute(
  {
    doneFeatures: ['自动建功能文档', '每轮结束自动记录'],
    doneContent: ['index.js', 'cordis.patch.yml'],
    improved: ['去掉了 effectOf 里的无效标签'],
    note: '首次写入',
  },
  { agent },
)
console.log('2. 语义写入:', first)
text = await readFile(docPath, 'utf8')
console.log('   三个栏目齐:', text.includes('完成的功能') && text.includes('完成的内容') && text.includes('完善的功能'))

// 3) 同一轮机械条目追加进同一条目（模拟 turn-stopping）
await handlers.get('agent/turn-stopping')({ agent, turn: 2, signal: new AbortController().signal })
text = await readFile(docPath, 'utf8')
const hasMech = text.includes('<!-- mech:2 -->')
const mechLine = text.split('\n').find((l) => l.includes('<!-- mech:2 -->')) || ''
console.log('3. 机械条目并入本轮:', hasMech)
console.log('   ', mechLine.trim())
console.log('   语义还在:', text.includes('自动建功能文档'))
console.log('   两条目没混:', text.split('<!-- turn:2 -->').length === 2)

// 4) 同轮重复 turn-stopping 不重复写
const before = text
await handlers.get('agent/turn-stopping')({ agent, turn: 2, signal: new AbortController().signal })
text = await readFile(docPath, 'utf8')
console.log('4. 重复机械记录被去重:', text.length === before.length)

// 5) 同轮再调工具 -> 更新而不是追加；且只补一项时不丢另外两项
const second = await tool.execute({ doneFeatures: ['自动建文档', '每轮记录', '追加第三项'] }, { agent })
text = await readFile(docPath, 'utf8')
console.log('5. 同轮更新:', second.action, '| 本轮只有一条目:', text.split('<!-- turn:2 -->').length === 2)
console.log('   机械记录没被语义覆盖:', text.includes('<!-- mech:2 -->'))
console.log('   未传的栏目保留旧值:', text.includes('index.js') && text.includes('去掉了 effectOf'))
// 只补第三栏，前两栏必须还在；note 也要还在
const third = await tool.execute({ improved: ['补充：新增自测脚本'] }, { agent })
text = await readFile(docPath, 'utf8')
console.log('   只补一栏仍保留其余:', text.includes('自动建文档') && text.includes('index.js') && text.includes('补充：新增自测脚本'))
console.log('   旧 note 保留:', text.includes('首次写入'))
console.log('   第三次结果:', third.action)

// 6) 新的一轮 -> 追加新条目
const events3 = events.concat([
  { type: 'turn/start', time: Date.now(), data: { turn: 3 } },
  { type: 'tool/call', time: Date.now() + 1, data: { turn: 3, name: 'bash', arguments: '{"description":"x"}' } },
])
turnNow = 3
const agent3 = makeAgent(3, events3)
await handlers.get('agent/turn-stopping')({ agent: agent3, turn: 3, signal: new AbortController().signal })
text = await readFile(docPath, 'utf8')
console.log('6. 新一轮追加成功:', text.includes('<!-- turn:3 -->'), '| 两条目:', text.split('<!-- turn:').length - 1 === 2)
console.log('   脚手架保留了原有内容顺序正确:', text.indexOf('turn:2') < text.indexOf('turn:3'))

// 7) 系统提示段注册了
console.log('7. 系统提示段:', sections.length === 1 && sections[0].text.includes('update_func_doc'))

// 8) 中途 cd 到新目录 -> 新目录也要有文档
const cwd2 = join(dir, 'proj2')
await import('node:fs/promises').then((m) => m.mkdir(cwd2, { recursive: true }))
let activeCwd = cwd
const ctxWithWd = fakeCtx()
// 切目录靠 workingDirectory.get() 返回当前值
const realGet = ctxWithWd.get
ctxWithWd.get = (key) =>
  key === 'workingDirectory'
    ? { get: () => activeCwd }
    : realGet.call(ctxWithWd, key)
const handlers2 = new Map()
const registered2 = []
const mod2 = await import('./index.js?probe2')
mod2.apply(
  {
    on: (n, h) => (handlers2.set(n, h), () => {}),
    effect: (f) => f(),
    get: ctxWithWd.get,
  },
  {},
)
const agentCd = { id: 'session-cdtest', session: { id: 'session-cdtest', header: { cwd: cwd }, ownEvents: () => [] } }
activeCwd = cwd2
// pre-step 是 waterfall：必须原样放行 decision
const decision = await handlers2.get('agent/pre-step')({ agent: agentCd }, async () => ({ kind: 'enter', messages: [] }))
console.log('8. pre-step 原样放行:', decision && decision.kind === 'enter')
await new Promise((r) => setTimeout(r, 120))
const doc2 = join(cwd2, 'docs', 'FUNCTIONS.md')
const exists2 = await readFile(doc2, 'utf8').then(() => true, () => false)
console.log('9. 切到新目录后补建文档:', exists2)

console.log('\n--- 最终文档 ---')
console.log(text)
await rm(dir, { recursive: true, force: true })
