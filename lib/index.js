/**
 * dsh-qwen-chat —— 让 DSH 里的 agent 直接使用千问网页版。
 *
 * 做法：不碰千问的私有接口；用一个专用 Chrome 配置目录（登录态存那里）
 * 带 --remote-debugging-port 启动，再用 CDP 驱动页面：Input.insertText 把问题
 * 打进 Slate 富文本编辑器，点「发送消息」，轮询到回答稳定后把文本取回来。
 *
 * 架构：插件是薄壳，真正干活的是 tools/qwen.mjs（独立 node 子进程）。
 * 一次提问可能等几十秒，放主进程会把界面卡住。
 *
 * @module dsh-qwen-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-qwen-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const QWEN_MJS = path.join(HERE, '..', 'tools', 'qwen.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9333,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://www.qianwen.com/chat',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  autoThinking: false,
  newChatPerTask: true,
  formatHint: '',
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    autoLaunch: c.autoLaunch === undefined ? DEFAULTS.autoLaunch : Boolean(c.autoLaunch),
    appMode: c.appMode === undefined ? DEFAULTS.appMode : Boolean(c.appMode),
    autoThinking: c.autoThinking === undefined ? DEFAULTS.autoThinking : Boolean(c.autoThinking),
    newChatPerTask: c.newChatPerTask === undefined ? DEFAULTS.newChatPerTask : Boolean(c.newChatPerTask),
    formatHint: typeof c.formatHint === 'string' ? c.formatHint : DEFAULTS.formatHint,
  }
}

/**
 * 跑一次 tools/qwen.mjs，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number, timeoutMessage?: string, failLabel?: string}} opts
 */
function runScript(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [QWEN_MJS, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: opts.timeoutMessage || `子进程超时（>${Math.round(opts.timeoutMs / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || (opts.failLabel || '执行失败') + '（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/**
 * 生成 qwen_chat 的描述。
 * @param {object} config 解析后的配置
 */
function buildChatDescription(config) {
  const lines = [
    '把问题发给千问网页版（Qwen），拿回它生成的纯文本回答。适合当第二意见、中文写作，或复用它账号里的额度。',
    '',
    '何时使用：',
    '- 需要与当前模型不同的第二意见，或想让两边的答案互相印证。',
    '- 中文写作、润色、改写这类语感活。',
    '- 要理解整份代码文件的逻辑：用 `files` 传路径，千问读全文（不是摘要），主模型上下文不涨。',
    '- 用户明确要求「去问千问」「用 Qwen 试试」。',
    '',
    '何时不用：',
    '- 几秒内就该有答案的小问题：千问是单界面串行执行，一次调用通常 10~40 秒，长文更久。',
    '- 要出图片：千问网页的生图走的是另一套入口，本工具只处理文字对话。',
    '- 用户正在手动操作千问窗口时不要发起调用：自动化会与真人抢同一个界面。',
    '',
    '用法：',
    '- 一次只问一件事，`prompt` 写清楚。要问几件就分多次调用。',
    '- 传文件时 `prompt` 只写要它做什么，绝不把文件内容读出来贴进去——那样内容会先占满你的上下文，还会受 `prompt` 字符上限限制。',
    '- 会话：不给 `session` 就新开一个干净会话（不带任何上文）；给已有会话的 id 或标题就在那个会话里问，能延续上下文。连续追问必须传同一个值，否则千问看不到上一轮。',
    '- 不知道有哪些会话、或只记得标题，用 `qwen_sessions` 查。',
    '- 想临时换模型就给 `model`（"Qwen-快速" 或 "Qwen3.7-Max"）；不传就沿用网页当前的模型。切换是持久的，之后所有调用都用那个模型，所以只在用户要求时改。',
    '',
  ]
  if (String(config.formatHint || '').trim()) {
    lines.push(
      '输出格式（插件自动附加，不要再要求一遍）：',
      '每次调用前，插件会把一段 Markdown 格式约定拼在 `prompt` 前面发给千问。',
      '所以 `prompt` 里只写问题本身，不要重复写格式要求。',
      '',
    )
  }
  lines.push('返回 `text`、`session_id` 与耗时。`truncated` 为 true 表示等到超时、只拿到已生成的部分。')
  return lines.join('\n')
}

const CHAT_PARAMETERS = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '要问千问的问题或指令。上限 9000 字符——千问编辑器在 1 万字符处硬截断且不报错，'
        + '超出的部分模型看不到。要给它读长内容就用 files 传路径，不要贴进这里。',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: '随问题上传的本地文件绝对路径，最多 10 个（实测传 20 个只挂上 10 个，多出的静默丢弃）。'
        + '支持 PDF/Word/Excel/PPT/MD/TXT/CSV/图片等。千问读的是全文而不是摘要'
        + '（实测 17KB 文档里中间和末尾的标记都能答对）。传文件时 prompt 里只写要它做什么。',
    },
    session: {
      type: 'string',
      description: '已有会话的 id（32 位十六进制）或标题。不给就新开一个会话。',
    },
    model: {
      type: 'string',
      description: '临时切换模型后再提问："Qwen-快速" 或 "Qwen3.7-Max"。不传则沿用网页当前模型。',
    },
    timeout_ms: {
      type: 'number',
      description: '等待回答的上限，毫秒，默认 180000。带大文件时明显更慢，建议给 300000。',
    },
    wait: {
      type: 'boolean',
      description: '默认 true：发出后等回答再返回。设成 false 就是异步提交——发完立刻返回 session_id，'
        + '不等回答。适合长任务：拿到 id 后过一段时间用 read: true 回来取结果。',
    },
    read: {
      type: 'boolean',
      description: '只读不发送：打开 session 指定的会话，读出它最后一条回答。配合 wait: false 取结果。'
        + '设成 true 时不需要 prompt。',
    },
  },
  required: [],
  additionalProperties: false,
}

const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '千问回答的正文' },
      seconds: { type: 'number', description: '耗时（秒）' },
      session_id: { type: 'string', description: '实际使用的千问会话 id' },
      attached: { type: 'number', description: '实际挂上的附件数' },
      model: { type: 'string', description: '本次使用的模型名' },
      truncated: { type: 'boolean', description: '是否因超时只拿到部分回答' },
      pending: { type: 'boolean', description: 'true 表示这次只提交了任务，回答还没取回' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    const bits = [`${value.seconds.toFixed(1)}s`]
    if (value.model) bits.push(value.model)
    if (value.attached) bits.push(`${value.attached} 个附件`)
    if (value.session_id) bits.push(`会话 ${value.session_id}`)
    if (value.truncated) bits.push('超时截断，仅为已生成部分')
    if (value.pending) {
      bits.push('已提交，回答待取')
      if (!value.text) {
        return [{
          type: 'text',
          text: `千问已收到任务（${bits.join('，')}）。\n回答还在生成，稍后用 session: "${value.session_id}", read: true 取回。`,
        }]
      }
    }
    return [{ type: 'text', text: `千问回答（${bits.join('，')}）：\n${value.text}` }]
  },
}

const HISTORY_DESCRIPTION = [
  '读出一个千问会话里已经发生过的问答，按轮返回（question + answer）。',
  '',
  '何时使用：',
  '- 想接着上一轮继续追问，但不知道上一轮问了什么、答了什么。',
  '- 千问给出的回答里提到了「上面那份分析」，而你的上下文里没有那份内容。',
  '- 需要核对某个结论是不是千问自己说的，还是被误传的。',
  '',
  '一次调用只发一条消息、拿一条回答，历史不会自动带过来——要看前面的轮次就用这个工具。',
  '不传 session 就读当前页面上的那个会话；要读别的会话，先用 qwen_sessions 拿 id。',
  '',
  'answer 是千问这一轮的正文（已排除思考过程）。附件不会展开，question 里只留文件名和大小。',
].join('\n')

const HISTORY_PARAMETERS = {
  type: 'object',
  properties: {
    session: { type: 'string', description: '会话 id（来自 qwen_sessions）。不传就用当前页面上的会话。' },
    limit: { type: 'number', description: '只返回最近几轮，默认 10。' },
  },
  additionalProperties: false,
}

const HISTORY_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '用户这一轮问的内容（附件以文件名+大小出现）' },
            answer: { type: 'string', description: '千问这一轮的正文' },
          },
          required: ['question', 'answer'],
          additionalProperties: false,
        },
      },
      total: { type: 'number', description: '会话里一共多少轮' },
      session: { type: 'string', description: '实际读取的会话 id' },
    },
    required: ['items'],
    additionalProperties: false,
  },
  render: (_a, v) => {
    if (!v.items?.length) return '这个会话还没有对话记录'
    return `${v.items.length} 轮${v.total > v.items.length ? `（共 ${v.total} 轮）` : ''}`
  },
}

const SESSIONS_DESCRIPTION = [
  '列出千问侧边栏里的会话，返回每个会话的 id 和标题。',
  '',
  '何时使用：',
  '- 想接着某个旧会话继续问，但只记得标题、不知道 id —— 拿到 id 后传给 `qwen_chat` 的 `session`。',
  '- 想确认某个会话是否已经建出来，或当前打开的是哪一个。',
  '',
  '限制：只覆盖侧边栏当前渲染出来的会话。折叠的分组、需要滚动才加载的更早会话不会出现 —— 要列全，先在侧边栏展开并滚到底，再调用一次。',
].join('\n')

const SESSIONS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      count: { type: 'number' },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            active: { type: 'boolean' },
          },
          required: ['id', 'title', 'active'],
          additionalProperties: false,
        },
      },
    },
    required: ['count', 'sessions'],
    additionalProperties: false,
  },
  render: (_args, value) => {
    if (!value.count) return [{ type: 'text', text: '侧边栏里没找到会话（千问可能没打开，或列表还没加载）。' }]
    const lines = value.sessions.map((s) => `${s.active ? '* ' : '  '}${s.id}  ${s.title}`)
    return [{ type: 'text', text: `千问会话（${value.count} 个，* 为当前会话）：\n${lines.join('\n')}` }]
  },
}

const STATUS_DESCRIPTION = [
  '检查千问专用浏览器是否可被驱动：调试端口是否在监听、千问页面是否存在、是否已登录、当前会话与模型。',
  '',
  '何时使用：',
  '- `qwen_chat` 报连接失败、找不到页面、超时，先用它定位是哪一环断了。',
  '- 用户问「千问插件能用吗」时。',
  '',
  '返回 `cdpAlive`（浏览器没启动）、`pageFound`（浏览器在但没开千问）、`loggedIn`（开了但没登录）三类故障的区分。',
].join('\n')

const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      url: { type: 'string' },
      loggedIn: { type: 'boolean' },
      model: { type: 'string' },
      sessionId: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive'],
    additionalProperties: false,
  },
  render: (_a, v) => [{ type: 'text', text: v.hint || (v.cdpAlive ? '千问浏览器在线' : '千问浏览器离线') }],
}

const MODEL_DESCRIPTION = [
  '切换千问网页当前使用的模型，可选："Qwen-快速"（综合助手，回答快）、"Qwen3.7-Max"（默认，擅长代码和复杂任务）。',
  '',
  '何时使用：',
  '- 用户明确说「用快速模型」「切到 Max」「换个模型再问」。',
  '',
  '注意：切换是持久的，会影响之后所有 `qwen_chat` 调用，也会改变用户自己在千问窗口里看到的模型。只在用户要求时改。多数情况下直接在 `qwen_chat` 里传 `model` 更省事。',
].join('\n')

const MODEL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      model: { type: 'string', description: '切换后的当前模型名' },
    },
    required: ['model'],
    additionalProperties: false,
  },
  render: (_a, v) => [{ type: 'text', text: `千问模型已切换到：${v.model}` }],
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {unknown} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtime
  try {
    runtime = resolveRuntime(process.env.DSH_HOME)
  } catch (e) {
    console.error('[dsh-qwen-chat] ' + (e?.message || e))
    return
  }

  const basePayload = {
    cdpPort: config.cdpPort,
    chromeExe: config.chromeExe,
    profileDir: config.profileDir,
    homeUrl: config.homeUrl,
    autoLaunch: config.autoLaunch,
    appMode: config.appMode,
    autoThinking: config.autoThinking,
  }

  ctx.tools.register({
    name: 'qwen_chat',
    description: buildChatDescription(config),
    parameters: CHAT_PARAMETERS,
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const readOnly = args.read === true
      const session = args.session ? String(args.session) : ''
      const prompt = String(args.prompt ?? '').trim()
      if (!readOnly && !prompt) throw new Error('prompt 不能为空')
      if (readOnly && !session) throw new Error('read: true 需要同时给 session（上一次调用返回的 session_id）')
      const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs

      const result = await runScript(runtime, {
        ...basePayload,
        action: readOnly ? 'read' : 'chat',
        prompt,
        files: readOnly ? [] : (Array.isArray(args.files) ? args.files.filter(Boolean) : []),
        session,
        model: args.model ? String(args.model) : '',
        timeoutMs,
        wait: args.wait !== false,
        formatHint: config.formatHint,
      }, {
        signal: exec.signal,
        timeoutMs,
        timeoutMessage: `千问回答超时（>${Math.round(timeoutMs / 1000)}s）`,
        failLabel: readOnly ? '读取千问回答失败' : '千问对话失败',
      })

      if (!result?.ok) throw new Error(result?.error || '千问对话失败（无返回）')
      return {
        text: String(result.answer ?? ''),
        seconds: Number(result.ms) > 0 ? Number(result.ms) / 1000 : 0,
        session_id: result.sessionId ? String(result.sessionId) : undefined,
        model: result.model ? String(result.model) : undefined,
        truncated: Boolean(result.truncated),
        pending: Boolean(result.pending),
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_history',
    description: HISTORY_DESCRIPTION,
    parameters: HISTORY_PARAMETERS,
    output: HISTORY_OUTPUT,
    async execute(args, exec) {
      const session = String(args.session ?? '').trim()
      const limit = Number(args.limit) > 0 ? Number(args.limit) : 10
      const r = await runScript(runtime, {
        ...basePayload,
        action: 'history',
        session,
        limit,
      }, {
        script: HISTORY_MJS,
        signal: exec.signal,
        timeoutMs: 90000,
        timeoutMessage: '读取千问历史超时（>90s）',
        failLabel: '读取千问历史失败',
      })
      if (!r?.ok) throw new Error(r?.error || '读取千问历史失败（无返回）')
      return {
        items: Array.isArray(r.items)
          ? r.items.map((x) => ({ question: String(x?.question ?? ''), answer: String(x?.answer ?? '') }))
          : [],
        total: Number(r.total ?? 0),
        ...(r.session ? { session: String(r.session) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_sessions',
    description: SESSIONS_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: SESSIONS_OUTPUT,
    async execute(_args, exec) {
      const result = await runScript(runtime, { ...basePayload, action: 'sessions' }, {
        signal: exec.signal,
        timeoutMs: 60000,
        timeoutMessage: '列出千问会话超时（>60s）',
        failLabel: '列出会话失败',
      })
      if (!result?.ok) throw new Error(result?.error || '列出千问会话失败（无返回）')
      const sessions = Array.isArray(result.sessions) ? result.sessions : []
      return {
        count: Number(result.count) || sessions.length,
        sessions: sessions.map((s) => ({
          id: String(s.id ?? ''),
          title: String(s.title ?? ''),
          active: Boolean(s.active),
        })),
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_status',
    description: STATUS_DESCRIPTION,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute(_args, exec) {
      const r = await runScript(runtime, { ...basePayload, action: 'status' }, {
        signal: exec.signal,
        timeoutMs: 45000,
        timeoutMessage: '检查千问状态超时（>45s）',
        failLabel: '检查状态失败',
      })
      if (!r?.ok) throw new Error(r?.error || '检查千问状态失败（无返回）')
      let hint = ''
      if (!r.cdpAlive) {
        hint = r.chromeExeExists
          ? `千问专用浏览器没在运行（端口 ${r.port} 无响应）。调用 qwen_chat 会自动用 "${r.chromeExe}" 拉起它。`
          : `找不到 Chrome 主程序：${r.chromeExe || '(未配置)'}（请在插件配置里改 chromeExe）`
      } else if (!r.pageFound) {
        hint = '浏览器在跑，但里面没有千问页面。请打开 https://www.qianwen.com/ 后重试。'
      } else if (r.loggedIn === false) {
        hint = '千问页面开着，但没登录。请在那个窗口里登录一次，登录态会保存在专用配置目录里。'
      } else {
        hint = `千问在线（${r.model || '模型未知'}，会话 ${r.sessionId || '新会话'}）`
      }
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.loggedIn === undefined || r.loggedIn === null ? {} : { loggedIn: Boolean(r.loggedIn) }),
        ...(r.model ? { model: String(r.model) } : {}),
        ...(r.sessionId ? { sessionId: String(r.sessionId) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        hint,
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_model',
    description: MODEL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: '目标模型名，例如 "Qwen-快速" 或 "Qwen3.7-Max"。',
        },
      },
      required: ['model'],
      additionalProperties: false,
    },
    output: MODEL_OUTPUT,
    async execute(args, exec) {
      const model = String(args.model ?? '').trim()
      if (!model) throw new Error('model 不能为空')
      const r = await runScript(runtime, { ...basePayload, action: 'model', model }, {
        signal: exec.signal,
        timeoutMs: 90000,
        timeoutMessage: '切换模型超时（>90s）',
        failLabel: '切换模型失败',
      })
      if (!r?.ok) throw new Error(r?.error || '切换模型失败（无返回）')
      return { model: String(r.model || model) }
    },
  })
}

export default { name, inject, apply }
