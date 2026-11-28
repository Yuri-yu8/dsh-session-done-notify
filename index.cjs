/**
 * Host half of the session-done-notify bundle.
 *
 * DSH's desktop shell serves the window from the `dsh-app://app` origin and
 * lifts its permission handlers only for `media`, so the renderer's
 * `Notification.permission` is permanently `denied`: no Client module can
 * raise a Web Notification. So the Host raises the banner, and it watches the
 * Session log to know when to: the page sees only the Sessions it has open,
 * while the log sees every turn — one started from the phone, one that ends
 * after the window was closed.
 *
 * Three things announce themselves:
 *
 * - a turn ended (`turn/end`), carrying the turn's own reply text;
 * - a tool is waiting for approval (`approval/request`);
 * - the agent asked the user something (`user-questions/request`).
 *
 * The banner carries the turn's own reply: the Host keeps the latest
 * `assistant/message` text per Session, strips its markdown, and cuts it to a
 * few lines. A banner is a summary, not the answer.
 *
 * Why a helper app. A banner is clickable only when macOS can bring its sender
 * forward. A banner `osascript` posts opens Script Editor instead, because
 * `osascript` is the process macOS believes asked. So the banner comes from
 * `DSH Notify.app`, a small Swift app this bundle builds on first use. A click
 * on it activates DeepSeek Harness and leaves the Session and turn it
 * announced in `CLICK_FILE`, which the Client half claims through the `click`
 * endpoint and turns into "open that Session, scroll to that turn". There is no
 * `osascript` fallback: macOS hands a click on an `osascript` banner to Script
 * Editor, so such a banner looks actionable and opens the wrong app.
 *
 * The file is CommonJS on purpose, which is why it is named `index.cjs`: DSH
 * evaluates a Host entry inside a `"type": "module"` package as an ES module,
 * so an `export` in `index.js` fails with
 * `SyntaxError: Unexpected token 'export'`. A `.cjs` extension is the one form
 * that parses as CommonJS.
 *
 * @module dsh-session-done-notify
 */

const { execFileSync } = require('node:child_process')
const { existsSync, readFileSync, unlinkSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { homedir } = require('node:os')

/** macOS keeps the built-in alert sounds here on every release since 10.5. */
const SYSTEM_SOUNDS = '/System/Library/Sounds'

/** Route prefix this plugin owns. */
const CHANNEL = '/session-done-notify'

/** Endpoint that raises one banner on demand, from the settings form's test button. */
const NOTIFY_ENDPOINT = 'notify'

/**
 * Where the built helper lands. Not shipped: `helper/build.sh` produces it on
 * this machine the first time it is needed, because a signed binary inside a
 * zip arrives with a broken signature and a quarantine flag, so its signature
 * has to be local anyway.
 */
const HELPER_APP = join(__dirname, 'helper', 'DSH Notify.app')

/** The resident helper: owns every banner it posts, so every click reaches it. */
const HELPER_EXECUTABLE = join(HELPER_APP, 'Contents', 'MacOS', 'dsh-notify-helper')

/**
 * Small binary that posts to the helper's distributed-notification channel.
 *
 * The Host is Node, which has no binding for `NSDistributedNotificationCenter`;
 * shelling out to a helper-built binary is the one way to reach it. Kept apart
 * from the helper itself so posting a banner never has to launch the app.
 */
const POSTER_EXECUTABLE = join(HELPER_APP, 'Contents', 'MacOS', 'dsh-notify-post')

/** The build script that produces the app; shipped as source. */
const BUILD_SCRIPT = join(__dirname, 'helper', 'build.sh')

/**
 * Where a helper click is left for the page to pick up.
 *
 * Must match `clickPath` in `helper/main.swift`. A fixed location rather than a
 * launch argument, since `open -a` drops arguments when the helper is already
 * running. A file that is read once then removed needs no cleanup policy.
 */
const CLICK_FILE = join(homedir(), 'Library', 'Caches', 'dsh-notify', 'click.json')

/** Route endpoint the page calls to claim a click and learn where to jump. */
const CLICK_ENDPOINT = 'click'

/** Route endpoint the settings form reads and writes the switches through. */
const SETTINGS_ENDPOINT = 'settings'

/** A banner title longer than this is cut, so the notice stays one line. */
const MAX_TITLE_CHARS = 60

/** A banner body longer than this is cut, so the notice stays a few lines. */
const MAX_BODY_CHARS = 180

/** Cap on how much of a request body is buffered before it is rejected. */
const MAX_BODY_BYTES = 64 * 1024

/** Endpoint segments Connection allows; kept identical so `rpc.call` accepts ours. */
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

/**
 * How many banners may be in flight at once. Each is two short-lived processes
 * (launch the helper, post the notice), so a burst — several subagents
 * finishing together, a tool gate and a turn end in the same second — is
 * dropped rather than queued: a banner that arrives a minute late is worse
 * than one that never comes.
 */
const MAX_PENDING = 8

/** XATTR the build script leaves on the bundle so one machine can adopt it. */
const RESIGN_MARKER = 'local.dsh.notify.needs-resign'

// ---- settings ----

/**
 * Defaults for every switch. The schema below documents them to the settings
 * form; this object is what a listener reads when the form was never opened.
 */
const SETTINGS_DEFAULTS = {
  enabled: true,
  approval: true,
  question: true,
  summary: true,
  sound: true,
}

/**
 * Read one switch, tolerating both shapes DSH hands a Host plugin.
 *
 * A `volatile()` field arrives as a reference with `get()`, a plain object
 * arrives when the schema did not mark it volatile; both are live, so a switch
 * flipped in the settings form takes effect without restarting.
 * @param {any} config - the Host config.
 * @param {keyof typeof SETTINGS_DEFAULTS} name - the switch.
 * @returns {boolean} its current value.
 */
function readSetting(config, name) {
  try {
    if (config === undefined || config === null) return SETTINGS_DEFAULTS[name]
    const raw = typeof config?.[name]?.get === 'function' ? config[name].get() : config[name]
    return typeof raw === 'boolean' ? raw : SETTINGS_DEFAULTS[name]
  } catch {
    return SETTINGS_DEFAULTS[name]
  }
}

// ---- the built helper ----

/** One build per Host, however many banners race for it. */
let building

/**
 * Whether this machine has a Swift compiler at all.
 * @returns {boolean} true when `swiftc` can be found.
 */
function hasSwiftToolchain() {
  for (const candidate of ['/usr/bin/swiftc', '/usr/local/bin/swiftc', '/opt/homebrew/bin/swiftc']) {
    if (existsSync(candidate)) return true
  }
  try {
    execFileSync('/usr/bin/xcrun', ['--find', 'swiftc'], { timeout: 5_000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Make sure the helper exists, building it once if this machine has no copy.
 *
 * Building here rather than shipping the app keeps the package to text: the
 * binary is architecture- and signature-specific to the machine that made it,
 * and a re-signed copy loses any notification permission the system granted.
 * @param {any} shell - `ctx.shell`.
 * @param {(message: string) => void} warn - the Host logger.
 * @returns {Promise<boolean>} whether the helper is ready to launch.
 */
async function ensureHelper(shell, warn) {
  if (existsSync(HELPER_EXECUTABLE) && existsSync(POSTER_EXECUTABLE)) {
    await reSignHelper(shell)
    return true
  }
  if (building !== undefined) return await building
  if (!existsSync(BUILD_SCRIPT)) {
    warn(`helper source missing: ${BUILD_SCRIPT}`)
    return false
  }
  if (!hasSwiftToolchain()) {
    warn('swiftc not found; run xcode-select --install, then restart DSH')
    return false
  }
  building = (async () => {
    warn('building the notification helper for this machine (first use only)')
    try {
      mkdirSync(join(__dirname, 'helper'), { recursive: true })
      const outcome = await runThroughShell(shell, `bash ${shellWord(BUILD_SCRIPT)}`, 300_000)
      if (!outcome.ok) {
        warn(`helper build failed: ${String(outcome.stderr ?? '').trim().slice(-500) || 'no output'}`)
        return false
      }
      return existsSync(HELPER_EXECUTABLE) && existsSync(POSTER_EXECUTABLE)
    } catch (error) {
      warn(`helper build threw: ${String(error)}`)
      return false
    }
  })()
  try {
    return await building
  } finally {
    building = undefined
  }
}

/**
 * Whether a bundle still carries the "adopt me on this machine" marker.
 * @param {string} path - the app bundle.
 * @returns {boolean} true when the marker is present.
 */
function needsResign(path) {
  try {
    execFileSync('/usr/bin/xattr', ['-p', RESIGN_MARKER, path], { timeout: 5_000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Shell services that already adopted the bundle on this machine. */
const resigning = new WeakSet()

/**
 * Re-sign the helper once per machine, before its first use.
 *
 * A copied bundle reaches a new machine with its ad-hoc signature broken and a
 * quarantine flag attached; macOS then refuses to launch it and every banner
 * silently fails. `helper/build.sh` parks a marker XATTR on the bundle, so the
 * Host can tell "never adopted here" from "already adopted" — a re-sign
 * invalidates whatever notification permission the system had granted, so it
 * must happen exactly once and never on every start.
 * @param {any} shell - `ctx.shell` for the current call.
 * @returns {Promise<boolean>} true when the bundle is ready to launch.
 */
async function reSignHelper(shell) {
  if (shell === undefined || resigning.has(shell)) return true
  if (!needsResign(HELPER_APP)) {
    resigning.add(shell)
    return true
  }
  const command = `xattr -p ${RESIGN_MARKER} "${HELPER_APP}" >/dev/null 2>&1 || exit 0
xattr -dr com.apple.quarantine "${HELPER_APP}" 2>/dev/null || true
codesign --force --deep --sign - "${HELPER_APP}" >/dev/null 2>&1 || exit 1
xattr -d ${RESIGN_MARKER} "${HELPER_APP}" 2>/dev/null || true`
  try {
    const outcome = await runThroughShell(shell, command, 60_000)
    resigning.add(shell)
    return outcome.ok
  } catch {
    resigning.add(shell)
    return false
  }
}

// ---- text, in the language the session last spoke ----

/** Banner text. */
const TEXT = {
  zh: {
    done: '已完成',
    failed: '出错停止',
    unnamed: '未命名会话',
    empty: '（没有文字回复）',
    approval: '等你批准',
    approvalBody: '有个工具要你点头才能继续。',
    question: '等你回答',
    questionBody: '助手有问题要问你。',
    test: '测试通知',
    testBody: '看到这条说明通知能弹出来。',
    buildFailed: '通知组件编译失败',
    buildFailedBody: '需要 Xcode Command Line Tools，装好后重启 DSH。',
  },
  en: {
    done: 'Finished',
    failed: 'Stopped on an error',
    unnamed: 'Untitled session',
    empty: '(no text reply)',
    approval: 'Waiting for approval',
    approvalBody: 'A tool needs your go-ahead before it continues.',
    question: 'Waiting for your answer',
    questionBody: 'The agent asked you something.',
    test: 'Test notification',
    testBody: 'If you can read this, banners work.',
    buildFailed: 'Could not build the notifier',
    buildFailedBody: 'Xcode Command Line Tools are required. Install them, then restart DSH.',
  },
}

/**
 * Pick the banner language from text the session wrote.
 *
 * Chinese unless the text is recognisably English. The samples are a prompt and
 * a title, and either can be a pasted path, a command or a bare URL — text with
 * no script at all. Asking "is there Han script" turns those into English
 * banners in an otherwise Chinese interface, so the question is inverted: only
 * Latin letters with no Han script anywhere mean English.
 * @param {string | undefined} sample - the Session's own text, when there is some.
 * @returns {typeof TEXT.zh} the wording to use.
 */
function languageOf(sample) {
  const text = typeof sample === 'string' ? sample : ''
  if (/[\u3400-\u9fff]/.test(text)) return TEXT.zh
  if (/[A-Za-z]/.test(text) && !/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) return TEXT.en
  return TEXT.zh
}

/**
 * @returns {string | undefined} the first system alert sound that exists.
 */
function alertSound() {
  for (const name of ['Glass', 'Ping', 'Tink']) {
    const path = join(SYSTEM_SOUNDS, `${name}.aiff`)
    if (existsSync(path)) return path
  }
  return undefined
}

/**
 * Quote one word for a POSIX shell command line.
 * @param {string} value - a path or argument.
 * @returns {string} the word, single-quoted.
 */
function shellWord(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * Build the command line that shows one notice.
 *
 * The request travels as an argument rather than a file: the shell this runs
 * through may confine writes, and a notice must never depend on that. The
 * helper is opened by path with `-g`, so it never steals focus.
 * @param {{ sessionId?: string, turn?: number, title: string, body: string, sound?: boolean }} notice - the banner.
 * @param {string | undefined} sound - absolute sound path, or undefined to stay silent.
 * @returns {string} one quoted shell command.
 */
function helperCommand(notice, sound) {
  const request = JSON.stringify({
    sessionId: notice.sessionId ?? '',
    turn: typeof notice.turn === 'number' ? notice.turn : 0,
    // The caller composes the full title (`name · 副标题`); joining a subtitle
    // here too would print it twice.
    title: notice.title,
    body: notice.body,
    sound: notice.sound === true && sound !== undefined,
  })
  // The helper stays resident so a click on any banner still reaches it, which
  // means `open -a` would hand a new launch to the live instance and drop the
  // `--request`. So the launch only guarantees an instance exists — `open` on a
  // running app is a no-op, and a start with no request posts nothing — and the
  // banner itself arrives on the helper's channel.
  return [
    '/usr/bin/open', '-g', '-a', shellWord(HELPER_APP),
    ';',
    shellWord(POSTER_EXECUTABLE), 'post', shellWord(request),
  ].join(' ')
}

/**
 * Run one command through the Shell service. The Host reaches it without a
 * Session, so it runs under the deployment policy.
 * @param {any} shell - `ctx.shell`.
 * @param {string} command - the shell command line.
 * @param {number} [timeoutMs] - how long the command may run.
 * @returns {Promise<{ ok: boolean, stderr?: string }>} exit status and, on failure, its output.
 */
async function runThroughShell(shell, command, timeoutMs = 20_000) {
  const execution = await shell.execute(shell.resolve({ command, timeoutMs }))
  const result = await execution.result()
  return { ok: result.exitCode === 0, stderr: typeof result.stderr === 'string' ? result.stderr : '' }
}

/**
 * Raise one banner, or report why it did not appear.
 * @param {{ sessionId?: string, turn?: number, title: string, body: string, sound?: boolean }} notice - the banner.
 * @param {string | undefined} sound - absolute sound path, or undefined to stay silent.
 * @param {any} [shell] - `ctx.shell`, when the caller has one.
 * @returns {Promise<{ shown: boolean, via?: string, reason?: string }>} what happened.
 */
async function raiseNotice(notice, sound, shell) {
  if (process.platform !== 'darwin') return { shown: false, reason: 'only macOS banners are implemented' }
  if (shell === undefined) return { shown: false, reason: 'no shell service on this Host' }
  if (!existsSync(POSTER_EXECUTABLE) || !existsSync(HELPER_EXECUTABLE)) {
    return { shown: false, reason: 'helper not built yet' }
  }
  try {
    const outcome = await runThroughShell(shell, helperCommand(notice, sound))
    if (outcome.ok) return { shown: true, via: 'helper' }
    return { shown: false, reason: `helper: ${String(outcome.stderr ?? '').trim().slice(-200) || 'non-zero exit'}` }
  } catch (error) {
    return { shown: false, reason: `helper: ${String(error)}` }
  }
}

/**
 * Claim the click the helper left, if any.
 *
 * The page cannot read this path itself — it is outside the served web root —
 * so the Host reads it and removes it, making each click act once.
 * @returns {{ sessionId: string, turn: number } | null} the click, or null.
 */
function takeClick() {
  let text
  try {
    text = readFileSync(CLICK_FILE, 'utf8')
  } catch {
    return null
  }
  try {
    unlinkSync(CLICK_FILE)
  } catch {
    // Already removed by a racing read; the answer is still the click.
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return null
  }
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
  if (sessionId === '') return null
  const turn = Number.isFinite(payload?.turn) ? Number(payload.turn) : 0
  return { sessionId, turn }
}

// ---- the route ----

/**
 * Build a `server-response` envelope in the shape Connection's client parser accepts.
 * @param {string} rpcId - the request's correlation id, echoed back.
 * @param {{ ok: true, value: unknown } | { ok: false, error: { code: string, message: string, details: object } }} result
 *   the business result.
 * @returns {string} JSON body.
 */
function serverResponse(rpcId, result) {
  return JSON.stringify({ type: 'server-response', rpcId, result })
}

/**
 * Read a request body, refusing anything above the cap.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {Promise<string>} the body text.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', reject)
  })
}

/**
 * Answer one `<CHANNEL>/<endpoint>` request.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {import('node:http').ServerResponse} res - the response.
 * @param {string} endpoint - the path segment after the channel.
 * @param {{ sound: string|undefined, shell: any, notify: Function, settings: object }} deps - what the endpoints need.
 * @returns {Promise<void>} resolves once the response is written.
 */
async function serve(req, res, endpoint, deps) {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end('method not allowed')
    return
  }
  const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'application/json') {
    res.writeHead(415)
    res.end('unsupported media type')
    return
  }
  let message
  try {
    message = JSON.parse(await readBody(req))
  } catch (error) {
    const status = error?.status === 413 ? 413 : 400
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(serverResponse('', {
      ok: false,
      error: { code: 'gateway/bad-request', message: String(error?.message ?? error), details: {} },
    }))
    return
  }
  const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : undefined
  const reply = (status, result) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(serverResponse(rpcId ?? '', result))
  }
  if (rpcId === undefined || message?.type !== 'client-request') {
    reply(400, { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: {} } })
    return
  }
  if (endpoint !== message.method) {
    reply(200, { ok: false, error: { code: 'gateway/not-found', message: `no endpoint ${String(message.method)}`, details: {} } })
    return
  }
  const payload = message.payload ?? {}

  if (endpoint === CLICK_ENDPOINT) {
    reply(200, { ok: true, value: takeClick() })
    return
  }

  // The page owns the settings form, so it both reads and writes them here.
  // Writing merges only known switches, so a malformed body cannot turn one
  // off by accident.
  if (endpoint === SETTINGS_ENDPOINT) {
    if (payload !== null && typeof payload === 'object' && payload.write !== undefined) {
      const write = payload.write
      if (write === null || typeof write !== 'object') {
        reply(200, { ok: false, error: { code: 'settings/bad-request', message: 'write must be an object', details: {} } })
        return
      }
      for (const field of Object.keys(SETTINGS_DEFAULTS)) {
        if (typeof write[field] === 'boolean') deps.settings[field] = write[field]
      }
    }
    reply(200, { ok: true, value: { ...SETTINGS_DEFAULTS, ...deps.settings } })
    return
  }

  if (endpoint !== NOTIFY_ENDPOINT) {
    reply(200, { ok: false, error: { code: 'gateway/not-found', message: `no endpoint ${endpoint}`, details: {} } })
    return
  }
  if (typeof payload.title !== 'string' || payload.title.trim() === '') {
    reply(200, { ok: false, error: { code: 'notify/bad-request', message: 'title is required', details: {} } })
    return
  }
  const result = await deps.notify({
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
    turn: Number.isFinite(payload.turn) ? Number(payload.turn) : undefined,
    title: payload.title,
    body: typeof payload.body === 'string' ? payload.body : '',
  })
  reply(200, { ok: true, value: result })
}

// ---- watching Sessions ----

/**
 * The banner title for one Session: its own name, or a stand-in.
 * @param {string | null | undefined} name - the Session's title, if it has one.
 * @param {typeof TEXT.zh} text - banner text in the chosen language.
 * @returns {string} a one-line title.
 */
function bannerTitle(name, text) {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed === '') return text.unnamed
  return trimmed.length > MAX_TITLE_CHARS ? `${trimmed.slice(0, MAX_TITLE_CHARS - 1)}…` : trimmed
}

/**
 * Collect the text of one message-shaped event.
 * @param {any} data - the event payload.
 * @returns {string} the text, or an empty string.
 */
function promptText(data) {
  const content = data?.message?.content ?? data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

/**
 * Squeeze a reply into one banner body: markdown noise out, whitespace flat,
 * long text cut on a word boundary where there is one.
 * @param {string} text - the assistant's last reply.
 * @param {typeof TEXT.zh} copy - banner text in the chosen language.
 * @returns {string} a short single-paragraph body.
 */
function bannerBody(text, copy) {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat === '') return copy.empty
  if (flat.length <= MAX_BODY_CHARS) return flat
  const cut = flat.slice(0, MAX_BODY_CHARS - 1)
  const boundary = cut.lastIndexOf(' ')
  return `${(boundary > MAX_BODY_CHARS * 0.6 ? cut.slice(0, boundary) : cut).trimEnd()}…`
}

/**
 * Whether one Session is a child the user did not start.
 *
 * `delegationDepth` is the signal that cannot be confused with a fork: a fork
 * of the user's own Session can carry a `parentSession` without being anyone's
 * subagent, but only a delegated child is nested.
 * @param {any} session - a live Session.
 * @returns {boolean} true for subagent Sessions.
 */
function isSubagent(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/**
 * The banner an approval request deserves.
 * @param {any} request - the `approval/request` payload.
 * @param {typeof TEXT.zh} text - banner text in the chosen language.
 * @returns {{ title: string, body: string }} what to show.
 */
function approvalLines(request, text) {
  const tool = typeof request?.toolName === 'string' && request.toolName.trim() !== ''
    ? request.toolName.trim()
    : text.approval
  const reason = typeof request?.reason === 'string' ? request.reason.trim() : ''
  return { title: tool, body: reason === '' ? text.approvalBody : bannerBody(reason, text) }
}

/**
 * The banner a user-questions request deserves.
 * @param {any} request - the `user-questions/request` payload.
 * @param {typeof TEXT.zh} text - banner text in the chosen language.
 * @returns {{ title: string, body: string }} what to show.
 */
function questionLines(request, text) {
  const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
  const asked = typeof first?.question === 'string' ? first.question.trim() : ''
  return { title: text.question, body: asked === '' ? text.questionBody : bannerBody(asked, text) }
}

/**
 * Install the Host half: watch Sessions and tool gates, and answer the route.
 * @param {any} ctx - Host plugin context.
 */
function apply(ctx) {
  const sound = alertSound()
  /**
   * The live settings. The Client half writes them through the `settings`
   * endpoint; the bundle's own page is the form, and the Host keeps the only
   * copy so a switch is read at the moment a banner is posted.
   */
  const settingsConfig = {}
  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`session-done-notify: ${message}`)
    } catch {
      // Logging must never break a listener.
    }
  }

  /** The Shell service, reached lazily: `ctx.get` needs no injection. */
  const shellOf = () => {
    try {
      return ctx.get('shell')
    } catch {
      return undefined
    }
  }

  /** Banners being posted right now, so a burst cannot outrun the helper. */
  let pending = 0

  /** Whether the "no helper, building one" notice already went out. */
  let buildNoticeShown = false

  /** Whether the settings say to show anything at all. */
  const settings = () => ({
    enabled: readSetting(settingsConfig, 'enabled'),
    approval: readSetting(settingsConfig, 'approval'),
    question: readSetting(settingsConfig, 'question'),
    summary: readSetting(settingsConfig, 'summary'),
    sound: readSetting(settingsConfig, 'sound'),
  })

  /**
   * Post one banner, building the helper first if this machine has none. Never
   * throws: a notice is an extra, not a dependency.
   * @param {{ sessionId?: string, turn?: number, title: string, body: string }} notice - the banner.
   * @returns {Promise<{ shown: boolean, via?: string, reason?: string }>} what happened.
   */
  async function notify(notice) {
    const shell = shellOf()
    if (shell === undefined) return { shown: false, reason: 'no shell service on this Host' }
    if (!(await ensureHelper(shell, warn))) {
      if (!buildNoticeShown) {
        buildNoticeShown = true
        const text = languageOf(notice.title)
        await raiseNotice({ title: text.buildFailed, body: text.buildFailedBody }, sound, shell)
      }
      return { shown: false, reason: 'helper unavailable' }
    }
    buildNoticeShown = false
    return raiseNotice({ ...notice, sound: settings().sound }, sound, shell)
  }

  /**
   * Queue one banner and forget about it. Notices never block the event that
   * asked for them.
   * @param {{ sessionId?: string, turn?: number, title: string, body: string }} notice - the banner.
   */
  const announce = (notice) => {
    const current = settings()
    if (!current.enabled) return
    if (pending >= MAX_PENDING) {
      warn('notification skipped: delivery capacity reached')
      return
    }
    pending += 1
    notify(notice)
      .then((result) => { if (result.shown !== true) warn(`banner skipped: ${result.reason ?? 'unknown'}`) })
      .catch((error) => { warn(`banner failed: ${String(error)}`) })
      .finally(() => { pending -= 1 })
  }

  ctx.inject(['sessions', 'sessionTitle'], (watcherCtx) => {
    const { sessionTitle } = watcherCtx

    /**
     * Per-Session state: the latest prompt for the language, the latest reply
     * for the body, the turn number for the jump, and the last event sequence
     * this half has acted on.
     */
    const seen = new Map()

    /**
     * @param {any} id - a Session id.
     * @returns {{ spoken: string, reply: string, turn: number|undefined, lastSeq: number }} its row.
     */
    function stateOf(id) {
      let row = seen.get(id)
      if (row === undefined) {
        row = { spoken: '', reply: '', turn: undefined, lastSeq: -1 }
        seen.set(id, row)
      }
      return row
    }

    /**
     * Banner wording for one Session, chosen from its prompt and title.
     * @param {any} session - the Session.
     * @param {string} spoken - its latest prompt text.
     * @returns {{ copy: typeof TEXT.zh, name: string }} wording and title.
     */
    function wordsFor(session, spoken) {
      let title = null
      try {
        title = sessionTitle?.get?.(session)?.title ?? null
      } catch {
        title = null
      }
      const copy = languageOf(`${spoken} ${typeof title === 'string' ? title : ''}`)
      return { copy, name: bannerTitle(title, copy) }
    }

    /**
     * Announce the end of one turn.
     * @param {any} session - the Session whose turn closed.
     * @param {any} data - the `turn/end` payload: `{ turn, reason }`.
     */
    function announceTurn(session, data) {
      const kind = data?.reason?.kind
      // A turn the user stopped themselves is not news.
      if (kind === 'aborted') return
      const row = stateOf(session.id)
      const turn = typeof data?.turn === 'number' ? data.turn : row.turn
      const { copy, name } = wordsFor(session, row.spoken)
      const failed = kind === 'error'
      const body = !failed && settings().summary ? bannerBody(row.reply, copy) : bannerBody(copy.done, copy)
      announce({
        sessionId: session.id,
        turn,
        title: `${name} · ${failed ? copy.failed : copy.done}`,
        body,
      })
    }

    watcherCtx.effect(() => {
      watcherCtx.on('session/event', (session, event) => {
        try {
          const id = session?.id
          if (id === undefined) return
          const row = stateOf(id)
          // Replay guard. A Host that attaches to a running Session is handed
          // the log from the start, so without this a reload re-announces every
          // turn that already ended. `firstLiveSeq` is where this Session's
          // inherited history stops and live work begins.
          const seq = typeof event?.seq === 'number' ? event.seq : undefined
          const firstLive = typeof session.firstLiveSeq === 'number' ? session.firstLiveSeq : 0
          if (seq !== undefined) {
            if (seq < firstLive) return
            // Duplicate guard: one sequence number is one event, once.
            if (seq <= row.lastSeq) return
            row.lastSeq = seq
          }

          if (event.type === 'user/message') {
            row.spoken = promptText(event.data)
            // A new prompt makes the previous answer stale, so a turn that ends
            // without replying reports "no text" rather than the older answer.
            row.reply = ''
          }
          if (event.type === 'assistant/message') row.reply = promptText(event.data)
          if ((event.type === 'step/start' || event.type === 'step/end' || event.type === 'turn/start')
            && typeof event.data?.turn === 'number') row.turn = event.data.turn
          if (event.type !== 'turn/end') return
          // A child Session's turns are the parent agent's work, not the user's.
          if (isSubagent(session)) return
          announceTurn(session, event.data)
        } catch (error) {
          // A notice is never worth failing a committed append over.
          warn(String(error))
        }
      }, { global: true })
    })

    // Sessions already mid-turn when this Host attached: their log will replay
    // a `user/message` this half never saw start, so their first `turn/end`
    // would look like news. Marking them lets the sequence guard swallow it.
    watcherCtx.effect(() => {
      try {
        const byId = watcherCtx.sessions?.list?.getSnapshot?.()?.byId ?? {}
        for (const [id, entry] of Object.entries(byId)) {
          if (entry?.running === true) stateOf(id).lastSeq = Number.MAX_SAFE_INTEGER
        }
      } catch {
        // A missing list only costs the extra guard.
      }
    })
  })

  // Tool gates. A turn that waits for a click is more urgent than one that
  // finished, and it can wait indefinitely. Both events are waterfalls: a
  // listener that does not hand the request on would swallow the gate itself,
  // so `next()` is always returned, even when the notice above threw.
  ctx.inject(['sessionTitle'], (gateCtx) => {
    /** The turn each Session is on, so an approval banner can be clicked through. */
    const gateTurns = new Map()

    gateCtx.effect(() => gateCtx.on('session/event', (session, event) => {
      try {
        const turn = event?.data?.turn
        if (session?.id !== undefined && typeof turn === 'number'
          && (event.type === 'step/start' || event.type === 'step/end' || event.type === 'turn/start')) {
          gateTurns.set(session.id, turn)
        }
      } catch {
        // Observing the turn number is best effort.
      }
    }, { global: true }))

    /**
     * Banner wording for the Session an agent is working in.
     * @param {any} agent - the asking agent.
     * @returns {{ session: any, copy: typeof TEXT.zh, name: string, turn: number|undefined } | null}
     *   what the gate needs, or null when this gate is not the user's to answer.
     */
    function gateWords(agent) {
      const session = agent?.session
      if (session === undefined || session === null) return null
      if (isSubagent(session)) return null
      let title = null
      try {
        title = gateCtx.sessionTitle?.get?.(session)?.title ?? null
      } catch {
        title = null
      }
      // The gate carries no prompt text, so the title is the only sample.
      const copy = languageOf(typeof title === 'string' ? title : '')
      return { session, copy, name: bannerTitle(title, copy), turn: gateTurns.get(session.id) }
    }

    gateCtx.effect(() => gateCtx.on('approval/request', function (request, next) {
      try {
        const current = settings()
        if (current.enabled && current.approval) {
          const gate = gateWords(request?.agent)
          if (gate !== null) {
            const lines = approvalLines(request, gate.copy)
            announce({
              sessionId: gate.session.id,
              turn: gate.turn,
              title: `${gate.name} · ${gate.copy.approval}`,
              body: lines.body,
            })
          }
        }
      } catch (error) {
        warn(String(error))
      }
      return next()
    }))

    gateCtx.effect(() => gateCtx.on('user-questions/request', function (request, next) {
      try {
        const current = settings()
        if (current.enabled && current.question) {
          const gate = gateWords(request?.agent)
          if (gate !== null) {
            const lines = questionLines(request, gate.copy)
            announce({
              sessionId: gate.session.id,
              turn: gate.turn,
              title: `${gate.name} · ${gate.copy.question}`,
              body: lines.body,
            })
          }
        }
      } catch (error) {
        warn(String(error))
      }
      return next()
    }))
  })

  // The route: the Client's click claim, the settings form's test button, and a
  // way to poke a banner by hand. It needs a browser carrier; a CLI run has none.
  ctx.inject(['webServer', 'connection'], (routeCtx) => {
    const { webServer, connection } = routeCtx
    webServer.register({
      kind: 'prefix',
      path: CHANNEL,
      handler: async (req, res) => {
        // Same Host/Origin fence Connection applies to `/api`. The login cookie
        // is not re-checked: this route only raises a local, mute-able alert.
        let rejection
        try {
          rejection = connection.requestRejection(req)
        } catch {
          rejection = undefined
        }
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        const path = (req.url ?? '').split('?', 1)[0]
        const endpoint = path.startsWith(`${CHANNEL}/`) ? path.slice(CHANNEL.length + 1) : undefined
        if (endpoint === undefined
          || endpoint.split('/').some(segment => !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
          res.writeHead(404)
          res.end('not found')
          return
        }
        await serve(req, res, endpoint, { sound, shell: shellOf(), notify, settings: settingsConfig })
      },
    })
  })
}

module.exports = {
  apply,
  raiseNotice,
  ensureHelper,
  helperCommand,
  languageOf,
  bannerTitle,
  bannerBody,
  promptText,
  isSubagent,
  approvalLines,
  questionLines,
  readSetting,
  hasSwiftToolchain,
  SETTINGS_DEFAULTS,
  TEXT,
  CHANNEL,
  NOTIFY_ENDPOINT,
  CLICK_ENDPOINT,
  SETTINGS_ENDPOINT,
  HELPER_APP,
  HELPER_EXECUTABLE,
  POSTER_EXECUTABLE,
  BUILD_SCRIPT,
  CLICK_FILE,
  MAX_PENDING,
  takeClick,
  needsResign,
  reSignHelper,
}
