# dsh-qwen-chat

把千问网页版（`www.qianwen.com`）接进 DeepSeek Harness。模型可以用 `qwen_chat` 在千问里提问、拿回回答，支持新开会话、在指定会话里续聊、切换 `Qwen-快速` / `Qwen3.7-Max` 两个模型。

不需要 API Key，不需要逆向接口：插件驱动一个**专用的 Chrome 配置目录**，千问的登录态就存在那里，和日常浏览完全隔离。

## 工具

| 工具 | 作用 |
|---|---|
| `qwen_chat` | 发一个问题并等回答。不给 `session` 就新开干净会话；给 id 或标题就在那个会话里续聊 |
| `qwen_history` | 读出一个会话里已经发生过的问答，按轮返回 `question` + `answer` |
| `qwen_sessions` | 列出千问侧边栏里的会话（id、标题、是否当前会话） |
| `qwen_status` | 检查调试端口、千问页面、登录态、当前模型与会话 |
| `qwen_model` | 切换模型：`Qwen-快速` / `Qwen3.7-Max` |

## 安装

```bash
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-qwen-chat"
```

然后把 `dsh-qwen-chat` 加进 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 数组，重启 DSH。

## 配置

`cordis.patch.yml` 里有全部默认值，常用几项：

| 字段 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9333` | 专用 Chrome 的调试端口 |
| `chromeExe` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | Chrome 主程序 |
| `profileDir` | `C:\Users\Administrator\AppData\Local\dsh\chrome-profile` | 专用配置目录（登录态存这里） |
| `homeUrl` | `https://www.qianwen.com/` | 新会话就是打开它 |
| `timeoutMs` | `180000` | 单次提问等待上限 |
| `autoLaunch` | `true` | 调试端口不通时自动拉起专用 Chrome |
| `appMode` | `true` | 用 `--app=<homeUrl>` 起成独立应用窗口（无地址栏/标签页），和桌面快捷方式同一套参数；设 `false` 则是普通浏览器窗口 |
| `autoThinking` | `false` | 快速模型下是否点亮输入框下方的「思考研究」。默认关——开着会先绕一大圈思考再答，简单问答要慢好几倍。这个开关是持久化的，所以每次发送前都会按配置摆回目标状态（关的时候也会主动关掉界面上的残留开启） |
| `formatHint` | `''` | 附加在 prompt 前的格式约定；留空则不附加 |

## 第一次使用

1. 调一次 `qwen_chat`（或任何工具），插件会自动用专用配置目录拉起 Chrome——用 `--app` 起，出来就是一个没有地址栏和标签页的千问窗口，和桌面快捷方式是同一个实例。
2. 如果 `qwen_status` 返回 `loggedIn: false`，在那个窗口里扫码登录一次——登录态会留在 `profileDir` 里，之后一直有效。
3. 桌面快捷方式就是同一套参数：`chrome.exe --app=https://www.qianwen.com/ --user-data-dir=<profileDir>`。两者打开的是同一个配置目录，登录态共享。

## 为什么是 CDP 而不是接口

千问的会话接口要带 `ut` 和签名参数，抓现行请求换台机器就失效；DOM 这一层则是用户看到的那一层，改版时跟着调就行。

## 几个必须知道的实现细节

- **输入必须走真实鼠标点击 + `Input.insertText`**。千问的输入框是 Slate 富文本：JS `focus()` 之后 `activeElement` 会落到外层容器，`Input.insertText` 被静默丢弃；直接改 `innerHTML` 或 `execCommand` 只动 DOM，React 状态不变，发送按钮仍然禁用。
- **页面导航后要重新声明焦点**。`Page.bringToFront` + `Emulation.setFocusEmulationEnabled` 在导航后会丢，不重新声明的话新会话里第一次发送一定失败。
- **浏览器窗口最小化时输入会被静默丢弃**。发送前用 `Browser.getWindowBounds` 检查，最小化/全屏就还原成 normal 再点。
- **首页的「新对话」地址是 `/chat/workbench`，不是会话**。会话 id 只认十六进制串，否则 workbench 会被当成一个会话 id，`newChat()` 会一直以为没跳走。
- **回答是流式的，按「文本连续稳定 2.6 秒」判完成**。千问会先出一张「已完成分析」的过程卡（联网搜索时还带引用列表），再出正文；只按某一次快照取文本会取到半截。
- **过程卡和「推荐追问」按钮要剔除**。`innerText` 会把按钮文字一起带出来，读回答时按「以`已完成分析`开头」滤掉过程卡，再把卡片里长度 ≥ 4 的按钮文字从正文里摘掉。

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `cdpAlive: false` | 专用 Chrome 没在跑 | 调 `qwen_chat` 会自动拉起；起不来就检查 `chromeExe` |
| `pageFound: false` | 浏览器在，但没开千问 | 在那个窗口打开 `https://www.qianwen.com/` |
| `loggedIn: false` | 没登录 | 在那个窗口登录一次 |
| 「发送按钮不可用」 | 页面改版，选择器失效 | 检查 `div[contenteditable="true"]` 和 `button[aria-label="发送消息"]` |
| 「模型菜单里没有 X」 | 账号没这个模型，或菜单改了 | 用 `qwen_status` 看当前模型，或手动确认菜单项文字 |

## 安全边界

`--remote-debugging-port` 只监听 `127.0.0.1`，但本机任何程序连上它都能控制这个窗口。这个专用配置目录里存着千问的登录态，不要复制到别的机器。
