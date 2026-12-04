/**
 * client.js — the employee activity page's browser half.
 *
 * Loaded by DSH's client module loader (`window.__ModuleLoader__.load`), so it
 * is one self-contained file: no relative imports, no build step. React comes
 * from the browser module table.
 *
 * It registers one entry into the session interface's conversation view ring
 * (`conversation.view`, the same ring that hosts the Chat and Trajectory
 * tabs): a page of colored message bubbles showing everything the mapped
 * employee did — conversations (dialogue), thinking, and tool calls — read
 * from the existing session log and virtual-company-store records through the
 * Host Remote `agentSoftwareSessionUi`.
 *
 * Accessibility: every bubble type carries an icon **and** a text label in
 * addition to its color. Performance: the Host pages the stream (cursor) and
 * the client lazy-loads older pages on demand.
 *
 * The pure helpers at the bottom are re-exported as `__test` so Node tests can
 * exercise the same code the browser runs.
 */
window.__ModuleLoader__.load({
  id: 'agent-software-session-ui',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React

    /** Client locale namespace. */
    const NS = 'agent-software-session-ui'
    /** `conversation.view` entry id (the tab id in the view ring). */
    const VIEW_ID = 'employee-activity'
    /** Host Remote namespace. */
    const REMOTE_NAMESPACE = 'agentSoftwareSessionUi'
    /** Wire service key. */
    const SERVICE_KEY = 'agentSoftwareSessionUi'

    // ---------------------------------------------------------------------
    // Locale dictionaries (page chrome)
    // ---------------------------------------------------------------------
    const TEXT = {
      zh: {
        view: '员工动态',
        title: '员工动态',
        subtitle: '该员工的对话、思考与工具调用（来自既有会话记录与虚拟公司档案）',
        refresh: '刷新',
        loadOlder: '加载更早',
        loading: '加载中…',
        loadError: '加载失败',
        remoteUnavailable: 'Host 服务不可用：agent-software-session-ui 的 Host 半可能未加载。',
        notEmployee: '此会话不是员工（角色）会话，因此没有员工动态。',
        notEmployeeHint: '员工动态只在员工会话里显示；员工会话以员工名命名。这是人类客户/协调/任务会话——请在左侧会话列表打开以下任一员工会话查看动态：',
        notEmployeeListTitle: '员工会话（在左侧会话列表中打开）',
        empty: '还没有事件记录。',
        emptyHint: '该员工还没有对话、思考或工具调用记录。',
        allHidden: '当前过滤条件隐藏了全部事件。',
        filters: '显示类别',
        filterHint: '按类别显示/隐藏气泡（不只靠颜色区分：每类都有图标和文字标签）。',
        dialogue: '对话',
        thinking: '思考',
        tool: '工具调用',
        dialogueLong: '对话 Dialogue',
        thinkingLong: '思考 Thinking',
        toolLong: '工具调用 Tool calls',
        kindInbox: '收件箱',
        kindSpeech: '发言',
        kindUserMessage: '收到',
        kindReasoning: '推理',
        kindMemory: '记忆',
        kindToolCall: '调用',
        kindTask: '任务',
        kindClient: '客户通道',
        mappedBy: '映射依据',
        mappedByRecorded: '角色登记的会话 id',
        mappedByLabel: '子代理标记 role:<员工>',
        mappedBySessionName: '会话名',
        employee: '员工',
        sessionTitle: '会话标题',
        syncTitles: '同步会话名',
        syncing: '同步中…',
        synced: '已把员工会话名固定为员工名',
        syncDisabled: '已按配置关闭会话名同步（titleSync: false）',
        syncUnavailable: '会话名同步不可用（缺少 sessionTitle 服务）',
        titleSyncNote: '会话名已固定为员工名',
        renamed: '已重命名',
        notLive: '会话未打开，暂不能重命名',
        failed: '重命名失败',
        truncated: '正文过长已截断（共 {n} 字符）',
        toolArgs: '参数',
        toolResult: '结果',
        showTool: '展开工具详情',
        hideTool: '收起工具详情',
        countsLine: '对话 {dialogue} · 思考 {thinking} · 工具 {tool} · 共 {total} 条',
        pageInfo: '已加载 {n} 条',
        sourceSession: '会话记录',
        sourceStore: '公司档案',
        virtualTime: '虚拟 {time}',
        fromTo: '{from} → {to}',
        from: '来自 {from}',
        to: '发给 {to}',
        statusDone: '已完成',
        statusOpen: '进行中',
        statusStale: '超时未收口',
        statusFailed: '失败',
      },
      en: {
        view: 'Employee activity',
        title: 'Employee activity',
        subtitle: 'Everything this employee did — conversations, thinking, and tool calls — from the existing session log and virtual-company records',
        refresh: 'Refresh',
        loadOlder: 'Load older',
        loading: 'Loading…',
        loadError: 'Failed to load',
        remoteUnavailable: 'Host service unavailable: the agent-software-session-ui Host half may not be loaded.',
        notEmployee: 'This session is not an employee (role) session, so it has no employee activity.',
        notEmployeeHint: 'Employee activity shows only in employee sessions, which are named after the employee. This is a human-client / coordinator / task session — open one of these employee sessions in the sidebar to see activity:',
        notEmployeeListTitle: 'Employee sessions (open one from the sidebar)',
        empty: 'No events recorded yet.',
        emptyHint: 'This employee has no conversations, thinking, or tool calls recorded.',
        allHidden: 'The current filters hide every event.',
        filters: 'Show categories',
        filterHint: 'Show or hide bubbles per category (never color alone: each type has an icon and a text label).',
        dialogue: 'Dialogue',
        thinking: 'Thinking',
        tool: 'Tool calls',
        dialogueLong: '对话 Dialogue',
        thinkingLong: '思考 Thinking',
        toolLong: '工具调用 Tool calls',
        kindInbox: 'Inbox',
        kindSpeech: 'Speech',
        kindUserMessage: 'Received',
        kindReasoning: 'Reasoning',
        kindMemory: 'Memory',
        kindToolCall: 'Call',
        kindTask: 'Task',
        kindClient: 'Client channel',
        mappedBy: 'Mapped by',
        mappedByRecorded: 'recorded session id',
        mappedByLabel: 'subagent label role:<employee>',
        mappedBySessionName: 'session name',
        employee: 'Employee',
        sessionTitle: 'Session title',
        syncTitles: 'Sync session names',
        syncing: 'Syncing…',
        synced: 'Employee session names pinned to employee names',
        syncDisabled: 'Title sync is off in config (titleSync: false)',
        syncUnavailable: 'Title sync unavailable (no sessionTitle service)',
        titleSyncNote: 'Session name pinned to the employee name',
        renamed: 'Renamed',
        notLive: 'Session not open yet; rename skipped',
        failed: 'Rename failed',
        truncated: 'Body truncated for display ({n} characters in total)',
        toolArgs: 'Arguments',
        toolResult: 'Result',
        showTool: 'Show tool details',
        hideTool: 'Hide tool details',
        countsLine: 'Dialogue {dialogue} · Thinking {thinking} · Tools {tool} · {total} total',
        pageInfo: '{n} loaded',
        sourceSession: 'Session log',
        sourceStore: 'Company records',
        virtualTime: 'Virtual {time}',
        fromTo: '{from} → {to}',
        from: 'from {from}',
        to: 'to {to}',
        statusDone: 'Done',
        statusOpen: 'In progress',
        statusStale: 'Timed out',
        statusFailed: 'Failed',
      },
    }

    /** Category presentation: color band + icon + label (color is never alone). */
    const CATEGORIES = [
      {
        id: 'dialogue',
        labelKey: 'dialogue',
        longKey: 'dialogueLong',
        color: '#2f6fb2',
        tint: 'rgba(47, 111, 178, 0.12)',
      },
      {
        id: 'thinking',
        labelKey: 'thinking',
        longKey: 'thinkingLong',
        color: '#9a7313',
        tint: 'rgba(170, 128, 20, 0.13)',
      },
      {
        id: 'tool',
        labelKey: 'tool',
        longKey: 'toolLong',
        color: '#227a57',
        tint: 'rgba(34, 122, 87, 0.12)',
      },
    ]

    // ---------------------------------------------------------------------
    // Inline icons (currentColor; one per bubble type)
    // ---------------------------------------------------------------------
    /** Speech-bubble icon (dialogue). */
    function IconDialogue(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, className: props?.className },
        h('path', {
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
          d: 'M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z',
        }))
    }

    /** Lightbulb icon (thinking). */
    function IconThinking(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, className: props?.className },
        h('path', {
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
          d: 'M8 2a4 4 0 0 0-2.4 7.2V11h4.8V9.2A4 4 0 0 0 8 2Zm-1.6 10.2h3.2M6.8 14h2.4',
        }))
    }

    /** Wrench icon (tool calls). */
    function IconTool(props) {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, className: props?.className },
        h('path', {
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
          d: 'M9.8 2.4a3.4 3.4 0 0 0-3.2 4.4L2.6 10.8l2.6 2.6 4-4a3.4 3.4 0 1 0 .6-7Zm-2.6 3.2h.01',
        }))
    }

    /** Icon per category id. */
    const CATEGORY_ICONS = { dialogue: IconDialogue, thinking: IconThinking, tool: IconTool }

    // ---------------------------------------------------------------------
    // Styles (component-local; injected once, removed on dispose)
    // ---------------------------------------------------------------------
    const CSS = `
.assu-root { display: flex; flex-direction: column; gap: 12px; padding: 12px 16px 24px; height: 100%; min-height: 0; box-sizing: border-box; color: var(--dsw-alias-text-primary, inherit); }
.assu-header { display: flex; flex-direction: column; gap: 6px; }
.assu-titlerow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.assu-title { font-size: 16px; font-weight: 600; margin: 0; }
.assu-sub { margin: 0; font-size: 12px; color: var(--dsw-alias-text-secondary, GrayText); }
.assu-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.assu-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--dsw-alias-border, rgba(128,128,128,0.35)); color: var(--dsw-alias-text-secondary, inherit); }
.assu-chip-mono { font-family: var(--dsw-alias-font-mono, monospace); }
.assu-btn { padding: 4px 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border, rgba(128,128,128,0.4)); background: var(--dsw-alias-background-secondary, transparent); color: inherit; font-size: 12px; cursor: pointer; }
.assu-btn:hover { background: var(--dsw-alias-background-hover, rgba(128,128,128,0.12)); }
.assu-btn:disabled { opacity: 0.55; cursor: default; }
.assu-btn-primary { border-color: var(--dsw-alias-accent, #2f6fb2); }
.assu-filters { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid var(--dsw-alias-border, rgba(128,128,128,0.25)); border-radius: 8px; }
.assu-filter { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.assu-filter-btn { background: none; border: none; padding: 2px 4px; color: inherit; cursor: pointer; font: inherit; }
.assu-switch { position: relative; width: 30px; height: 16px; border-radius: 999px; border: 1px solid var(--dsw-alias-border, rgba(128,128,128,0.5)); background: transparent; display: inline-block; }
.assu-switch[data-checked="true"] { background: var(--dsw-alias-accent, #2f6fb2); border-color: var(--dsw-alias-accent, #2f6fb2); }
.assu-switch-knob { position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%; background: var(--dsw-alias-text-primary, #fff); transition: left 0.12s ease; }
.assu-switch[aria-checked="true"] .assu-switch-knob, .assu-switch[data-checked="true"] .assu-switch-knob { left: 15px; }
.assu-count { font-size: 11px; color: var(--dsw-alias-text-secondary, GrayText); font-variant-numeric: tabular-nums; }
.assu-stream { display: flex; flex-direction: column; gap: 10px; overflow-y: auto; min-height: 0; flex: 1; padding-right: 4px; }
.assu-empty { padding: 28px 12px; text-align: center; color: var(--dsw-alias-text-secondary, GrayText); font-size: 13px; display: flex; flex-direction: column; gap: 6px; }
.assu-bubble { border-radius: 10px; border-left: 4px solid var(--assu-color); background: var(--assu-tint); padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
.assu-bubble-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-text-secondary, GrayText); }
.assu-type { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; color: var(--assu-color); border: 1px solid var(--assu-color); }
.assu-body { white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.55; margin: 0; }
.assu-meta { font-size: 11px; color: var(--dsw-alias-text-secondary, GrayText); display: flex; gap: 10px; flex-wrap: wrap; }
.assu-tooldisc summary { cursor: pointer; font-size: 11px; color: var(--dsw-alias-text-secondary, GrayText); }
.assu-pre { margin: 6px 0 0; padding: 8px; border-radius: 6px; background: var(--dsw-alias-background-secondary, rgba(128,128,128,0.10)); font-family: var(--dsw-alias-font-mono, monospace); font-size: 11px; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
.assu-footer { display: flex; align-items: center; gap: 10px; justify-content: center; padding-top: 2px; }
.assu-warn { padding: 6px 10px; border-radius: 6px; border: 1px solid rgba(180, 120, 20, 0.5); color: inherit; font-size: 12px; }
`

    // ---------------------------------------------------------------------
    // Remote plumbing (source-mode descriptors; see lib/remote.js Host-side)
    // ---------------------------------------------------------------------
    /** Strict JSON codec for the client-side descriptor table. */
    const JSON_CODEC = {
      mode: 'strict',
      typeSymbol: 'agent-software-session-ui/json',
      create: () => ({ parse: value => value }),
    }

    /**
     * Build one client invocation descriptor.
     *
     * @param {string} method endpoint method
     * @param {string[]} [parameters] wire parameter names
     * @returns {object} descriptor
     */
    function descriptor(method, parameters) {
      return {
        id: `${SERVICE_KEY}/${method}`,
        service: SERVICE_KEY,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: (parameters || []).map(name => ({ name, wire: name, source: 'json', codec: JSON_CODEC })),
        result: JSON_CODEC,
      }
    }

    /** Every Host method the client calls. */
    const DESCRIPTORS = [
      descriptor('mapping.resolve', ['sessionId']),
      descriptor('mapping.syncTitles'),
      descriptor('activity.page', ['sessionId', 'options']),
    ]

    /**
     * Create the call helper for one client context.
     *
     * @param {object} ctx client context
     * @param {object} mountState mount diagnostics
     * @returns {(method: string, ...args: unknown[]) => Promise<object>} call helper
     */
    function createCall(ctx, mountState) {
      return async function call(method) {
        const args = Array.prototype.slice.call(arguments, 1)
        let namespace
        try {
          namespace = ctx.get ? ctx.get(`remote.${REMOTE_NAMESPACE}`) : undefined
        } catch {
          namespace = undefined
        }
        if (namespace === undefined) {
          try {
            namespace = ctx.remote ? ctx.remote[REMOTE_NAMESPACE] : undefined
          } catch {
            namespace = undefined
          }
        }
        const fn = namespace ? namespace[method] : undefined
        if (typeof fn !== 'function') {
          const detail = mountState && mountState.error ? ` (${mountState.error})` : ''
          return {
            ok: false,
            error: { code: 'E_REMOTE_UNAVAILABLE', message: `Remote 不可用：${REMOTE_NAMESPACE}/${method}${detail}` },
          }
        }
        try {
          const out = await fn.apply(namespace, args)
          // The Typert remote wraps each host method's return in an
          // `{ ok: true, value: <hostResult> }` envelope. The host methods
          // already return their own `{ ok, ...fields }` object, so unwrap the
          // envelope here — every caller then reads the real result shape
          // (`result.mapping`, `result.events`, …). Host methods never return a
          // `value` field, so this is unambiguous.
          if (out && typeof out === 'object' && out.ok === true && out.value && typeof out.value === 'object') {
            return out.value
          }
          return out
        } catch (error) {
          return { ok: false, error: { code: 'E_REMOTE', message: String((error && error.message) || error) } }
        }
      }
    }

    // ---------------------------------------------------------------------
    // Pure helpers (exported to Node tests through __test)
    // ---------------------------------------------------------------------

    /**
     * Whether a category is currently visible.
     *
     * @param {string} category category id
     * @param {{ dialogue: boolean, thinking: boolean, tool: boolean }} filters filter state
     * @returns {boolean} visible
     */
    function categoryVisible(category, filters) {
      return !filters || filters[category] !== false
    }

    /**
     * The visible slice of merged events under the current filters.
     *
     * @param {readonly object[]} events merged entries
     * @param {object} filters filter state
     * @returns {object[]} visible entries, in order
     */
    function visibleEvents(events, filters) {
      return (events || []).filter(item => categoryVisible(item.category, filters))
    }

    /**
     * Short clock label for an ISO timestamp (local time, HH:MM:SS).
     *
     * @param {string|null} iso ISO timestamp
     * @returns {string} label
     */
    function timeLabel(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return iso.slice(0, 19).replace('T', ' ')
      const d = new Date(ms)
      const pad = value => String(value).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }

    /**
     * Format a dictionary template with `{name}` placeholders.
     *
     * @param {string} template template text
     * @param {Record<string, unknown>} values replacement values
     * @returns {string} formatted text
     */
    function format(template, values) {
      return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (
        Object.prototype.hasOwnProperty.call(values || {}, key) ? String(values[key]) : match
      ))
    }

    /**
     * Neutralize the sidebar's subagent-row hiding at the row store.
     *
     * The sidebar predicate (`dsh-client-ui-workspace` tree filter) drops every
     * row with `origin === 'subagent'`, which hides the virtual company's
     * employee sessions entirely. The row field is documented as "coarse
     * durable origin for navigation filtering; not a continuation capability",
     * so removing it from the list snapshot affects only visibility — opening
     * the session (including subagent addressing) is untouched. Rows keep
     * their `displayTitle`, which for employees is the pinned employee name.
     *
     * @param {object} snapshot list snapshot
     * @returns {object} snapshot with `origin` stripped from rows (identity when unchanged)
     */
    function stripSubagentOrigin(snapshot) {
      if (snapshot === null || typeof snapshot !== 'object' || snapshot.byId === null || typeof snapshot.byId !== 'object') {
        return snapshot
      }
      let changed = false
      const byId = {}
      for (const [id, row] of Object.entries(snapshot.byId)) {
        if (row !== null && typeof row === 'object' && row.origin === 'subagent') {
          const rest = { ...row }
          delete rest.origin
          byId[id] = rest
          changed = true
        } else {
          byId[id] = row
        }
      }
      return changed ? { ...snapshot, byId } : snapshot
    }

    /**
     * Keep the row store free of the navigation-filter marker.
     *
     * @param {object} store list snapshot store (`sessions.list`)
     * @returns {() => void} unsubscribe
     */
    function showSubagentRows(store) {
      if (store === null || typeof store !== 'object' || typeof store.getSnapshot !== 'function' || typeof store.set !== 'function') {
        return () => {}
      }
      let applying = false
      const sweep = () => {
        if (applying) return
        const current = store.getSnapshot()
        const next = stripSubagentOrigin(current)
        if (next === current) return
        applying = true
        try {
          store.set(next)
        } finally {
          applying = false
        }
      }
      sweep()
      if (typeof store.subscribe !== 'function') return () => {}
      return store.subscribe(sweep)
    }

    // ---------------------------------------------------------------------
    // UI pieces
    // ---------------------------------------------------------------------

    /**
     * One show/hide switch for a bubble category.
     *
     * The whole row is the switch (one focusable control with
     * `role="switch"` + `aria-checked`), so clicking the label text toggles too
     * and keyboard users get a single clear stop.
     *
     * @param {object} props switch props
     * @returns {object} React node
     */
    function FilterSwitch(props) {
      const Icon = CATEGORY_ICONS[props.category.id] || IconTool
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': `${props.label}（${props.count}）`,
        title: props.longLabel,
        className: 'assu-filter assu-filter-btn',
        onClick: () => props.onToggle(props.category.id),
      },
        h('span', {
          className: 'assu-switch',
          'aria-hidden': true,
          'data-checked': props.checked ? 'true' : 'false',
        }, h('span', { className: 'assu-switch-knob' })),
        h('span', { style: { color: props.category.color, display: 'inline-flex' } }, h(Icon)),
        h('span', null, props.label),
        h('span', { className: 'assu-count' }, `(${props.count})`))
    }

    /**
     * One event bubble: color band + icon + text label + body + meta.
     *
     * @param {object} props bubble props
     * @returns {object} React node
     */
    function Bubble(props) {
      const item = props.item
      const t = props.t
      const meta = CATEGORIES.find(row => row.id === item.category) || CATEGORIES[2]
      const Icon = CATEGORY_ICONS[item.category] || IconTool
      const [showTool, setShowTool] = useState(false)
      const kindLabels = {
        inbox: t.kindInbox, speech: t.kindSpeech, 'user-message': t.kindUserMessage,
        reasoning: t.kindReasoning, memory: t.kindMemory, 'tool-call': t.kindToolCall,
        task: t.kindTask, client: t.kindClient,
      }
      const kindLabel = kindLabels[item.kind] || item.kind
      const parts = []
      if (item.direction === 'out' && item.from && item.to) parts.push(format(t.fromTo, { from: item.from, to: item.to }))
      else if (item.direction === 'in' && item.from) parts.push(format(t.from, { from: item.from }))
      else if (item.direction === 'out' && item.to) parts.push(format(t.to, { to: item.to }))
      else if (item.from && item.to) parts.push(format(t.fromTo, { from: item.from, to: item.to }))
      const tool = item.tool
      return h('div', {
        className: 'assu-bubble',
        role: 'listitem',
        style: { '--assu-color': meta.color, '--assu-tint': meta.tint },
      },
        h('div', { className: 'assu-bubble-head' },
          h('span', {
            className: 'assu-type',
            title: t[meta.longKey] || meta.id,
          }, h(Icon), h('span', null, t[meta.labelKey] || meta.id)),
          h('span', { className: 'assu-chip' }, kindLabel),
          tool && tool.name ? h('span', { className: 'assu-chip assu-chip-mono' }, tool.name) : null,
          item.title && item.kind !== 'tool-call' ? h('span', { className: 'assu-chip' }, item.title) : null,
          h('span', { style: { marginLeft: 'auto' } }, timeLabel(item.at)),
        ),
        item.body ? h('p', { className: 'assu-body' }, item.body) : null,
        item.bodyChars > 0 && item.body && item.body.endsWith('…')
          ? h('div', { className: 'assu-meta' }, format(t.truncated, { n: item.bodyChars }))
          : null,
        h('div', { className: 'assu-meta' },
          ...parts.map((text, index) => h('span', { key: index }, text)),
          item.atVirtual ? h('span', null, format(t.virtualTime, { time: item.atVirtual })) : null,
          item.meta && item.meta.taskId ? h('span', { className: 'assu-chip assu-chip-mono' }, item.meta.taskId) : null,
          item.meta && item.meta.recordKind ? h('span', { className: 'assu-chip' }, item.meta.recordKind) : null,
          item.meta && item.meta.tags && item.meta.tags.length ? h('span', { className: 'assu-chip' }, item.meta.tags.join(' · ')) : null,
        ),
        tool && (tool.args || tool.result)
          ? h('details', { className: 'assu-tooldisc', open: showTool, onToggle: event => setShowTool(event.target.open) },
            h('summary', null, showTool ? t.hideTool : t.showTool),
            tool.args ? h('pre', { className: 'assu-pre' }, `${t.toolArgs}:\n${tool.args}`) : null,
            tool.result ? h('pre', { className: 'assu-pre' }, `${t.toolResult}（${tool.ok === false ? '✗' : '✓'}）:\n${tool.result}`) : null)
          : null,
        item.meta && item.meta.task && item.meta.task.status
          ? h('div', { className: 'assu-meta' },
            h('span', { className: 'assu-chip' }, `${t.kindTask}: ${taskStatusText(t, item.meta.task.status)}`))
          : null)
    }

    /**
     * Localized task status text.
     *
     * @param {object} t dictionary
     * @param {string} status task status
     * @returns {string} label
     */
    function taskStatusText(t, status) {
      if (status === 'done') return t.statusDone
      if (status === 'stale') return t.statusStale
      if (status === 'failed') return t.statusFailed
      return t.statusOpen
    }

    /**
     * The employee activity page for one session.
     *
     * The slot's `inject` may hand in fresh function identities, so callbacks
     * read their collaborators through refs and the load effects depend only
     * on the session id — one fetch per session, never a render loop.
     *
     * @param {object} props injected props (`{ sessionId }`)
     * @returns {object} React node
     */
    function EmployeeActivityView(props) {
      const sessionId = props.sessionId
      const [state, setState] = useState({ status: 'loading', data: null, error: '' })
      const [events, setEvents] = useState([])
      const [cursor, setCursor] = useState(null)
      const [loadingMore, setLoadingMore] = useState(false)
      const [filters, setFilters] = useState({ dialogue: true, thinking: true, tool: true })
      const [syncNote, setSyncNote] = useState('')
      const [lang, setLang] = useState(() => (props.lang === 'en' ? 'en' : 'zh'))
      const t = TEXT[lang]
      const callRef = useRef(props.call)
      const tRef = useRef(t)
      const syncedSessions = useRef(new Set())
      callRef.current = props.call
      tRef.current = t

      /**
       * Load the first page (also used by Refresh).
       *
       * @returns {Promise<void>} resolves after the load
       */
      const load = async () => {
        setState(prev => ({ ...prev, status: prev.data ? prev.status : 'loading' }))
        const result = await callRef.current('activity.page', sessionId, { limit: undefined, cursor: null })
        if (!result || result.ok !== true) {
          setState({
            status: 'error',
            data: null,
            error: (result && result.error && result.error.message) || tRef.current.loadError,
          })
          return
        }
        setState({ status: 'ready', data: result, error: '' })
        setEvents(Array.isArray(result.events) ? result.events : [])
        setCursor(result.nextCursor || null)
      }

      /**
       * Load one older page.
       *
       * @returns {Promise<void>} resolves after the load
       */
      const loadOlder = async () => {
        if (!cursor || loadingMore) return
        setLoadingMore(true)
        const result = await callRef.current('activity.page', sessionId, { limit: undefined, cursor })
        setLoadingMore(false)
        if (!result || result.ok !== true) return
        setEvents(prev => prev.concat(Array.isArray(result.events) ? result.events : []))
        setCursor(result.nextCursor || null)
      }

      useEffect(() => {
        setEvents([])
        setCursor(null)
        void load()
        if (syncedSessions.current.has(sessionId)) return
        syncedSessions.current.add(sessionId)
        void (async () => {
          const result = await callRef.current('mapping.syncTitles')
          if (result && result.ok === true && result.enabled === true) {
            const renamed = (result.renames || []).filter(item => item.status === 'renamed').length
            if (renamed > 0) setSyncNote(`${tRef.current.synced}（${renamed}）`)
          }
        })()
        // `load` intentionally reads refs only; one run per session.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId])

      useEffect(() => {
        const subscribe = typeof props.subscribeLocale === 'function' ? props.subscribeLocale : null
        if (subscribe === null) return undefined
        return subscribe(() => setLang(props.currentLocale ? props.currentLocale() : 'zh'))
      }, [props.subscribeLocale, props.currentLocale])

      const data = state.data
      const mapping = data && data.mapping ? data.mapping : null
      const counts = (data && data.counts) || { dialogue: 0, thinking: 0, tool: 0, total: 0 }
      const visible = useMemo(() => visibleEvents(events, filters), [events, filters])
      const allHidden = visible.length === 0 && events.length > 0

      const header = h('div', { className: 'assu-header' },
        h('div', { className: 'assu-titlerow' },
          h('h2', { className: 'assu-title' }, t.title),
          mapping ? h('span', { className: 'assu-chip' }, `${t.employee}: ${mapping.name}（${mapping.roleId}）`) : null,
          data && data.title ? h('span', { className: 'assu-chip' }, `${t.sessionTitle}: ${data.title}`) : null,
          mapping ? h('span', { className: 'assu-chip' }, `${t.mappedBy}: ${({
            'recorded-session-id': t.mappedByRecorded,
            'subagent-label': t.mappedByLabel,
            'session-name': t.mappedBySessionName,
          })[mapping.mappedBy] || mapping.mappedBy}`) : null,
          h('button', {
            type: 'button',
            className: 'assu-btn assu-btn-primary',
            onClick: () => void load(),
            disabled: state.status === 'loading',
          }, state.status === 'loading' ? t.loading : t.refresh)),
        h('p', { className: 'assu-sub' }, t.subtitle),
        syncNote ? h('div', { className: 'assu-inline' }, h('span', { className: 'assu-chip' }, syncNote)) : null)

      // A mapped employee gets the filter switches and the loaded-count line;
      // a non-employee session renders the teaching page below without the
      // zero-count chrome (all-zero switches read like a broken page).
      const filtersRow = !mapping ? null : h('div', { className: 'assu-filters' },
        h('span', { className: 'assu-sub' }, `${t.filters}:`),
        ...CATEGORIES.map(category => h(FilterSwitch, {
          key: category.id,
          category,
          label: t[category.labelKey],
          count: counts[category.id] || 0,
          checked: filters[category.id] !== false,
          onToggle: id => setFilters(prev => ({ ...prev, [id]: prev[id] === false })),
        })),
        h('span', { className: 'assu-count' }, format(t.countsLine, counts)))

      let body
      if (state.status === 'loading' && !data) {
        body = h('div', { className: 'assu-empty' }, t.loading)
      } else if (state.status === 'error') {
        body = h('div', { className: 'assu-empty' },
          h('div', null, `${t.loadError}: ${state.error}`),
          h('button', { type: 'button', className: 'assu-btn', onClick: () => void load() }, t.refresh))
      } else if (!mapping) {
        const employees = (data && Array.isArray(data.employees)) ? data.employees : []
        body = h('div', { className: 'assu-empty' },
          h('div', null, t.notEmployee),
          h('div', null, t.notEmployeeHint),
          employees.length > 0
            ? h('div', { style: { marginTop: '10px', textAlign: 'left', display: 'inline-block' } },
              h('div', { className: 'assu-sub' }, `${t.notEmployeeListTitle}:`),
              h('ul', { style: { margin: '6px 0 0', paddingLeft: '4px', listStyle: 'none' } },
                ...employees.map(e => h('li', { key: e.roleId || e.employee, style: { margin: '3px 0' } },
                  h('span', { className: 'assu-chip' }, e.employee),
                  e.name && e.name !== e.employee ? h('span', { className: 'assu-sub', style: { marginLeft: '6px' } }, e.name) : null))))
            : null)
      } else if (events.length === 0) {
        body = h('div', { className: 'assu-empty' },
          h('div', null, t.empty),
          h('div', null, t.emptyHint))
      } else if (allHidden) {
        body = h('div', { className: 'assu-empty' }, t.allHidden)
      } else {
        body = h('div', { className: 'assu-stream', role: 'list', 'aria-label': t.title },
          ...visible.map(item => h(Bubble, { key: item.id, item, t })))
      }

      const sourceChips = data && data.sources
        ? h('div', { className: 'assu-inline' },
          h('span', { className: 'assu-chip' }, `${t.sourceSession}: ${data.sources.sessionLog}${data.sources.skipped ? ` (${data.sources.skipped} skipped)` : ''}`),
          h('span', { className: 'assu-chip' }, `${t.sourceStore}: ${data.sources.store ? '✓' : '—'}`),
          mapping ? h('span', { className: 'assu-count' }, format(t.pageInfo, { n: events.length })) : null,
          (data.errors || []).slice(0, 2).map((issue, index) => h('span', { key: index, className: 'assu-warn' }, `${issue.source}: ${issue.message}`)))
        : null

      return h('div', { className: 'assu-root' },
        header,
        filtersRow,
        sourceChips,
        body,
        cursor
          ? h('div', { className: 'assu-footer' },
            h('button', {
              type: 'button',
              className: 'assu-btn',
              onClick: () => void loadOlder(),
              disabled: loadingMore,
            }, loadingMore ? t.loading : t.loadOlder))
          : null)
    }

    /** Pure helpers exposed to Node tests; the browser ignores unknown exports. */
    const __test = {
      TEXT,
      CATEGORIES,
      CATEGORY_ICONS,
      categoryVisible,
      visibleEvents,
      timeLabel,
      format,
      taskStatusText,
      stripSubagentOrigin,
      showSubagentRows,
      DESCRIPTORS,
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      VIEW_ID,
      __test,
      async apply(ctx) {
        const disposeLocale = ctx.locale.register(NS, TEXT)
        ctx.effect(() => disposeLocale, 'agent-software-session-ui: dictionaries')
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.plugin = 'agent-software-session-ui'
          style.textContent = CSS
          document.head.append(style)
          return () => { style.remove() }
        }, 'agent-software-session-ui: styles')
        const t = ctx.locale.bind(NS)

        // Mount the Host namespace for this browser session (source-mode
        // markers resolve the methods Host-side).
        const mountState = { error: '' }
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          try {
            await ctx.remote.$mount({ package: 'agent-software-session-ui', descriptors: DESCRIPTORS })
          } catch (error) {
            mountState.error = String((error && error.message) || error)
            ctx.logger?.warn?.(`agent-software-session-ui: remote mount failed: ${mountState.error}`)
          }
        }
        const call = createCall(ctx, mountState)
        const subscribeLocale = callback => ctx.locale.subscribe(callback)
        const currentLocale = () => (ctx.locale.getSnapshot().active === 'zh' ? 'zh' : 'en')

        // The sidebar list predicate hides `origin: 'subagent'` rows, and the
        // virtual company's employee sessions ARE subagent sessions — so the
        // employees never rendered as rows at all. Neutralize the marker at
        // the row store (safe: `origin` is documented as navigation-filtering
        // only, "not a continuation capability"). The `sessions` service may
        // provision after this plugin runs, so attach through ctx.inject.
        const attachRowFix = target => {
          const service = target?.get?.('sessions') ?? target?.sessions
          if (service === undefined || service === null || service.list === undefined) return () => {}
          return target.effect(() => showSubagentRows(service.list), 'agent-software-session-ui: show subagent rows')
        }
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sessions'], child => attachRowFix(child))
        } else {
          ctx.effect(() => attachRowFix(ctx), 'agent-software-session-ui: show subagent rows (direct)')
        }

        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: VIEW_ID,
          order: 20,
          locale: NS,
          label: () => t('view'),
          inject: (sessionId) => ({ sessionId, call, subscribeLocale, currentLocale, lang: currentLocale() }),
        }, EmployeeActivityView)), 'agent-software-session-ui: conversation.view')
      },
    }
  },
})
