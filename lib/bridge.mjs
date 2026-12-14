/**
 * dsh-qwen-chat 的驱动层：用 CDP 操作一个专用的 Chrome 实例，把千问网页当接口用。
 *
 * 为什么不用 HTTP 接口：千问的会话接口要带 ut/签名参数，抓出来的请求换台机器就失效；
 * 而 DOM 这一层是用户看到的那一层，改版时才需要跟着调。
 *
 * 为什么走 CDP 而不是 Playwright：插件里要尽量减少依赖，Node ≥ 22 自带全局 WebSocket，
 * 一条 Runtime.evaluate 就能把页面 DOM 读写完，Input.insertText 又能让 Slate 富文本编辑器
 * 真正接收文本（直接改 innerHTML 或 execCommand 只动 DOM，React 状态不变，发送按钮仍然禁用）。
 *
 * @module dsh-qwen-chat/bridge
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9333
/**
 * 对话界面。
 *
 * 不能用根路径：它会重定向到 `/chat/workbench`，那是「千问Go!」个人助理工作台，
 * 没有「添加附件」按钮，输入框 placeholder 也是「今天一起做点什么？」。
 * `/chat` 才是带附件按钮的问答界面（placeholder「向千问提问」）。
 */
export const DEFAULT_HOME = 'https://www.qianwen.com/chat'

/**
 * 单条文本的上限。
 *
 * 实测千问编辑器（Slate）在 1 万字符处硬截断：插入 3 万/4 万/5 万字符，编辑器里
 * 都只剩 10000，且不报错。取 9000 留余量——实测插入 10000 后编辑器报 9979。
 * 只约束 prompt 文本；通过 files 上传的文件不受这个限制。
 */
const MAX_PROMPT_CHARS = 9000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 千问输入框是 Slate 富文本，不是 textarea。 */
const EDITOR_SEL = 'div[contenteditable="true"]'
const SEND_SEL = 'button[aria-label="发送消息"]'
const ANSWER_SEL = '.chat-answers-card-wrap'
/** 输入框下方那个「思考研究」开关，aria-pressed 表示亮没亮。 */
const THINKING_SEL = 'button[aria-label="思考研究"]'
/** 快速模型的名字里带「快速」；它在网页上默认关掉思考研究。 */
const FAST_MODEL_RE = /快速/

/**
 * 定位顶栏那个模型切换按钮。
 *
 * 它没有 aria-label、没有稳定 id，文字又和侧边栏底部的用户名（Qwen8181）同为「Qwen」开头，
 * 所以三条一起判：文字像模型名、元素很浅、鼠标是 pointer、位置在页面顶部的右半区。
 */
const MODEL_TRIGGER_EXPR = `[...document.querySelectorAll('div,button,span')].find((e) => {
  const t = (e.innerText || '').trim()
  if (e.children.length > 2 || t.length < 4 || t.length > 20) return false
  if (!/^Qwen[-A-Za-z0-9.\\u4e00-\\u9fa5]{0,14}$/.test(t)) return false
  if (getComputedStyle(e).cursor !== 'pointer') return false
  const r = e.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && r.height < 60 && r.y < 120
})`

/** 打开模型下拉。 */
const OPEN_MODEL_MENU = `(() => {
  const el = ${MODEL_TRIGGER_EXPR}
  if (!el) return 'no-trigger'
  el.click()
  return 'opened'
})()`

/**
 * 一个极简 CDP 客户端（只依赖 Node 内置全局 WebSocket）。
 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._listeners = new Map()
    this._closed = false
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) {
        // 事件（Page.fileChooserOpened 等）走这里，按方法名分发给订阅者
        const hs = this._listeners.get(msg.method)
        if (hs) {
          for (const h of hs) {
            try { h(msg.params || {}) } catch { /* 监听器异常不能拖垮会话 */ }
          }
        }
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件会兜底 */ })
  }

  /** 发一条 CDP 命令，返回 result。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /**
   * 订阅一条 CDP 事件。
   * @param {string} method 例如 `Page.fileChooserOpened`
   * @param {(params: object) => void} handler
   * @returns {() => void} 取消订阅
   */
  on(method, handler) {
    if (!this._listeners.has(method)) this._listeners.set(method, new Set())
    this._listeners.get(method).add(handler)
    return () => { this._listeners.get(method)?.delete(handler) }
  }

  /** 在页面里执行一段 JS，返回其值。 */  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 500))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

/** 打开一个 WebSocket（带超时）。 */
function openWebSocket(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('当前 Node 没有全局 WebSocket（需要 Node ≥ 22），无法连 CDP'))
      return
    }
    const ws = new WebSocket(url)
    const timer = setTimeout(() => {
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('连接 CDP 超时: ' + url))
    }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 CDP 失败: ' + url)) })
  })
}

/** 调试端口是否在监听。 */
export async function isCdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) })
    return r.ok
  } catch { return false }
}

/** 列出 CDP 目标。 */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
  if (!r.ok) throw new Error(`读取 CDP 目标列表失败（HTTP ${r.status}）`)
  return r.json()
}

/**
 * 用专用配置目录拉起 Chrome。
 *
 * 必须带 --user-data-dir：Chrome 136 之后，默认配置目录会静默忽略调试端口；
 * 换一个目录才能同时拿到「可驱动」和「独立的登录态」。
 *
 * appMode 用 --app=<url> 启动：窗口没有地址栏、没有标签页，和桌面快捷方式是同一套参数，
 * 用户看到的就只是一个千问客户端窗口。关掉它的代价是没法在同一个窗口里开别的网址。
 */
function launchChrome({ exe, profileDir, port, url, appMode }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--restore-last-session',
    // 屏幕锁定或窗口被遮挡时，Chrome 会节流/冻结后台渲染进程：
    // 定时器停走、DOM 停止更新，读回答只能拿到空字符串。这几个开关关掉这类节流。
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    appMode ? `--app=${url}` : url,
  ]
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
}

/** 等调试端口起来。 */
export async function waitForCdp(port, timeoutMs = 60000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await isCdpAlive(port)) return true
    await sleep(500)
  }
  return false
}

/**
 * 千问网页的驱动封装。
 */
export class QwenBridge {
  /**
   * 默认配置目录：%LOCALAPPDATA%\dsh\chrome-profile。
   *
   * 名字里没带 -qwen 后缀是历史原因（这个插件最早建，那时还没有别的 chat 插件）。
   * 保持这个名字是为了不动已在用的登录态：配置里留空就落到这里，换电脑也能
   * 自动推导出来，不用再手填带用户名的绝对路径。
   */
  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile')
  }

  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? ''
    this.profileDir = options.profileDir || QwenBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.autoLaunch = options.autoLaunch !== false
    /** true = 用 --app 起成独立应用窗口（像客户端），false = 普通浏览器窗口 */
    this.appMode = options.appMode !== false
    /** true = 快速模型下自动点亮「思考研究」（默认关：那会明显变慢） */
    this.autoThinking = options.autoThinking === true
    this.session = null
  }

  /** 确保有带调试端口的千问页面，并连上它。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(
          `千问专用浏览器没有在运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port}\n` +
          '或在插件配置里打开 autoLaunch。'
        )
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}，请在插件配置里改成实际路径`)
      }
      if (!this.profileDir) {
        throw new Error('插件配置缺少 profileDir：需要一个专用 Chrome 配置目录来保存千问登录态')
      }
      launchChrome({ exe: this.chromeExe, profileDir: this.profileDir, port: this.port, url: this.homeUrl, appMode: this.appMode })
      if (!(await waitForCdp(this.port, launchTimeoutMs))) {
        throw new Error(`启动 Chrome 后 ${Math.round(launchTimeoutMs / 1000)}s 内调试端口仍不可用（端口 ${this.port}）`)
      }
    }

    const targets = await listTargets(this.port)
    const page = QwenBridge.pickTarget(targets)
    if (!page) {
      throw new Error(
        '连上了调试端口，但没找到千问页面。\n' +
        '请确认那个 Chrome 里打开着 https://www.qianwen.com/ （插件只驱动千问标签页，不会去动别的页面）。'
      )
    }
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    // 目标页可能是后台标签：不激活、不开焦点仿真的话，Input.insertText 会被直接丢弃
    await this.session.send('Page.bringToFront').catch(() => {})
    await this.session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    return this.session
  }

  /** 从 CDP 目标里挑千问页面。 */
  static pickTarget(targets) {
    const pages = (targets || []).filter((t) => t.type === 'page' && /^https?:\/\//.test(t.url || ''))
    const qwen = pages.filter((t) => /(^|\.)qianwen\.com/.test(new URL(t.url).hostname))
    if (!qwen.length) return null
    // 正在聊的会话页优先，其次首页
    const chatting = qwen.find((t) => /\/chat\//.test(t.url))
    return chatting || qwen[0]
  }

  close() {
    this.session?.close()
    this.session = null
  }

  async evaluate(expr, timeoutMs = 30000) {
    if (!this.session) throw new Error('还没连上 CDP 会话')
    return await this.session.evaluate(expr, timeoutMs)
  }

  /** 当前页 URL。 */
  async currentUrl() {
    return await this.evaluate('location.href').catch(() => '')
  }

  /** 当前会话 id（新会话时为 null）。 */
  async currentSessionId() {
    const url = await this.currentUrl()
    // 只认十六进制 id：千问首页的「新对话」地址是 /chat/workbench，它不是会话
    const m = String(url || '').match(/\/chat\/([0-9a-f]{16,})/i)
    return m ? m[1] : null
  }

  /** 输入框是否可用。 */
  async hasComposer() {
    return await this.evaluate(`(() => {
      const el = document.querySelector('${EDITOR_SEL}')
      return !!(el && el.getBoundingClientRect().width > 0)
    })()`).catch(() => false)
  }

  /** 等输入框渲染出来。 */
  async waitComposer(timeoutMs = 30000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (await this.hasComposer()) return true
      await sleep(300)
    }
    return false
  }

  /** 页面里是否已登录（未登录时右上角有「登录」按钮）。 */
  async isLoggedIn() {
    return await this.evaluate(`(() => {
      const btns = [...document.querySelectorAll('button')]
      return !btns.some((b) => (b.innerText || '').trim() === '登录')
    })()`).catch(() => null)
  }

  /** 回到空白的新会话。 */
  async newChat() {
    // 不因为「已经在首页」就提前返回：首页输入框里可能残留着上次没发出去的附件
    // （实测累积到 4 个同名文件，导致千问收到消息后不生成）。
    // 重载一次页面，输入框和附件都会清掉。
    // 代价是模型选择也会重置回默认，所以先记下来，加载完再切回去。
    const prevModel = await this.currentModel().catch(() => '')
    await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
    for (let i = 0; i < 50; i++) {
      await sleep(300)
      // 配置里写了根路径或 workbench 时，千问会落到「千问Go!」工作台：
      // 那里没有「添加附件」，输入框是「今天一起做点什么？」。发现就纠回 /chat。
      if (await this.onWorkbench()) {
        await this.session.send('Page.navigate', { url: DEFAULT_HOME }).catch(() => {})
        await sleep(800)
        continue
      }
      if (!(await this.currentSessionId()) && (await this.hasComposer())) {
        if ((await this.countAttachments()) === 0) {
          await sleep(1200)
          if (prevModel) {
            const now = await this.currentModel().catch(() => '')
            if (now && now !== prevModel) await this.setModel(prevModel).catch(() => {})
          }
          return true
        }
      }
    }
    return false
  }

  /**
   * 当前是不是停在「千问Go!」工作台上。
   *
   * `/chat/workbench` 这个路径对插件不可用：它是个人助理工作台，没有「添加附件」
   * 按钮、也没有「发送消息」那一排，传文件和提问都会失败。根路径现在会重定向到它，
   * 所以不能把根路径当对话入口。
   */
  async onWorkbench() {
    const url = await this.currentUrl().catch(() => '')
    return /\/chat\/workbench/.test(url)
  }

  /** 打开已有会话。 */
  async openSession(id) {
    // homeUrl 本身就带 /chat（对话界面），再拼一次会得到 /chat/chat/<id>
    const base = this.homeUrl.replace(/\/+$/, '')
    const url = (/\/chat$/.test(base) ? `${base}/` : `${base}/chat/`) + encodeURIComponent(id)
    await this.session.send('Page.navigate', { url }).catch(() => {})
    for (let i = 0; i < 60; i++) {
      await sleep(300)
      if (await this.hasComposer()) {
        const cur = await this.currentSessionId()
        if (cur === id) return true
        return false
      }
    }
    return false
  }

  /**
   * 把 prompt 打进输入框并发送。
   *
   * 关键是「真实鼠标点击」：JS 里 ed.focus() 对 Slate 不生效——activeElement 会落到
   * 外层容器，随后的 Input.insertText 就被吞掉，输入框仍然只有 placeholder。
   * 所以先用 Input.dispatchMouseEvent 在编辑器中心按下松开，再 insertText 走真实输入路径，
   * 最后点 aria-label 为「发送消息」的按钮。
   */
  /** 窗口被最小化时把浏览器窗口还原，否则输入事件会被丢弃。 */
  async restoreWindow() {
    try {
      const { windowId } = await this.session.send('Browser.getWindowForTarget', {}, 8000)
      if (!windowId) return
      const { bounds } = await this.session.send('Browser.getWindowBounds', { windowId }, 8000)
      if (bounds && bounds.windowState && bounds.windowState !== 'normal') {
        await this.session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 8000)
        await sleep(400)
      }
    } catch { /* 拿不到窗口信息就按原样继续 */ }
  }

  /**
   * 让输入框获得焦点。
   *
   * 优先用 DOM.focus（渲染进程内的聚焦，不依赖窗口可见），失败再退回真实鼠标点击。
   * 为什么不用 JS 的 ed.focus()：Slate 会把 focus 处理到别处，activeElement 落到外层容器，
   * 后续 insertText 直接被吞掉。为什么鼠标点击不是首选：屏幕锁定时点击事件会被丢弃，
   * 而 DOM.focus 在锁屏下仍然有效。
   */
  async focusEditor() {
    const editorFocused = `(() => {
      const eds = [...document.querySelectorAll('${EDITOR_SEL}')]
      return eds.some((e) => e.contains(document.activeElement))
    })()`

    try {
      const { root } = await this.session.send('DOM.getDocument', { depth: 1 }, 8000)
      const { nodeId } = await this.session.send('DOM.querySelector', { nodeId: root.nodeId, selector: EDITOR_SEL }, 8000)
      if (nodeId) {
        await this.session.send('DOM.focus', { nodeId }, 8000)
        await sleep(120)
        if (await this.evaluate(editorFocused)) return 'dom-focus'
      }
    } catch { /* 退回鼠标点击 */ }

    const boxRaw = await this.evaluate(`(() => {
      const eds = [...document.querySelectorAll('${EDITOR_SEL}')]
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter((o) => o.r.width > 0 && o.r.height > 0)
      if (!eds.length) return ''
      const pick = eds.sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height)[0]
      return JSON.stringify({ x: Math.round(pick.r.x + pick.r.width / 2), y: Math.round(pick.r.y + pick.r.height / 2) })
    })()`)
    if (!boxRaw) throw new Error('找不到千问输入框（页面可能还没加载完，或界面改版了）')
    const { x, y } = JSON.parse(boxRaw)

    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }).catch(() => {})
    await sleep(80)
    await this.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await sleep(60)
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    await sleep(200)

    if (await this.evaluate(editorFocused)) return 'mouse'
    throw new Error('点不进千问输入框（焦点没落在编辑器上）。若屏幕处于锁定状态，请先解锁再调用。')
  }

  async send(prompt) {
    // 千问编辑器的容量是 1 万字符，超了它自己截断，不报错也不提示。
    // 实测插入 3 万/4 万/5 万，编辑器里都只剩 10000；要是末尾带标记，模型就看不到。
    // 在这里挡住，比让用户拿到一份基于残本的结论好。
    const len = String(prompt ?? '').length
    if (len > MAX_PROMPT_CHARS) {
      throw new Error(`文本太长：${len} 字符，超过千问输入框上限 ${MAX_PROMPT_CHARS}。\n` +
        '千问编辑器最多接受 1 万字符，超出的部分会被它自己截断（不报错），模型只看到前半段。\n' +
        '要给它看长内容，用 files 参数传文件路径——文件走上传，不受这个限制。')
    }
    // 页面导航过（新会话/打开旧会话）之后，焦点仿真和前台状态会丢，
    // 窗口被最小化时 CDP 的输入事件更是直接被丢弃。两个都要重新声明。
    await this.restoreWindow()
    await this.session.send('Page.bringToFront').catch(() => {})
    await this.session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    await sleep(200)

    await this.focusEditor()

    // 有残留文本就先全选，insertText 会整段替换
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
    }).catch(() => {})
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65,
    }).catch(() => {})
    await this.session.send('Input.insertText', { text: prompt })
    await sleep(300)

    const state = JSON.parse(await this.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      const ed = document.querySelector('${EDITOR_SEL}')
      return JSON.stringify({
        disabled: b ? b.disabled : null,
        text: ed ? (ed.innerText || '').trim().slice(0, 60) : '',
      })
    })()`))
    if (state.disabled !== false) {
      throw new Error(`千问没有接收这段文本（发送按钮不可用，输入框内容：${state.text || '空'}）。多半是页面改版，需要更新选择器。`)
    }

    const clicked = await this.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      if (!b) return 'no-button'
      b.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') throw new Error('找不到发送按钮，无法提交')
    return true
  }

  /** 读最后一条回答。 */
  /**
   * 读出当前会话里的问答记录。
   *
   * 每轮是一个 .chat-round，内部两个容器：question 装用户消息（附件列表也在里面），
   * answer 装千问这一轮的全部输出。answer 里除了正文还有思考卡，所以正文优先
   * 从 answer-common-card 取，取不到才退回过滤掉开头的思考标记。
   *
   * @param {{limit?: number}} [opts] 只返回最近 limit 轮
   */
  async history({ limit = 10 } = {}) {
    const raw = await this.evaluate(`(() => {
      const rounds = [...document.querySelectorAll('.chat-round')]
      const items = rounds.map((r) => {
        const q = r.querySelector('[class*="message-select-wrapper-question"]')
        const a = r.querySelector('[class*="message-select-wrapper-answer"]')
        const cards = a ? [...a.querySelectorAll('[class*="answer-common-card"]')]
          .map((c) => (c.innerText || '').trim()).filter(Boolean) : []
        const answer = cards.length
          ? cards.join('\\n\\n')
          : (a ? (a.innerText || '').replace(/^(执行代码|已完成分析|思考已完成)[^\\n]*\\n?/gm, '').trim() : '')
        return { question: q ? (q.innerText || '').trim() : '', answer }
      }).filter((x) => x.question || x.answer)
      return JSON.stringify(items)
    })()`).catch(() => null)
    if (!raw) return { items: [], total: 0 }
    const all = JSON.parse(raw)
    return { items: all.slice(-limit), total: all.length }
  }

  async readAnswer() {
    const raw = await this.evaluate(`(() => {
      const wraps = [...document.querySelectorAll('${ANSWER_SEL}')]
      if (!wraps.length) return JSON.stringify({ count: 0, text: '' })
      const last = wraps[wraps.length - 1]

      // 一轮回答会被拆成多张卡片：思考过程卡（「思考已完成」/「已完成分析」/联网搜索）
      // 在前，正文在 answer-common-card 里。优先只取正文卡；一张都没有才退回过滤老办法。
      const answerCards = [...last.querySelectorAll('[class*="answer-common-card"]')]
        .map((c) => (c.innerText || '').trim())
        .filter(Boolean)
      let text = answerCards.length
        ? answerCards.join('\\n\\n')
        : [...last.querySelectorAll('[class*="message-card"]')]
          .map((c) => (c.innerText || '').trim())
          .filter((t) => t && !/^(已完成分析|思考已完成)/.test(t))
          .join('\\n\\n')
      if (!text) text = (last.innerText || '').replace(/^(已完成分析|思考已完成)[^\\n]*\\n?/, '').trim()

      // 卡片里还嵌着「推荐追问」这类按钮，innerText 会把按钮文字一起带出来。
      // 把较长的按钮文字从正文里摘掉（「复制」这种两字按钮保留，免得误伤正文）。
      for (const b of last.querySelectorAll('button')) {
        const t = (b.innerText || '').trim()
        if (t.length >= 4 && t.length <= 60) text = text.split(t).join('')
      }
      return JSON.stringify({ count: wraps.length, text: text.replace(/\\n{3,}/g, '\\n\\n').trim(), hasAnswerCard: answerCards.length > 0 })
    })()`)
    return JSON.parse(raw)
  }

  /**
   * 等回答写完。
   *
   * 千问是流式的，而且会先出一个「已完成分析」的思考卡再出正文，
   * 单看某一次的文本可能刚好落在两段之间。所以判据是「文本非空 + 连续稳定 2.6 秒」。
   */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2600 } = {}) {
    const started = Date.now()
    let lastText = ''
    let stableSince = 0
    let sawAnswerCard = false
    while (Date.now() - started < timeoutMs) {
      await sleep(700)
      const { count, text, hasAnswerCard } = await this.readAnswer()
      if (count <= baselineCount || !text) {
        lastText = text
        stableSince = 0
        continue
      }
      // 正文卡要么还没挂上、要么挂上了但是空的（页面上常驻一个空壳）。
      // 此时拿到的是思考过程，它写完就不动，判完成会让调用方收到一段占位话。
      // 所以只认「非空正文卡」，靠它决定能不能收工。
      if (!hasAnswerCard) {
        sawAnswerCard = false
        lastText = text
        stableSince = 0
        continue
      }
      sawAnswerCard = true
      if (text !== lastText) {
        lastText = text
        stableSince = Date.now()
        continue
      }
      if (Date.now() - stableSince >= settleMs) {
        return { text, truncated: false, seconds: (Date.now() - started) / 1000 }
      }
    }
    // 等到超时也没见到正文卡：千问只回了思考过程。这通常意味着它没真正处理
    // 这次请求（文件过大、额度限制、或页面卡住），返回思考文本会误导调用方。
    if (!sawAnswerCard) {
      const waited = Math.round((Date.now() - started) / 1000)
      throw new Error(
        `千问没有给出正文，只返回了思考过程（等了 ${waited}s）。` +
        '\n常见原因：随附文件过大或过多、账号额度受限、或页面卡在思考阶段。' +
        '\n可以试着减少文件、把任务拆小，或降低 timeout_ms 后重试。'
      )
    }
    return { text: lastText, truncated: true, seconds: (Date.now() - started) / 1000 }
  }

  /** 输入框里已挂上的文件数。每个文件是一个 fileBox；fileListRow 只是整行容器。 */
  async countAttachments() {
    return await this.evaluate(`document.querySelectorAll('[class*="fileBox"]').length`).catch(() => 0)
  }

  /** 真实鼠标点击：千问会吞掉 el.click()，必须走 Input.dispatchMouseEvent。 */
  async mouseClick(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.session.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
  }

  /** 菜单里「上传文档」那一项的坐标；菜单没展开时返回 null。 */
  async findUploadItem() {
    return await this.evaluate(`(() => {
      const hits = [...document.querySelectorAll('div, button, li, span, a')].filter((el) => {
        const t = (el.textContent || '').trim()
        const r = el.getBoundingClientRect()
        return t === '上传文档' && r.width > 0 && r.height > 0
      })
      if (!hits.length) return null
      hits.sort((a, b) => a.children.length - b.children.length)
      const el = hits[0]
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
  }

  /** 展开附件菜单：点「添加附件」按钮；已经展开就直接返回。 */
  async openAttachMenu() {
    if (await this.findUploadItem()) return true
    // 刚 newChat 完页面还在重渲染，按钮要等一下才出来
    let btn = null
    for (let i = 0; i < 30 && !btn; i++) {
      btn = await this.evaluate(`(() => {
        const el = document.querySelector('button[aria-label="添加附件"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (!(r.width > 0 && r.height > 0)) return null
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`).catch(() => null)
      if (!btn) await sleep(500)
    }
    if (!btn) return false
    await this.mouseClick(btn.x, btn.y)
    await sleep(900)
    return Boolean(await this.findUploadItem())
  }

  /**
   * 把本地文件挂到输入框，随下一条消息一起发出。
   *
   * 千问没有常驻的 input[type=file]：要先点「添加附件」→ 菜单里点「上传文档」，
   * 才会触发文件选择。所以流程是：开 Page.setInterceptFileChooserDialog、
   * 用真实鼠标事件点两下、拿 fileChooserOpened 的 backendNodeId、再注入文件。
   *
   * @param {string[]} filePaths 本地绝对路径
   * @returns {Promise<number>} 实际挂上的文件数（0 表示失败）
   */
  async attachFiles(filePaths) {
    if (!filePaths?.length) return 0
    for (const p of filePaths) {
      if (!fs.existsSync(p)) throw new Error('文件不存在: ' + p)
    }
    const before = await this.countAttachments()

    await this.session.send('Page.enable').catch(() => {})
    await this.session.send('Page.setInterceptFileChooserDialog', { enabled: true })

    let opened = null
    const off = this.session.on('Page.fileChooserOpened', (params) => { opened = params })
    try {
      if (!(await this.openAttachMenu())) {
        const url = await this.currentUrl().catch(() => '')
        if (/\/chat\/workbench/.test(url)) {
          throw new Error('当前停在「千问Go!」工作台（/chat/workbench），这里没有「添加附件」按钮。\n'
            + '对话界面是 https://www.qianwen.com/chat ，请把配置里的 homeUrl 改成这个地址。')
        }
        throw new Error(`没找到「添加附件」按钮（当前页面 ${url || '未知'}）。\n`
          + '对话界面是 https://www.qianwen.com/chat ；/chat/workbench 那个工作台不能用。')
      }
      const item = await this.findUploadItem()
      if (!item) throw new Error('附件菜单里没有「上传文档」')
      await this.mouseClick(item.x, item.y)

      for (let i = 0; i < 20 && !opened; i++) await sleep(250)
      if (!opened?.backendNodeId) throw new Error('点了「上传文档」但没有出现文件选择对话框')

      await this.session.send('DOM.setFileInputFiles', { files: filePaths, backendNodeId: opened.backendNodeId })
    } finally {
      off()
      await this.session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
    }

    // 卡片出现还不够：解析期间发送按钮是禁用的。要等「上传中 / 解析中」消失、
    // 卡片显示出文件大小，才算真的可发。
    const want = before + filePaths.length
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      const st = await this.evaluate(`(() => {
        const boxes = [...document.querySelectorAll('[class*="fileBox"]')]
        const text = boxes.map((r) => r.textContent || '').join(' ')
        return { count: boxes.length, pending: /上传中|解析中/.test(text) }
      })()`).catch(() => ({ count: 0, pending: true }))
      if (st.count >= want && !st.pending) break
    }
    return Math.max(0, (await this.countAttachments()) - before)
  }

  /**
   * 提问并等回答。
   * @param {{prompt: string, files?: string[], sessionId?: string, timeoutMs?: number}} opts
   */
  async ask({ prompt, files = [], sessionId, timeoutMs = 180000, model = '', wait = true }) {
    const t0 = Date.now()
    if (sessionId) {
      const ok = await this.openSession(sessionId)
      if (!ok) throw new Error(`打不开会话 ${sessionId}：可能 id 不对，或不在当前账号下`)
    } else {
      const ok = await this.newChat()
      if (!ok) throw new Error('新建会话失败：千问没有回到空白对话')
    }

    // 模型必须在页面就绪之后再切：newChat 会重载页面，重载会把选择重置回默认，
    // 提前切等于没切。
    if (model) await this.setModel(String(model))

    const before = await this.readAnswer()
    if (await this.captchaVisible()) {
      throw new Error(
        '千问弹出了滑块验证，自动化被风控拦住。\n' +
        '请在千问窗口里手动拖动滑块完成验证，然后重新调用。\n' +
        '（插件无法代拖，也不应绕过验证。）'
      )
    }
    // 附件必须先挂进输入框，发送时才会一起提交
    let attached = 0
    if (Array.isArray(files) && files.length) {
      attached = await this.attachFiles(files)
      if (!attached) {
        throw new Error(`文件没能挂到输入框：${files.join(', ')}\n` +
          '可能格式不被支持，或上传超时。千问接受 PDF/Word/Excel/PPT/MD/TXT/图片等。')
      }
    }
    // 「思考研究」的开关是持久化的：上次谁点开过，新建对话也会带着。
    // 所以不能只在要开的时候点——关的时候也要点，否则默认关的配置形同虚设。
    const thinkingModel = await this.currentModel().catch(() => '')
    if (this.autoThinking && FAST_MODEL_RE.test(thinkingModel)) {
      await this.setThinking(true).catch(() => {})
    } else {
      await this.setThinking(false).catch(() => {})
    }
    await this.send(prompt)
    let sid = null
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      sid = await this.currentSessionId()
      if (sid) break
    }

    // 不等回答：把 sessionId 交回去，调用方稍后用 readSessionAnswer 取结果。
    // 长任务（读大文件、深度思考）常常超过调用方能接受的一轮时长，先放手更实用。
    if (!wait) {
      return { answer: '', pending: true, sessionId: sid, attached, seconds: (Date.now() - t0) / 1000 }
    }

    const waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs })

    // 额度到顶时千问照常渲染一段「回复」，内容是限流通知而不是答案。
    // 不识别的话，调用方会把它当成回答了问题。
    if (/累计用量已达到|积分使用上限/.test(waited.text)) {
      const m = waited.text.match(/将在\s*([0-9]{1,2}月[0-9]{1,2}日\s*[0-9]{1,2}:[0-9]{2})\s*为你恢复/)
      throw new Error(
        '千问账号的用量到了上限，这次没有真正回答。' +
        (m ? '\n它说将在 ' + m[1] + ' 恢复。' : '') +
        '\n可以先获取积分，再发一条「继续」立即恢复。' +
        '\n原文：' + waited.text.replace(/\s+/g, ' ').slice(0, 160)
      )
    }
    return {
      answer: waited.text,
      truncated: waited.truncated,
      sessionId: sid,
      attached,
      seconds: (Date.now() - t0) / 1000,
    }
  }

  /**
   * 打开指定会话，读出它最后一条回答。
   *
   * 配合 ask 的 wait: false 使用：先放手发出消息，过一会儿用会话 id 回来取。
   * 打开会话时回答可能还在生成，所以轮询到拿到正文为止，而不是读一次就返回。
   * @param {string} sessionId 会话 id
   * @param {{timeoutMs?: number}} [opts] 最多等多久
   */
  async readSessionAnswer(sessionId, { timeoutMs = 120000 } = {}) {
    if (!sessionId) throw new Error('读回答需要会话 id（上一次调用的 session_id）')
    const ok = await this.openSession(sessionId)
    if (!ok) throw new Error(`打不开会话 ${sessionId}：可能 id 不对，或不在当前账号下`)
    const deadline = Date.now() + timeoutMs
    let last = { count: 0, text: '' }
    let stable = 0
    let prev = ''
    while (Date.now() < deadline) {
      last = await this.readAnswer()
      const text = String(last.text || '')
      if (text) {
        // 连续两次读到同样的内容才认为生成结束，否则会把半截答案当成完整答案
        if (text === prev) {
          stable += 1
          if (stable >= 2) break
        } else {
          stable = 0
          prev = text
        }
      }
      await sleep(1200)
    }
    return { answer: last.text || '', sessionId, pending: !last.text }
  }

  /** 侧边栏里当前渲染出来的会话。 */
  async sessions() {
    const raw = await this.evaluate(`(() => {
      // data-session-switch-target 是会话项独有的标记：内层容器只有 data-session-id，
      // 消息区里也带 data-session-id，只用那个会出重复项和整段正文。
      const out = [...document.querySelectorAll('[data-session-switch-target]')].map((el) => {
        const t = el.querySelector('.text-ellipsis')
        return {
          id: el.getAttribute('data-session-id') || '',
          title: ((t ? t.textContent : el.innerText) || '').trim().replace(/\\s+/g, ' ').slice(0, 100),
          active: el.getAttribute('data-session-active') === 'true',
        }
      }).filter((s) => s.id && s.title)
      const seen = new Set()
      return JSON.stringify(out.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true))))
    })()`)
    return JSON.parse(raw)
  }

  /**
   * 页面上是否弹出了风控滑块验证。
   *
   * 触发验证后，界面还能点、输入框还能拿焦点，但请求不会真的发出去，
   * 表现是「一直停在思考阶段」。这种验证必须人工拖动，插件只能识别并报告。
   */
  async captchaVisible() {
    return await this.evaluate(`(() => {
      const t = document.body ? (document.body.innerText || '') : ''
      return /请拖动下方滑块完成验证|通过验证以确保正常访问/.test(t)
    })()`).catch(() => false)
  }

  /**
   * 「思考研究」当前是否点亮。页面上没有这个按钮时返回 null。
   */
  async thinkingOn() {
    return await this.evaluate(`(() => {
      const b = document.querySelector('${THINKING_SEL}')
      return b ? b.getAttribute('aria-pressed') === 'true' : null
    })()`).catch(() => null)
  }

  /**
   * 点亮 / 关掉「思考研究」。
   *
   * 快速模型下这个开关是关着的，回答只走浅层推理，质量明显低于点亮后。
   * 已经是目标状态就不点，避免每次提问都碰一下界面。
   * @returns {'clicked'|'already'|'no-button'}
   */
  async setThinking(on) {
    const want = on ? 'true' : 'false'
    return await this.evaluate(`(() => {
      const b = document.querySelector('${THINKING_SEL}')
      if (!b) return 'no-button'
      if (b.getAttribute('aria-pressed') === '${want}') return 'already'
      b.click()
      return 'clicked'
    })()`)
  }

  /** 顶栏当前模型名。 */
  async currentModel() {
    return await this.evaluate(`(() => {
      const el = ${MODEL_TRIGGER_EXPR}
      return el ? (el.innerText || '').trim() : ''
    })()`).catch(() => '')
  }

  /** 切换模型。 */
  async setModel(name) {
    const opened = await this.evaluate(OPEN_MODEL_MENU)
    if (opened !== 'opened') throw new Error('打不开模型菜单（顶栏按钮的选择器可能失效了）')
    await sleep(700)
    const clicked = await this.evaluate(`(() => {
      const d = document.querySelector('[role="dialog"]') || document.body
      const target = [...d.querySelectorAll('*')].find((e) => e.children.length === 0 && (e.textContent || '').trim() === ${JSON.stringify(name)})
      if (!target) return 'no-option'
      const item = target.closest('[class*="cursor-pointer"]') || target.parentElement || target
      item.click()
      return 'clicked'
    })()`)
    if (clicked !== 'clicked') {
      // 菜单开着，先关掉再报错
      await this.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') || '') === '关闭'); if (b) b.click(); return 'ok' })()`).catch(() => {})
      throw new Error(`模型菜单里没有「${name}」这一项`)
    }
    await sleep(600)
    const model = await this.currentModel()
    // 切模型会连带重置「思考研究」；按配置摆回目标状态，
    // 免得切一次模型就把默认关的配置打开。
    if (this.autoThinking && FAST_MODEL_RE.test(model)) {
      await this.setThinking(true).catch(() => {})
    } else {
      await this.setThinking(false).catch(() => {})
    }
    return model
  }

  /** 状态快照，供 qwen_status 用。 */
  async status() {
    const alive = await isCdpAlive(this.port)
    if (!alive) {
      return { cdpAlive: false, port: this.port, chromeExe: this.chromeExe, chromeExeExists: Boolean(this.chromeExe && fs.existsSync(this.chromeExe)), profileDirExists: Boolean(this.profileDir && fs.existsSync(this.profileDir)) }
    }
    const targets = await listTargets(this.port)
    const page = QwenBridge.pickTarget(targets)
    if (!page) return { cdpAlive: true, port: this.port, pageFound: false }
    this.session = new CdpSession(await openWebSocket(page.webSocketDebuggerUrl), page)
    try {
      await this.session.send('Runtime.enable').catch(() => {})
      return {
        cdpAlive: true,
        port: this.port,
        pageFound: true,
        url: await this.currentUrl(),
        loggedIn: await this.isLoggedIn(),
        model: await this.currentModel(),
        sessionId: await this.currentSessionId(),
      }
    } finally {
      this.close()
    }
  }
}
