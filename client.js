/**
 * Client half of the session-done-notify bundle.
 *
 * Three jobs live here, all of them things only the page can do.
 *
 * 1. Act on a click. The helper that posts a banner is a separate app; it
 *    cannot reach this page. So a click is left as a small file, and this half
 *    polls for it: open the Session that produced the banner and bring the turn
 *    it announced into view.
 *
 * 2. Draw the settings, on the plugin's own page in the Plugins panel. The
 *    Host half reads those switches back when it posts, so a change takes
 *    effect on the next banner — no restart.
 *
 * 3. Carry the two calls the page can make: claim a click, read and write the
 *    settings, and fire a test banner.
 *
 * Nothing here decides whether a banner appears: the Host watches the Session
 * log, which also covers turns started from the phone and turns that end after
 * the window closed.
 *
 * @module dsh-session-done-notify/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-done-notify',
  factory(require) {
    const React = require('react')

    /** Route the Host half answers. */
    const CHANNEL = '/session-done-notify'
    const CLICK_ENDPOINT = 'click'
    const SETTINGS_ENDPOINT = 'settings'
    const NOTIFY_ENDPOINT = 'notify'

    /** How often a click left by the helper is looked for. */
    const POLL_MS = 400

    /** How long to wait for a freshly opened Session to render its turns. */
    const RENDER_GRACE_MS = 2400

    /** How often the reply row is looked for while it renders. */
    const RENDER_RETRY_MS = 150

    /** The switches the Host knows about, in the order the card draws them. */
    const SWITCHES = [
      { field: 'enabled', zhLabel: '显示通知', enLabel: 'Show notifications' },
      { field: 'approval', zhLabel: '工具等你批准时提醒', enLabel: 'When a tool waits for approval' },
      { field: 'question', zhLabel: '助手提问时提醒', enLabel: 'When the agent asks a question' },
      { field: 'summary', zhLabel: '通知里带回复正文', enLabel: 'Include the reply text' },
      { field: 'sound', zhLabel: '带提示音', enLabel: 'Play a sound' },
    ]

    /** Wording for the card; the Host keeps its own copy for banners. */
    const CARD = {
      zh: {
        title: '任务完成通知',
        intro: '一轮跑完、工具等你批准、助手向你提问时，弹一条系统通知。点通知会跳回对应会话的那一轮。',
        test: '发一条测试通知',
        sending: '发送中…',
        sent: '已发送',
        failed: '发送失败',
        loading: '读取设置中…',
        note: '改完立即生效，不用重启。通知是否响铃、是否显示，还取决于 macOS 的通知设置。',
      },
      en: {
        title: 'Turn finished notifications',
        intro: 'A banner when a turn finishes, a tool waits for your approval, or the agent asks you something. Click it to jump back to that turn.',
        test: 'Send a test notification',
        sending: 'Sending…',
        sent: 'Sent',
        failed: 'Failed',
        loading: 'Reading settings…',
        note: 'Changes apply to the next banner; no restart. Whether it chimes or shows depends on macOS notification settings too.',
      },
    }

    /**
     * Post one client request to the Host half and unwrap the result.
     *
     * `fetch`, not `ctx.get('connection')`: the Connection service is not
     * reachable from this module's context, and a `?.` chain turned that into a
     * silent "nothing happened" every 400 ms. A same-origin fetch to the Host's
     * own route needs no service and no cookie.
     * @param {string} endpoint - the route endpoint.
     * @param {object} payload - the request payload.
     * @returns {Promise<any>} the `value` on success; throws on a Host error.
     */
    const call = async (endpoint, payload) => {
      const response = await fetch(`${CHANNEL}/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: String(Date.now()), method: endpoint, payload }),
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json()
      if (body?.result?.ok !== true) throw new Error(String(body?.result?.error?.message ?? 'request failed'))
      return body.result.value
    }

    /**
     * Whether this window reads Chinese. Chinese by default, for the same
     * reason the Host defaults to it: the samples either side are often
     * scriptless (paths, commands, bare URLs), and English banners in a Chinese
     * interface are the worse miss.
     * @returns {boolean} true to use the Chinese wording.
     */
    const chinese = () => {
      try {
        return !/^[A-Za-z]{2}/.test(String(navigator?.language ?? '')) || /^zh/i.test(String(navigator.language))
      } catch {
        return true
      }
    }

    /** Styles for the card, injected once. */
    const CARD_CSS = `
.sdn-card { display: flex; flex-direction: column; gap: 12px; font-size: 13px; line-height: 1.5; }
.sdn-card p { margin: 0; }
.sdn-card .sdn-intro, .sdn-card .sdn-note { color: var(--dsh-text-secondary, #888); }
.sdn-card .sdn-row { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.sdn-card .sdn-row input { width: 14px; height: 14px; margin: 0; cursor: pointer; }
.sdn-card .sdn-row[data-off="true"] { color: var(--dsh-text-secondary, #888); }
.sdn-card .sdn-actions { display: flex; align-items: center; gap: 10px; padding-top: 4px; }
.sdn-card .sdn-button {
  font: inherit; padding: 4px 12px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--dsh-border, #d0d0d0); background: var(--dsh-surface, transparent);
  color: inherit;
}
.sdn-card .sdn-button:disabled { cursor: default; opacity: .6; }
.sdn-card .sdn-status { color: var(--dsh-text-secondary, #888); }
.sdn-card[data-view="summary"] { gap: 0; }
`

    /**
     * Build the settings card component.
     * @param {typeof React} React - the shared React.
     * @returns {(props: { view?: 'summary'|'page' }) => any} the card.
     */
    function makeCard(React) {
      return function SessionDoneNotifyCard(props) {
        const useZh = chinese()
        const text = useZh ? CARD.zh : CARD.en
        const [values, setValues] = React.useState(null)
        const [test, setTest] = React.useState('idle')
        const [error, setError] = React.useState(null)

        React.useEffect(() => {
          let live = true
          call(SETTINGS_ENDPOINT, {})
            .then((next) => { if (live) setValues(next) })
            .catch((thrown) => { if (live) setError(String(thrown)) })
          return () => { live = false }
        }, [])

        const flip = (field, next) => {
          // Optimistic, and rolled back if the Host refuses: the card must never
          // show a switch the Host did not take.
          const previous = values
          setValues({ ...values, [field]: next })
          call(SETTINGS_ENDPOINT, { write: { [field]: next } })
            .then((saved) => setValues(saved))
            .catch((thrown) => {
              setValues(previous)
              setError(String(thrown))
            })
        }

        const sendTest = () => {
          setTest('sending')
          call(NOTIFY_ENDPOINT, { title: text.title, body: text.test })
            .then((result) => setTest(result?.shown === true ? 'sent' : 'failed'))
            .catch(() => setTest('failed'))
        }

        if (props?.view === 'summary') return React.createElement('span', null, text.title)

        if (values === null) {
          return React.createElement('p', { className: 'sdn-status' }, error ?? text.loading)
        }

        const rows = SWITCHES.map(({ field, zhLabel, enLabel }) => {
          // The sub-switches are meaningless while everything is off.
          const off = field !== 'enabled' && values.enabled !== true
          const label = useZh ? zhLabel : enLabel
          return React.createElement('label', {
            key: field,
            className: 'sdn-row',
            'data-off': off ? 'true' : 'false',
            style: off ? { opacity: 0.5 } : undefined,
          },
          React.createElement('input', {
            type: 'checkbox',
            checked: values[field] === true,
            disabled: off,
            onChange: (event) => flip(field, event.currentTarget.checked),
          }),
          React.createElement('span', null, label))
        })

        return React.createElement('div', { className: 'sdn-card', 'data-view': 'page' },
          React.createElement('p', { className: 'sdn-intro' }, text.intro),
          ...rows,
          React.createElement('div', { className: 'sdn-actions' },
            React.createElement('button', {
              type: 'button',
              className: 'sdn-button',
              disabled: test === 'sending',
              onClick: sendTest,
            }, test === 'sending' ? text.sending : text.test),
            test === 'sent' || test === 'failed'
              ? React.createElement('span', { className: 'sdn-status' }, test === 'sent' ? text.sent : text.failed)
              : null),
          React.createElement('p', { className: 'sdn-note' }, text.note),
          error === null ? null : React.createElement('p', { className: 'sdn-status' }, error))
      }
    }

    return {
      inject: ['sessions', 'uiWorkspace', 'slots'],
      apply(ctx) {
        /**
         * Claim a click the helper left, consuming it.
         * @returns {Promise<{ sessionId: string, turn: number } | null>} the click, or null.
         */
        const takeClick = async () => {
          const value = await call(CLICK_ENDPOINT, {})
          const sessionId = typeof value?.sessionId === 'string' ? value.sessionId : ''
          if (sessionId === '') return null
          const turn = Number.isFinite(value?.turn) ? Number(value.turn) : 0
          return { sessionId, turn }
        }

        /**
         * Bring one turn's reply into view, retrying while the page renders.
         *
         * A Session opened by this click has no DOM yet, so the row is looked
         * for across a short grace period instead of once.
         * @param {number} turn - the turn to show; 0 falls back to the newest row.
         */
        const revealTurn = (turn) => {
          const selector = turn > 0
            ? `[data-chat-turn="${String(turn)}"][data-chat-flow-kind="assistant"]`
            : '[data-chat-flow-kind="assistant"]:last-of-type'
          const deadline = Date.now() + RENDER_GRACE_MS
          const attempt = () => {
            try {
              const rows = document.querySelectorAll(selector)
              const row = rows[rows.length - 1]
              if (row !== undefined && row !== null) {
                row.scrollIntoView({ block: 'center', behavior: 'smooth' })
                return
              }
            } catch {
              // A missing row is the normal case while the Session renders.
            }
            if (Date.now() < deadline) setTimeout(attempt, RENDER_RETRY_MS)
          }
          attempt()
        }

        /**
         * Open the Session a banner announced and show the turn it named.
         * @param {{ sessionId: string, turn: number }} click - what the helper recorded.
         */
        const follow = (click) => {
          try {
            ctx.uiWorkspace?.openSession?.(click.sessionId)
          } catch (thrown) {
            // A Session released while the banner sat in Notification Center is
            // the expected failure; the banner was still worth showing.
            try {
              console.info('[session-done-notify] could not open', click.sessionId, String(thrown))
            } catch {
              // Logging is best effort.
            }
          }
          revealTurn(click.turn)
        }

        ctx.effect(() => {
          // A first line in the console makes "the half never loaded" tellable
          // apart from "it loaded and found nothing", which look identical from
          // the outside.
          try {
            console.info('[session-done-notify] client half running')
          } catch {
            // A console that rejects a write must not stop the polling.
          }
          let busy = false
          const timer = setInterval(() => {
            if (busy) return
            busy = true
            takeClick()
              .then((click) => {
                if (click === null) return
                try {
                  console.info('[session-done-notify] click', click.sessionId, click.turn)
                } catch {
                  // Logging is best effort.
                }
                follow(click)
              })
              .catch(() => {
                // Every 400 ms of a channel that is missing is noise; a single
                // missed click costs a jump, never a banner.
              })
              .finally(() => { busy = false })
          }, POLL_MS)
          return () => clearInterval(timer)
        })

        // The settings card, on this plugin's own page in the Plugins panel.
        // Registering the key is also what makes the panel render a config
        // section for this bundle at all.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = CARD_CSS
          document.head.append(style)
          return () => { style.remove() }
        })

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          id: 'session-done-notify.settings',
          key: 'dsh-session-done-notify',
          order: 10,
        }, makeCard(React)))
      },
    }
  },
})
