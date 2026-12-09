#!/usr/bin/env node
/**
 * 读出一个千问会话里的问答记录。
 *
 *   node tools/history.mjs --json
 *   node tools/history.mjs --json --session 0070b9fc... --limit 3
 *
 * 不传 --session 就读当前页面上那个会话。
 */

import { QwenBridge, DEFAULT_PORT, DEFAULT_HOME } from '../lib/bridge.mjs'

const HELP = `用法:
  node tools/history.mjs [选项]

选项:
  --session <id>       会话 id；不传读当前页面
  --limit <n>          只返回最近 n 轮（默认 10）
  --cdp <端口>         CDP 调试端口（默认 ${DEFAULT_PORT}）
  --exe <路径>         Chrome 主程序（不传用插件配置里的）
  --site <url>         站点地址（默认 ${DEFAULT_HOME}）
  --stdin-json         从 stdin 读 JSON 请求
  --json               输出 JSON
  -h, --help           显示本帮助
`

const opts = {
  session: '',
  limit: 10,
  cdp: DEFAULT_PORT,
  exe: '',
  site: DEFAULT_HOME,
  stdinJson: false,
  json: false,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--session': opts.session = argv[++i]; break
    case '--limit': opts.limit = Number(argv[++i]) || 10; break
    case '--cdp': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) { console.error(`失败: ${obj.error}`); return }
  if (!obj.items.length) { console.log('（这个会话没有对话记录）'); return }
  for (const it of obj.items) {
    console.log('Q: ' + it.question.split('\n').slice(-1)[0].slice(0, 80))
    console.log('A: ' + it.answer.split('\n')[0].slice(0, 80))
    console.log('')
  }
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const bridge = new QwenBridge({ port: opts.cdp, chromeExe: opts.exe || undefined, siteUrl: opts.site })

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    if (j.session) opts.session = String(j.session)
    if (Number(j.limit) > 0) opts.limit = Number(j.limit)
  }
  await bridge.connect()
  if (opts.session) {
    const ok = await bridge.openSession(opts.session)
    if (!ok) throw new Error(`打不开会话 ${opts.session}：可能 id 不对，或不在当前账号下`)
  }
  const r = await bridge.history({ limit: opts.limit })
  out({ ok: true, items: r.items, total: r.total, session: opts.session || (await bridge.currentSessionId()) })
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge.close()
}
