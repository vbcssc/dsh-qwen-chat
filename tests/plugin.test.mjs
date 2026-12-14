import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, resolveConfig, name, inject } from '../lib/index.js'
import { QwenBridge } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-qwen-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, 9333)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, 'https://www.qianwen.com/chat')
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.formatHint, '')
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9444,
    timeoutMs: 90000,
    autoLaunch: false,
    profileDir: '  D:\\tmp\\profile  ',
    formatHint: '## 标题',
  })
  assert.equal(c.cdpPort, 9444)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.profileDir, 'D:\\tmp\\profile')
  assert.equal(c.formatHint, '## 标题')

  const bad = resolveConfig({ cdpPort: -1, timeoutMs: 'abc', homeUrl: '   ' })
  assert.equal(bad.cdpPort, 9333)
  assert.equal(bad.timeoutMs, 180000)
  assert.equal(bad.homeUrl, 'https://www.qianwen.com/chat')
})

test('apply 注册五个工具，名字与参数都对', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const names = ctx.registered.map((t) => t.name).sort()
  assert.deepEqual(names, ['qwen_chat', 'qwen_history', 'qwen_model', 'qwen_sessions', 'qwen_status'])

  const history = ctx.registered.find((t) => t.name === 'qwen_history')
  assert.ok(history.parameters.properties.session)
  assert.ok(history.parameters.properties.limit)
  assert.deepEqual(history.parameters.required ?? [], [])

  const chat = ctx.registered.find((t) => t.name === 'qwen_chat')
  // prompt 不再是硬必需：read: true 只读会话、不发送任何东西
  assert.deepEqual(chat.parameters.required, [])
  assert.ok(chat.parameters.properties.prompt)
  assert.ok(chat.parameters.properties.session)
  assert.ok(chat.parameters.properties.model)
  assert.ok(chat.parameters.properties.timeout_ms)
  assert.ok(chat.parameters.properties.wait)
  assert.ok(chat.parameters.properties.read)
  assert.equal(chat.parameters.additionalProperties, false)

  const model = ctx.registered.find((t) => t.name === 'qwen_model')
  assert.deepEqual(model.parameters.required, ['model'])
})

test('qwen_chat 的描述把会话语义和耗时预期讲清楚', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const history = ctx.registered.find((t) => t.name === 'qwen_history')
  assert.ok(history.parameters.properties.session)
  assert.ok(history.parameters.properties.limit)
  assert.deepEqual(history.parameters.required ?? [], [])

  const chat = ctx.registered.find((t) => t.name === 'qwen_chat')
  assert.match(chat.description, /session/)
  assert.match(chat.description, /10~40 秒/)
  assert.match(chat.description, /qwen_sessions/)
})

test('配置 formatHint 后，描述会说明插件已附加格式约定', () => {
  const ctx = fakeCtx()
  apply(ctx, { formatHint: '- 用 ## 作章节标题' })
  const history = ctx.registered.find((t) => t.name === 'qwen_history')
  assert.ok(history.parameters.properties.session)
  assert.ok(history.parameters.properties.limit)
  assert.deepEqual(history.parameters.required ?? [], [])

  const chat = ctx.registered.find((t) => t.name === 'qwen_chat')
  assert.match(chat.description, /插件自动附加/)
})

test('enabled: false 时不注册任何工具', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('pickTarget 只认千问页面', () => {
  const pick = QwenBridge.pickTarget
  assert.equal(pick([]), null)
  assert.equal(pick([{ type: 'page', url: 'https://www.google.com/' }]), null)
  assert.equal(pick([{ type: 'service_worker', url: 'https://www.qianwen.com/sw.js' }]), null)

  const chat = { type: 'page', url: 'https://www.qianwen.com/chat/abc123' }
  const home = { type: 'page', url: 'https://www.qianwen.com/' }
  assert.equal(pick([home, chat]), chat)
  assert.equal(pick([home]), home)
})

test('waitAnswer 不把只有思考卡的回答当成完成', async () => {
  const { QwenBridge } = await import('../lib/bridge.mjs')
  const b = new QwenBridge({ port: 0 })
  const seen = []
  // 前两次只看到思考卡（hasAnswerCard=false），第三次正文才出现
  const feed = [
    { count: 1, text: '思考已完成\n理解需求\n我会先理解你的目标', hasAnswerCard: false },
    { count: 1, text: '思考已完成\n理解需求\n我会先理解你的目标', hasAnswerCard: false },
    { count: 1, text: 'A. 卡在哪个函数\nts_ecm.c → ts_ecm_kick()', hasAnswerCard: true },
    { count: 1, text: 'A. 卡在哪个函数\nts_ecm.c → ts_ecm_kick()', hasAnswerCard: true },
  ]
  let i = 0
  b.readAnswer = async () => {
    const v = feed[Math.min(i++, feed.length - 1)]
    seen.push(v.hasAnswerCard)
    return v
  }
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 5000, settleMs: 1 })
  assert.match(r.text, /卡在哪个函数/)
  assert.ok(seen.includes(false), '应当先读到过只有思考卡的状态')
})

test('只有思考卡、始终没有正文时抛错而不是返回思考过程', async () => {
  const { QwenBridge } = await import('../lib/bridge.mjs')
  const b = new QwenBridge({ port: 0 })
  b.readAnswer = async () => ({
    count: 1,
    text: '理解用户需求\n我会先理解你的目标、输入内容和预期结果',
    hasAnswerCard: false,
  })
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 800, settleMs: 1 }),
    /没有给出正文/,
  )
})

test('额度到顶时抛错，不把限流通知当成回答', async () => {
  const { QwenBridge } = await import('../lib/bridge.mjs')
  const b = new QwenBridge({ port: 0 })
  b.newChat = async () => true
  b.readAnswer = async () => ({ count: 0, text: '' })
  b.captchaVisible = async () => false
  b.send = async () => {}
  b.currentSessionId = async () => 'abc'
  b.waitAnswer = async () => ({
    text: '深度思考已完成\n你在5小时内的累计用量已达到积分使用上限，我们将在 12月10日 01:48 为你恢复当前任务。',
    truncated: false,
  })
  await assert.rejects(() => b.ask({ prompt: 'x' }), /用量到了上限/)
})

test('正常回答不会被额度检测误伤', async () => {
  const { QwenBridge } = await import('../lib/bridge.mjs')
  const b = new QwenBridge({ port: 0 })
  b.newChat = async () => true
  b.readAnswer = async () => ({ count: 0, text: '' })
  b.captchaVisible = async () => false
  b.send = async () => {}
  b.currentSessionId = async () => 'abc'
  b.waitAnswer = async () => ({ text: '63', truncated: false })
  const r = await b.ask({ prompt: 'x' })
  assert.equal(r.answer, '63')
})
