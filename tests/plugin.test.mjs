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
  assert.equal(c.homeUrl, 'https://www.qianwen.com/')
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
  assert.equal(bad.homeUrl, 'https://www.qianwen.com/')
})

test('apply 注册四个工具，名字与参数都对', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const names = ctx.registered.map((t) => t.name).sort()
  assert.deepEqual(names, ['qwen_chat', 'qwen_model', 'qwen_sessions', 'qwen_status'])

  const chat = ctx.registered.find((t) => t.name === 'qwen_chat')
  assert.deepEqual(chat.parameters.required, ['prompt'])
  assert.ok(chat.parameters.properties.session)
  assert.ok(chat.parameters.properties.model)
  assert.ok(chat.parameters.properties.timeout_ms)
  assert.equal(chat.parameters.additionalProperties, false)

  const model = ctx.registered.find((t) => t.name === 'qwen_model')
  assert.deepEqual(model.parameters.required, ['model'])
})

test('qwen_chat 的描述把会话语义和耗时预期讲清楚', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_chat')
  assert.match(chat.description, /session/)
  assert.match(chat.description, /10~40 秒/)
  assert.match(chat.description, /qwen_sessions/)
})

test('配置 formatHint 后，描述会说明插件已附加格式约定', () => {
  const ctx = fakeCtx()
  apply(ctx, { formatHint: '- 用 ## 作章节标题' })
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
