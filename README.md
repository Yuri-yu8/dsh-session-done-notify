# dsh-session-done-notify

任务完成通知 —— 会话跑完一轮就弹一条带声音的系统通知，正文是这一轮的文字回复。工具等你批准、助手向你提问时也会弹。点通知把 DeepSeek Harness 切到前台，并跳到那一轮。

Post a clickable macOS banner when a DSH session finishes a turn, waits for approval, or asks a question. The body is the reply text; clicking the banner brings DeepSeek Harness forward and scrolls to that turn.

## Install

```sh
dsh plugin --profile desktop add github:yuzhongyu/dsh-session-done-notify
```

Restart DSH once after installing — the plugin is linked into the profile and the host half only loads at startup.

**macOS only.** The banner comes from a small Swift helper app, which is compiled on your machine the first time a banner is needed (~2–4 s), so Xcode Command Line Tools are required (`xcode-select --install`). Nothing else is installed system-wide; the helper is ad-hoc signed locally.

Settings live in **Plugins → Installed → 任务完成通知**: five switches (master switch, approvals, questions, reply text in the body, sound) plus a test button.

## 通知长什么样

- **标题**：会话名 · 已完成（或「出错停止」）。会话还没生成标题时写「未命名会话」。
- **正文**：这一轮的回复文字。先去 markdown 记号（代码块、行内代码、链接、标题井号、项目符号、强调符号），再压成一行；超过 180 字在词边界截断加省略号。这一轮没有文字回复时写「（没有文字回复）」。
- **图标**：DeepSeek Harness 的 app 图标。`helper/assets/AppIcon.png` 是它的副本，`build.sh` 用 `sips` + `iconutil` 生成本地 `AppIcon.icns`，再由 Info.plist 的 `CFBundleIconFile` 指向它。用副本而不是直接引用 `/Applications/DeepSeek Harness.app`，是因为 DSH 升级时整个 app 会被替换，引用会随之中断，横幅就退回成通用图标。

## 什么时候弹

| 情况 | 是否弹 |
| --- | --- |
| 任何一轮跑完 | 弹 |
| 窗口在前台 | 也弹 |
| 窗口在后台、最小化 | 弹 |
| 窗口关着，之后从手机或其他设备发起并跑完 | 弹 |
| 工具在等你批准 | 弹，标题写「等你批准」，比「跑完了」更急 |
| 助手向你提问 | 弹，标题写「等你回答」，正文是问题原文 |
| 你在会话里手动中断这一轮 | 不弹 |
| 子 agent（subagent）跑完 | 不弹，只报主会话 |

进度条事件（`seq` 小于会话的 `firstLiveSeq`）是重组历史，不是新的一轮，一律不弹；同一个 `seq` 只弹一次。同时在飞的横幅最多 8 条，超出的丢弃并写一条警告——迟到的横幅比没有更糟。

## 点通知之后

1. DSH 切到前台（由 helper 的 `didActivate` 完成）。
2. 打开产生这条通知的会话。
3. 滚到那一轮的助手回复（`[data-chat-turn="N"][data-chat-flow-kind="assistant"]`，`block: 'center'`）。

第 2、3 步靠一次交接。helper 是独立 app，够不到页面，所以点击时把 `{ sessionId, turn }` 写进 `~/Library/Caches/dsh-notify/click.json`（先写 `.tmp-<pid>` 再 move，路径写死在两端，不靠启动参数——`open -a` 对已在运行的实例会丢弃 `--args`）。页面每 400 毫秒用**同源 `fetch`** POST 一次 `/session-done-notify/click`，Host 读到文件就返回并删掉，页面据此 `uiWorkspace.openSession(sessionId)` 再滚动。

这里不用 `ctx.get('connection').rpc.call(...)`：Connection 服务在插件的页面模块里取不到，而 `?.` 链会把失败变成「每 400 毫秒静默的没有点击」，从外部看不出来。同源 `fetch` 不需要那个服务、也不需要 cookie。

页面打开一个此前没渲染过的会话时，回复行要等一会儿才出现，所以滚动的重试窗口是 2.4 秒、每 150 毫秒一次。找不到就安静放弃——通知本身已经给了正文。

## 怎么做的

插件分两半。

- **Host 半段**（`index.cjs`）监听会话日志的 `session/event`：`user/message` 记下这一轮开始并清空回复缓存，`assistant/message` 缓存最新回复，`turn/start`/`step/start`/`step/end` 记录轮次号，`turn/end` 时发通知。日志永远存在，所以手机端发起的回合、窗口关掉之后才跑完的回合都能收到。它还挂在两个 waterfall 事件上：`approval/request` 和 `user-questions/request`，先弹通知，再**原样 `return next()`**——不交给下一个处理者就等于吞掉这次批准或提问。
- **Client 半段**（`client.js`）负责点击后的跳转和设置面板，不参与「要不要弹」的判断。

## 设置

插件详情页（插件 → 已安装 → 任务完成通知）里有一张卡片，五项开关：

| 开关 | 作用 |
| --- | --- |
| 显示通知 | 总开关，关掉之后什么都不弹 |
| 工具等你批准时提醒 | 单独关掉审批横幅 |
| 助手提问时提醒 | 单独关掉提问横幅 |
| 通知里带回复正文 | 关掉后正文只写「已完成」，不带回复文字 |
| 带提示音 | 关掉后静默 |

改完立即生效，不用重启。卡片底部有一个「发一条测试通知」按钮，用来确认系统没把它拦掉。

实现上，Host 半段把开关存在自己的内存里，页面通过 `/session-done-notify/settings` 读写，发横幅时才读一次。没有走 DSH 的 `Config` schema，因为 schemastery 是 ES module，而 `index.cjs` 是 CommonJS，`require` 不进来。

## helper 第一次使用时才编译

**包里不装二进制。** `files` 只带 `helper/main.swift`、`helper/post.swift`、`helper/build.sh` 和一张图标 `helper/assets/AppIcon.png`。第一次要弹通知时，Host 发现 `helper/DSH Notify.app` 不存在，就跑一次 `build.sh`：交叉编译 arm64 + x86_64 再 `lipo`，写 Info.plist，ad-hoc 签名。本机实测约 2～4 秒。

这么做是因为签过名的二进制放进 zip、再到另一台机器，签名会坏、还会被加上隔离标记，macOS 直接拒绝启动；而修签名要用 ad-hoc 重签，**重签会让系统已经给过的通知授权失效**。签名必须在本机生成，所以就在本机编。

代价：需要 Xcode Command Line Tools（`xcode-select --install`）。没有的话，第一次要弹通知时会弹一条「通知组件编译失败」的横幅，日志里写 `swiftc not found`，装好之后重启 DSH 即可。

`ensureHelper` 做了并发保护：几条横幅同时到，只会编译一次。

## 通知为什么从另一个 app 出来

macOS 只会把横幅的点击交回「发起通知的进程」。`osascript` 不是 app，点它的横幅会打开脚本编辑器。DSH 窗口本身是 `dsh-app://app` 里的页面，`Notification.permission` 永久 denied，网页通知这条路走不通。

所以通知由 `helper/DSH Notify.app` 发出。它是很小的 Swift 程序，不显示在 Dock；收到一条请求就投递一条横幅，点横幅时按 bundle id `com.deepseek.dsh` 激活 DSH，并把点击写进交接文件。

没有 `osascript` 兜底：点 `osascript` 的横幅只会打开脚本编辑器，那种横幅看起来能点、却永远到不了 DSH，比没有通知更糟。

## 通知会留在通知中心

横幅滑走之后仍然留在通知中心，回到电脑前能补看这一轮跑完了什么。

**helper 启动时不清空通知中心。** 早先的实现每次启动都调 `removeAllDeliveredNotifications()`，而 helper 经常在发通知前被重新拉起，于是通知中心里攒下的记录会被下一次启动抹掉——表现就是「有时留存、有时不留」。现在只追加、不清空。

## 已知限制

- **只有 macOS。** 其他平台返回「只实现 macOS 横幅」，不出通知。Windows / Linux 上装上去不报错，但永远不会弹。
- 首次使用要在本机编译 helper，需要 Xcode Command Line Tools。
- 设置存在内存里，DSH 重启后回到默认（全开）。
- 声音和是否显示横幅由系统「通知」设置决定；专注模式会静音。
- 跳转依赖 DSH 前端的 DOM 标记 `data-chat-turn` / `data-chat-flow-kind`。DSH 若改掉这些属性，跳转会静默失效，通知本身不受影响。
- 跳转时控制台可能出现 `Session reference "..." is released`（DSH 侧边栏在 `replaceMain` 释放旧引用后仍去访问它）。跳转结果不受影响。
- 点开一个横幅后，通知中心里那条会被系统标记为已读；其余未读横幅不受影响。
- 签名是 ad-hoc。系统设置里改这个 app 的通知权限后，可能需要再点一次横幅让它重新登记。
- 拷到另一台机器上时，bundle 的签名会失效、并被打上隔离标记，macOS 会拒绝启动它。所以 `helper/build.sh` 在 bundle 上留了一个 `local.dsh.notify.needs-resign` 标记，Host 半段第一次用到 helper 时会自动重签一次并清掉隔离标记。这一步在每台机器上只做一次。

## 安装

```
插件 → 添加插件 → 粘贴这个目录的绝对路径
```

安装后**重启一次 DSH**：插件在 profile 里是软链接，Host 半段只在启动时加载。

重建 helper（改了 `main.swift` 之后）：

```sh
cd helper && bash build.sh
```

需要 `swiftc`（Xcode Command Line Tools 自带）；签名用 ad-hoc，`build.sh` 里已包含。

## 手动测试

```sh
curl -s -X POST http://127.0.0.1:<端口>/session-done-notify/notify \
  -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"1","method":"notify","payload":{"title":"测试","subtitle":"已完成","body":"手动触发","sound":true}}'
```

端口在 DSH 起服务的日志里。
