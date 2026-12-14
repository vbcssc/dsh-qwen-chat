#!/usr/bin/env node
/**
 * dsh-qwen-chat 的子进程入口：从 stdin 读一段 JSON，跑一个动作，把结果 JSON 打到 stdout。
 *
 * 独立成子进程的好处：等待回答可能几十秒，放在 DSH 主进程里会卡住界面；
 * 而且这个文件可以直接 `node tools/qwen.mjs --stdin-json --json` 手工调试。
 */
import { QwenBridge, DEFAULT_PORT, DEFAULT_HOME } from '../lib/bridge.mjs'

function readStdin() {
  return new Promise((resolve) => {
    const chunks = []
    process.stdin.on('data', (d) => chunks.push(d))
    process.stdin.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) }
      catch { resolve({ __parseError: raw.slice(0, 300) }) }
    })
    process.stdin.on('error', () => resolve({}))
  })
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj))
}

async function main() {
  const p = await readStdin()
  if (p.__parseError) { out({ ok: false, error: 'stdin 不是合法 JSON: ' + p.__parseError }); return }

  const port = Number(p.cdpPort) > 0 ? Number(p.cdpPort) : DEFAULT_PORT
  const makeBridge = (autoLaunch) => new QwenBridge({
    port,
    chromeExe: p.chromeExe || '',
    profileDir: p.profileDir || '',
    homeUrl: p.homeUrl || DEFAULT_HOME,
    autoLaunch,
    appMode: p.appMode !== false,
    autoThinking: p.autoThinking !== false,
  })

  const action = String(p.action || 'chat')
  const timeoutMs = Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : 180000

  if (action === 'status') {
    const bridge = makeBridge(false)
    const st = await bridge.status()
    out({ ok: true, ...st })
    return
  }

  const bridge = makeBridge(p.autoLaunch !== false)
  try {
    await bridge.connect()

    if (action === 'sessions') {
      const list = await bridge.sessions()
      out({ ok: true, count: list.length, sessions: list })
      return
    }

    if (action === 'model') {
      const now = await bridge.setModel(String(p.model || ''))
      out({ ok: true, model: now })
      return
    }

    if (action === 'chat') {
      const prompt = String(p.prompt || '').trim()
      if (!prompt) { out({ ok: false, error: 'prompt 不能为空' }); return }
      // session 既可以是 id，也可以是标题：标题需要先换成 id
      let sessionId = p.session ? String(p.session).trim() : ''
      if (sessionId && !/^[0-9a-f]{16,}$/i.test(sessionId)) {
        const list = await bridge.sessions()
        const hit = list.find((x) => x.title === sessionId) || list.find((x) => x.title.includes(sessionId))
        if (!hit) {
          out({ ok: false, error: `没有标题含「${sessionId}」的会话；先用 qwen_sessions 看现有会话，或省略 session 新开一个` })
          return
        }
        sessionId = hit.id
      }

      const hint = typeof p.formatHint === 'string' ? p.formatHint.trim() : ''
      const text = hint ? `${hint}\n\n${prompt}` : prompt
      const files = Array.isArray(p.files) ? p.files.filter(Boolean) : []
      const r = await bridge.ask({
        prompt: text,
        files,
        sessionId: sessionId || undefined,
        timeoutMs,
        model: p.model ? String(p.model) : '',
        wait: p.wait !== false,
      })
      out({
        ok: true,
        answer: r.answer,
        sessionId: r.sessionId,
        attached: r.attached || 0,
        truncated: r.truncated,
        pending: Boolean(r.pending),
        ms: Math.round(r.seconds * 1000),
        model: await bridge.currentModel().catch(() => ''),
        loggedIn: await bridge.isLoggedIn().catch(() => null),
      })
      return
    }

    if (action === 'read') {
      // 异步取结果：只打开会话读最后一条回答，不发送任何东西
      let sessionId = p.session ? String(p.session).trim() : ''
      if (!sessionId) { out({ ok: false, error: 'read 需要 session（上一次调用返回的 sessionId）' }); return }
      if (!/^[0-9a-f]{16,}$/i.test(sessionId)) {
        const list = await bridge.sessions()
        const hit = list.find((x) => x.title === sessionId) || list.find((x) => x.title.includes(sessionId))
        if (!hit) {
          out({ ok: false, error: `没有标题含「${sessionId}」的会话；先用 qwen_sessions 看现有会话` })
          return
        }
        sessionId = hit.id
      }
      const t0 = Date.now()
      const r = await bridge.readSessionAnswer(sessionId, { timeoutMs })
      out({
        ok: true,
        answer: r.answer,
        sessionId: r.sessionId,
        pending: Boolean(r.pending),
        ms: Date.now() - t0,
      })
      return
    }

    out({ ok: false, error: '未知 action: ' + action })
  } finally {
    bridge.close()
  }
}

main().catch((e) => {
  out({ ok: false, error: (e && e.message) ? e.message : String(e) })
  process.exitCode = 1
})
