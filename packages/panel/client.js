/**
 * client.js — the 虚拟公司 panel's browser half.
 *
 * Loaded by DSH's client module loader (`window.__ModuleLoader__`), so it is a
 * single self-contained file: no relative imports, no build step. React comes
 * from the browser module table.
 *
 * It mounts the `agentSoftware` Remote namespace from the Host half (the Host
 * resolves these descriptors through its source-mode fallback), registers one
 * sidebar entry and the `main` panel keyed by `agent-software`, and renders the
 * overview/clock/roles/computers/tools/settings/developer pages.
 *
 * The pure form-model functions at the bottom are re-exported as `__test` so
 * Node tests can exercise the same code the browser runs.
 */
window.__ModuleLoader__.load({
  id: 'agent-software-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React

    /** Client locale namespace. */
    const NS = 'agent-software-panel'
    /** Sidebar id and `main` cell key. */
    const PANEL_ID = 'agent-software'
    /** Host Remote namespace. */
    const REMOTE_NAMESPACE = 'agentSoftware'
    /** Word dangerous Host actions require. */
    const CONFIRM_WORD = 'CONFIRM'

    // ---------------------------------------------------------------------
    // Static dictionaries (page chrome; field labels arrive from the Host)
    // ---------------------------------------------------------------------
    const TEXT = {
      zh: {
        panel: '虚拟公司',
        overview: '总览',
        clock: '时钟',
        roles: '角色',
        computers: '电脑',
        tools: '工具',
        settings: '设置',
        dev: '开发者',
        hide: '隐藏此页',
        showAll: '全部显示',
        refresh: '刷新',
        health: '健康检查',
        export: '导出脱敏配置',
        loading: '正在读取公司状态…',
        unavailable: '不可用',
        notInstalled: '插件未安装或未启用',
        noRoles: '还没有角色。先让主会话招聘一个角色。',
        services: '服务',
        config: '配置',
        sourceSettings: 'DSH 设置（实时）',
        sourceConfig: '插件 Config（保存后重启插件）',
        revision: '修订',
        save: '保存全部变更',
        saved: '已保存',
        saving: '保存中…',
        savedField: '已保存',
        reset: '恢复默认',
        resetConfirm: '再点一次确认恢复默认',
        conflict: '这个配置已在别处修改。',
        conflictHint: '覆盖会用你的值重写最新版本；放弃会重新读取并丢掉你的草稿。',
        overwrite: '覆盖',
        discard: '放弃我的修改',
        externalChange: '这个配置在别处变了，但你还有未保存的修改。',
        reload: '重新读取',
        secretSet: '已设置',
        secretUnset: '未设置',
        secretClear: '清除',
        secretPlaceholder: '已设置（留空表示不改动）',
        secretEmpty: '未设置',
        rawHint: '表单模型没有拆分这个值，这里用原始 JSON 编辑；字段不会被隐藏。',
        invalidJson: '不是合法 JSON',
        invalidNumber: '需要数字',
        invalidRegex: '第 {line} 行不是合法正则：{message}',
        required: '必填',
        hideDev: '开发者页只在 devMode 打开时出现。',
        devRequired: '开发者模式未开启。',
        devWarning: '危险操作：Host 会校验 devMode 与确认词，并写入审计日志；导入与重置前会先导出完整数据备份。',
        confirmWord: '确认词',
        confirmHint: '输入 CONFIRM（全大写）后按钮才可用。',
        tickForce: '强制 tick',
        tickForceHint: '立即按真实流逝推进一次模拟时钟。',
        importTitle: '原始 JSON 导入',
        importFile: '目标文件',
        importJson: 'JSON 内容',
        preview: '预览 diff',
        previewTitle: '导入预览',
        applyImport: '确认导入',
        backup: '备份',
        resetTitle: '清空运行时数据',
        resetTarget: '目标',
        roleId: '角色 id',
        runReset: '执行重置',
        logTail: '日志 tail',
        loadLog: '读取日志',
        rawTitle: '原始 panel() JSON',
        env: '环境',
        contract: '契约',
        unknownKinds: '表单不认识的 schema 类型',
        autoPages: '自动设置页',
        timeline: '事件时间线',
        audit: '审计日志',
        none: '（空）',
        visibility: '页面可见性',
        visibilityHint: '取消勾选即隐藏该页；设置页与开发者页不可隐藏。',
        devMode: '开发者模式',
        devModeHint: '打开后出现开发者页，并允许 Host 的 dev() 操作。',
        ownConfig: '面板自身配置',
        allConfigs: '全部配置命名空间',
        goPage: '前往',
        templates: '模板',
        dataDir: '数据目录',
        budget: '每日预算',
        unread: '未读',
        awaiting: '待回复',
        timers: '定时器',
        backends: '后端',
        instances: '实例',
        groups: '群组',
        todos: '待办',
        notes: '笔记',
        reminders: '提醒',
        checkOk: '正常',
        checkWarn: '警告',
        checkFail: '失败',
        noData: '暂无数据',
        tasks: '任务',
        tasksDelivered: '已交付',
        tasksStale: '超时未收口',
        tasksOpen: '进行中',
        tasksDone: '已完成',
        tasksFailed: '失败',
        tasksNone: '还没有任务',
        tasksStaleHint: '超时任务不计入已交付',
        companyDay: '虚拟第 %s 天',
        companyAge: '公司第 %s 天',
        loadMore: '加载更多',
        doneTask: '已完成',
        openTask: '未完成',
        emailOutbox: '已发送',
        emailInbound: '已接收',
        emailBoxes: '收件箱文件',
        skillCount: '技能数',
        skillMax: '技能上限',
        memoryTotal: '记忆总数',
        memoryExportDir: '导出目录',
        hrActive: '在职',
        hrRetired: '已离职',
        hrRoster: '花名册',
        errorTitle: '操作失败',
        retry: '重试',
        pageHidden: '这一页被隐藏了。',
        showPage: '显示这一页',
        confirmAgain: '确认执行',
        cancel: '取消',
        settingsSection: '虚拟公司设置',
        escapeHatch: '面板设置（逃生舱）',
        escapeHatchHint: '这里不经过面板自己的 Remote：即使虚拟公司面板打不开，也能改页面可见性和开发者模式。主面板的「设置」页是同一个值的另一个入口。',
        escapeSaved: '已保存',
        escapeFailed: '保存失败',
        escapeLoading: '正在读取面板设置…',
        employees: '员工',
        online: '在岗',
        working: '工作中',
        resting: '休息中',
        offline: '离岗',
        retired: '已退休',
        idle: '空闲',
        roster: '员工花名册',
        rosterHint: '角色 id、模板、状态、当前任务、关联电脑、笔记与待办数量；展开可看详情与期刊摘要。',
        template: '模板',
        currentTask: '当前任务',
        lastActivity: '最近活动',
        computer: '关联电脑',
        computerNone: '未创建',
        roleDetail: '角色详情',
        group: '组',
        admitted: '已进组',
        notAdmitted: '未进组',
        disabledRole: '已禁用',
        ungrouped: '未分组',
        showAllEmployees: '显示全部员工（含未进组/禁用）',
        onlyAdmitted: '只看已进组',
        customer: '客户窗口',
        customerEmpty: '还没有员工联系你。员工调用 talk_to_client 后会出现在这里。',
        customerSelect: '选择左侧员工查看对话',
        customerReply: '回复内容',
        customerSend: '发送回复',
        customerNoOpen: '该员工当前没有等待回复的请求',
        customerLoadFailed: '加载客户消息失败',
        customerTarget: '客户寻址',
        customerTargetReply: '回复当前对话',
        customerModeTalk: 'Talk（口头）',
        customerModeEmail: 'Email（邮件）',
        customerSendClient: '发送',
        customerEnd: 'End chat',
        customerBusy: '客户正在和另一位员工 live talk；先 End chat',
        customerNoTargets: '没有可寻址的已进组员工',
        editRole: '编辑角色（开发者）',
        saveRole: '保存角色',
        roleName: '名字',
        roleTitle: '岗位',
        rolePrompt: '提示词（systemPromptExtra）',
        roleAdmission: '进组状态',
        roleSaved: '已保存',
        roleSaveFailed: '保存失败',
        model: '模型',
        skills: '技能',
        context: '日终摘要',
        wakeCount: '唤醒次数',
        createdAt: '入职时间',
        expand: '展开',
        collapse: '收起',
        journalTitle: '期刊',
        journalSummary: '期刊摘要',
        journalEmpty: '还没有期刊记录',
        journalNotLoaded: '期刊未加载',
        recentNotes: '最近笔记',
        recentTodos: '最近待办',
        notesEmpty: '没有笔记',
        notesNotLoaded: '笔记未加载',
        todosEmpty: '没有待办',
        notesBrowser: '公司笔记',
        notesBrowserHint: '按角色列出最近笔记（标题 / 更新时间 / 摘要）；点开某条才读取正文。',
        selectRole: '选择角色',
        noteSummary: '摘要',
        updatedAt: '更新时间',
        openNote: '展开全文',
        closeNote: '收起全文',
        loadingNote: '正在读取笔记…',
        noteLoadFailed: '笔记读取失败',
        noEmployees: '还没有员工。先招聘一个角色。',
        noComputers: '还没有角色电脑。',
        mode: '模式',
        availability: '可用性',
        boundRoles: '绑定角色',
        lastProbe: '最近探测',
        installed: '已安装',
        notInstalledShort: '未安装',
        provisioned: '运行中',
        degraded: '后端不可用',
        notCreated: '未创建',
        stopped: '已停止',
        recorded: '记录值（未核实）',
        stale: '状态异常',
        modeHost: '本机',
        modeContainer: '容器',
        modeVm: '虚拟机',
        modeCustom: '自定义',
        companyActivity: '公司动态',
        activityHint: '角色上下班、招聘、任务、消息与期刊的最近记录。',
        filterAll: '全部',
        filterShift: '上下班',
        filterHire: '招聘',
        filterTask: '任务',
        filterMessage: '消息',
        filterJournal: '期刊',
        noActivity: '还没有公司动态。',
        activityNotLoaded: '动态来源未加载',
        eventShiftStart: '上班',
        eventShiftEnd: '下班',
        eventHire: '招聘',
        eventTask: '任务',
        eventMessage: '消息',
        eventJournal: '期刊',
        allCompany: '（全员）',
        notesTotal: '笔记总数',
        todosTotal: '待办总数',
        latestActivity: '最近动态',
        computersAvailable: '可用',
        computersMissing: '未安装',
        loadFailed: '读取失败',
        notLoaded: '未加载',
      },
      en: {
        panel: 'Virtual company',
        overview: 'Overview',
        clock: 'Clock',
        roles: 'Roles',
        computers: 'Computers',
        tools: 'Tools',
        settings: 'Settings',
        dev: 'Developer',
        hide: 'Hide this page',
        showAll: 'Show all',
        refresh: 'Refresh',
        health: 'Health check',
        export: 'Export redacted config',
        loading: 'Reading company state…',
        unavailable: 'Unavailable',
        notInstalled: 'Plugin is not installed or not enabled',
        noRoles: 'No roles yet. Hire one from the main session first.',
        services: 'Services',
        config: 'Configuration',
        sourceSettings: 'DSH settings (live)',
        sourceConfig: 'Plugin Config (plugin restarts on save)',
        revision: 'Revision',
        save: 'Save all changes',
        saved: 'Saved',
        saving: 'Saving…',
        savedField: 'Saved',
        reset: 'Reset to defaults',
        resetConfirm: 'Click again to reset to defaults',
        conflict: 'This configuration changed elsewhere.',
        conflictHint: 'Overwrite rewrites the newest version with your values; discard reloads and drops your draft.',
        overwrite: 'Overwrite',
        discard: 'Discard my changes',
        externalChange: 'This configuration changed elsewhere, and you have unsaved edits.',
        reload: 'Reload',
        secretSet: 'Set',
        secretUnset: 'Not set',
        secretClear: 'Clear',
        secretPlaceholder: 'Set (leave blank to keep)',
        secretEmpty: 'Not set',
        rawHint: 'The form model does not flatten this value, so it is edited as raw JSON; no field is hidden.',
        invalidJson: 'Not valid JSON',
        invalidNumber: 'A number is required',
        invalidRegex: 'Line {line} is not a valid regular expression: {message}',
        required: 'Required',
        hideDev: 'The developer page exists only while devMode is on.',
        devRequired: 'Developer mode is off.',
        devWarning: 'Dangerous: the Host checks devMode and the confirmation word and writes an audit record; imports and resets export a full data backup first.',
        confirmWord: 'Confirmation word',
        confirmHint: 'Type CONFIRM (upper case) to enable the button.',
        tickForce: 'Force a tick',
        tickForceHint: 'Advance the simulated clock once by real elapsed time.',
        importTitle: 'Raw JSON import',
        importFile: 'Target file',
        importJson: 'JSON content',
        preview: 'Preview diff',
        previewTitle: 'Import preview',
        applyImport: 'Apply import',
        backup: 'Backup',
        resetTitle: 'Clear runtime data',
        resetTarget: 'Target',
        roleId: 'Role id',
        runReset: 'Run reset',
        logTail: 'Log tail',
        loadLog: 'Read log',
        rawTitle: 'Raw panel() JSON',
        env: 'Environment',
        contract: 'Contracts',
        unknownKinds: 'Schema kinds the form does not know',
        autoPages: 'Automatic settings pages',
        timeline: 'Event timeline',
        audit: 'Audit log',
        none: '(empty)',
        visibility: 'Page visibility',
        visibilityHint: 'Uncheck a page to hide it; the settings and developer pages cannot be hidden.',
        devMode: 'Developer mode',
        devModeHint: 'Reveals the developer page and allows the Host dev() operations.',
        ownConfig: 'Panel configuration',
        allConfigs: 'All configuration namespaces',
        goPage: 'Go',
        templates: 'Templates',
        dataDir: 'Data directory',
        budget: 'Daily budget',
        unread: 'Unread',
        awaiting: 'Awaiting reply',
        timers: 'Timers',
        backends: 'Backends',
        instances: 'Instances',
        groups: 'Groups',
        todos: 'Todos',
        notes: 'Notes',
        reminders: 'Reminders',
        checkOk: 'OK',
        checkWarn: 'Warning',
        checkFail: 'Failed',
        noData: 'No data',
        tasks: 'Tasks',
        tasksDelivered: 'Delivered',
        tasksStale: 'Timed out',
        tasksOpen: 'In progress',
        tasksDone: 'Done',
        tasksFailed: 'Failed',
        tasksNone: 'No tasks yet',
        tasksStaleHint: 'Timed-out tasks are not counted as delivered',
        companyDay: 'Virtual day %s',
        companyAge: 'Company day %s',
        loadMore: 'Load more',
        doneTask: 'Done',
        openTask: 'Open',
        emailOutbox: 'Sent',
        emailInbound: 'Received',
        emailBoxes: 'Inbox files',
        skillCount: 'Skills',
        skillMax: 'Skill limit',
        memoryTotal: 'Memories',
        memoryExportDir: 'Export dir',
        hrActive: 'Active',
        hrRetired: 'Retired',
        hrRoster: 'Roster',
        errorTitle: 'Action failed',
        retry: 'Retry',
        pageHidden: 'This page is hidden.',
        showPage: 'Show this page',
        confirmAgain: 'Confirm',
        cancel: 'Cancel',
        settingsSection: 'Virtual company settings',
        escapeHatch: 'Panel settings (escape hatch)',
        escapeHatchHint: 'This page does not use the panel\'s own Remote: visibility and developer mode stay editable even when the panel page is broken. The panel\'s Settings page edits the same values.',
        escapeSaved: 'Saved',
        escapeFailed: 'Save failed',
        escapeLoading: 'Reading panel settings…',
        employees: 'Employees',
        online: 'Online',
        working: 'Working',
        resting: 'Resting',
        offline: 'Offline',
        retired: 'Retired',
        idle: 'Idle',
        roster: 'Employee roster',
        rosterHint: 'Role id, template, state, current task, attached computer, note and todo counts; expand for details and the journal summary.',
        template: 'Template',
        currentTask: 'Current task',
        lastActivity: 'Last activity',
        computer: 'Computer',
        computerNone: 'Not created',
        roleDetail: 'Role detail',
        group: 'Group',
        admitted: 'Admitted',
        notAdmitted: 'Not admitted',
        disabledRole: 'Disabled',
        ungrouped: 'Ungrouped',
        showAllEmployees: 'Show all employees (out/disabled)',
        onlyAdmitted: 'Admitted only',
        customer: 'Customer window',
        customerEmpty: 'No employee has contacted you yet. Calls to talk_to_client appear here.',
        customerSelect: 'Pick an employee on the left',
        customerReply: 'Reply',
        customerSend: 'Send reply',
        customerNoOpen: 'No open request for this employee',
        customerLoadFailed: 'Failed to load customer messages',
        customerTarget: 'Client target',
        customerTargetReply: 'Reply to current conversation',
        customerModeTalk: 'Talk',
        customerModeEmail: 'Email',
        customerSendClient: 'Send',
        customerEnd: 'End chat',
        customerBusy: 'The client is in a live talk with another employee; End chat first',
        customerNoTargets: 'No admitted employee to address',
        editRole: 'Edit role (dev)',
        saveRole: 'Save role',
        roleName: 'Name',
        roleTitle: 'Title',
        rolePrompt: 'Prompt (systemPromptExtra)',
        roleAdmission: 'Admission',
        roleSaved: 'Saved',
        roleSaveFailed: 'Save failed',
        model: 'Model',
        skills: 'Skills',
        context: 'Daily summary',
        wakeCount: 'Wakes',
        createdAt: 'Hired at',
        expand: 'Expand',
        collapse: 'Collapse',
        journalTitle: 'Journal',
        journalSummary: 'Journal summary',
        journalEmpty: 'No journal entries yet',
        journalNotLoaded: 'Journal not loaded',
        recentNotes: 'Recent notes',
        recentTodos: 'Recent todos',
        notesEmpty: 'No notes',
        notesNotLoaded: 'Notes not loaded',
        todosEmpty: 'No todos',
        notesBrowser: 'Company notes',
        notesBrowserHint: 'Recent notes by role (title / updated / summary); the body is read only when you open one.',
        selectRole: 'Select role',
        noteSummary: 'Summary',
        updatedAt: 'Updated',
        openNote: 'Open full text',
        closeNote: 'Collapse full text',
        loadingNote: 'Reading note…',
        noteLoadFailed: 'Could not read note',
        noEmployees: 'No employees yet. Hire a role first.',
        noComputers: 'No role computers yet.',
        mode: 'Mode',
        availability: 'Availability',
        boundRoles: 'Bound roles',
        lastProbe: 'Last probe',
        installed: 'Installed',
        notInstalledShort: 'Not installed',
        provisioned: 'Running',
        degraded: 'Backend unavailable',
        notCreated: 'Not created',
        stopped: 'Stopped',
        recorded: 'Recorded (unverified)',
        stale: 'Stale',
        modeHost: 'Host',
        modeContainer: 'Container',
        modeVm: 'VM',
        modeCustom: 'Custom',
        companyActivity: 'Company activity',
        activityHint: 'Latest shift, hire, task, message and journal records.',
        filterAll: 'All',
        filterShift: 'Shifts',
        filterHire: 'Hires',
        filterTask: 'Tasks',
        filterMessage: 'Messages',
        filterJournal: 'Journal',
        noActivity: 'No company activity yet.',
        activityNotLoaded: 'Activity sources are not loaded',
        eventShiftStart: 'Shift start',
        eventShiftEnd: 'Shift end',
        eventHire: 'Hire',
        eventTask: 'Task',
        eventMessage: 'Message',
        eventJournal: 'Journal',
        allCompany: '(company)',
        notesTotal: 'Total notes',
        todosTotal: 'Total todos',
        latestActivity: 'Latest activity',
        computersAvailable: 'Available',
        computersMissing: 'Missing',
        loadFailed: 'Load failed',
        notLoaded: 'Not loaded',
      },
    }

    // ---------------------------------------------------------------------
    // Styles
    // ---------------------------------------------------------------------
    const CSS = `
      .asp-root { display:flex; flex-direction:column; gap:16px; width:100%; box-sizing:border-box; padding:24px 28px 48px; max-width:1180px; margin:0 auto; color:var(--dsw-alias-label-primary); }
      /* Main panel shell: bounded column with a fixed header/tab bar and one
         scrollable content pane. The parent main slot clips overflow, so the
         shell must establish its own height and hand the rest to .asp-scroll. */
      .asp-shell { display:flex; flex-direction:column; width:100%; height:100%; min-height:0; max-height:100%; overflow:hidden; color:var(--dsw-alias-label-primary); }
      .asp-top { flex:0 0 auto; display:flex; flex-direction:column; gap:12px; width:100%; max-width:1180px; margin:0 auto; box-sizing:border-box; padding:24px 28px 0; background:var(--dsw-alias-bg-base); }
      .asp-scroll { flex:1 1 auto; min-height:0; overflow-y:auto; overflow-x:hidden; padding:16px 28px 48px; box-sizing:border-box; scrollbar-gutter:stable; scrollbar-width:thin; scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent; overscroll-behavior:contain; }
      .asp-scroll::-webkit-scrollbar { width:10px; height:10px; }
      .asp-scroll::-webkit-scrollbar-track { background:transparent; }
      .asp-scroll::-webkit-scrollbar-thumb { background:var(--dsw-alias-scrollbar-bg-l2); border-radius:999px; border:2px solid transparent; background-clip:content-box; }
      .asp-scroll::-webkit-scrollbar-thumb:hover { background:var(--dsw-alias-scrollbar-hover-l2); background-clip:content-box; }
      .asp-pagebody { display:flex; flex-direction:column; gap:16px; width:100%; max-width:1124px; margin:0 auto; box-sizing:border-box; }
      .asp-header { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
      .asp-title { margin:0; font-size:20px; font-weight:650; letter-spacing:-.01em; }
      .asp-sub { margin:4px 0 0; color:var(--dsw-alias-label-secondary); font-size:12.5px; line-height:1.6; }
      .asp-tabs { display:flex; gap:2px; flex-wrap:wrap; border-bottom:1px solid var(--dsw-alias-border-l1); padding-bottom:0; }
      .asp-tab { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; padding:8px 12px 9px; cursor:pointer; border-bottom:2px solid transparent; border-radius:6px 6px 0 0; }
      .asp-tab:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
      .asp-tab[data-active="true"] { color:var(--dsw-alias-label-primary); border-bottom-color:var(--dsw-alias-brand-primary); font-weight:600; }
      .asp-page { display:flex; flex-direction:column; gap:16px; }
      .asp-pagehead { display:flex; align-items:center; justify-content:space-between; gap:12px; }
      .asp-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:12px; }
      .asp-card { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); border-radius:12px; padding:16px; display:flex; flex-direction:column; gap:12px; min-width:0; }
      .asp-cardhead { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; }
      .asp-cardtitle { margin:0; font-size:14px; font-weight:600; }
      .asp-cardsub { margin:2px 0 0; color:var(--dsw-alias-label-tertiary); font-size:11.5px; }
      .asp-stat { display:flex; flex-direction:column; gap:2px; }
      .asp-statlabel { color:var(--dsw-alias-label-secondary); font-size:11.5px; }
      .asp-statvalue { font-size:18px; font-weight:650; font-variant-numeric:tabular-nums; }
      .asp-statvalue.small { font-size:14px; font-weight:600; }
      .asp-row { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:7px 0; border-bottom:1px solid var(--dsw-alias-border-l1); font-size:12.5px; }
      .asp-row:last-child { border-bottom:0; }
      .asp-muted { color:var(--dsw-alias-label-secondary); }
      .asp-small { font-size:11.5px; }
      .asp-mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11.5px; }
      .asp-code { white-space:pre-wrap; word-break:break-word; background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:10px; max-height:320px; overflow:auto; margin:0; }
      .asp-btn { appearance:none; font:inherit; font-size:12px; line-height:1; padding:7px 11px; border-radius:7px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); cursor:pointer; white-space:nowrap; }
      .asp-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
      .asp-btn:disabled { opacity:.45; cursor:not-allowed; }
      .asp-btn.primary { background:var(--dsw-alias-button-primary-fill); border-color:transparent; color:var(--dsw-alias-label-primary-foreground); }
      .asp-btn.primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); }
      .asp-btn.danger { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-state-error-primary); }
      .asp-btn.danger:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover-danger); }
      .asp-btn.ghost { border-color:transparent; background:transparent; color:var(--dsw-alias-label-secondary); }
      .asp-field { display:flex; flex-direction:column; gap:4px; min-width:0; }
      .asp-fieldhead { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
      .asp-label { font-size:12px; font-weight:600; }
      .asp-desc { font-size:11.5px; line-height:1.55; color:var(--dsw-alias-label-secondary); }
      .asp-input, .asp-select, .asp-textarea { width:100%; box-sizing:border-box; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); padding:7px 9px; font:inherit; font-size:12.5px; outline:none; }
      .asp-textarea { min-height:64px; resize:vertical; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11.5px; line-height:1.5; }
      .asp-input:focus, .asp-select:focus, .asp-textarea:focus { border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); }
      .asp-input[aria-invalid="true"], .asp-textarea[aria-invalid="true"] { border-color:var(--dsw-alias-state-error-primary); }
      .asp-switch { display:inline-flex; align-items:center; gap:7px; border:0; background:transparent; padding:0; color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; cursor:pointer; }
      .asp-switchtrack { width:30px; height:17px; border-radius:999px; background:var(--dsw-alias-bg-layer-3); border:1px solid var(--dsw-alias-border-l2); position:relative; transition:background .12s ease; }
      .asp-switch[aria-checked="true"] .asp-switchtrack { background:var(--dsw-alias-brand-primary); border-color:transparent; }
      .asp-switchknob { position:absolute; top:2px; left:2px; width:11px; height:11px; border-radius:50%; background:var(--dsw-alias-bg-base); transition:transform .12s ease; }
      .asp-switch[aria-checked="true"] .asp-switchknob { transform:translateX(13px); }
      .asp-pill { display:inline-flex; align-items:center; gap:4px; padding:2px 7px; border-radius:999px; font-size:10.5px; line-height:1.4; border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); white-space:nowrap; }
      .asp-pill.ok { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent); }
      .asp-pill.warn { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent); }
      .asp-pill.fail { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); }
      .asp-banner { display:flex; align-items:center; justify-content:space-between; gap:12px; border-radius:9px; padding:9px 12px; font-size:12px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); }
      .asp-banner.warn { border-color:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-state-warn-label); }
      .asp-banner.error { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
      .asp-banner.ok { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
      .asp-banneractions { display:flex; gap:8px; flex-shrink:0; }
      .asp-empty { color:var(--dsw-alias-label-tertiary); font-size:12px; padding:10px 0; }
      .asp-table { width:100%; border-collapse:collapse; font-size:12px; }
      .asp-table th { text-align:left; font-weight:600; color:var(--dsw-alias-label-secondary); font-size:11px; padding:4px 8px 4px 0; border-bottom:1px solid var(--dsw-alias-border-l1); }
      .asp-table td { padding:5px 8px 5px 0; border-bottom:1px solid var(--dsw-alias-border-l1); vertical-align:top; }
      .asp-table tr:last-child td { border-bottom:0; }
      .asp-details { border:1px solid var(--dsw-alias-border-l1); border-radius:9px; padding:8px 12px; background:var(--dsw-alias-bg-layer-1); }
      .asp-details > summary { cursor:pointer; font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
      .asp-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:12px; }
      .asp-fields .wide { grid-column:1/-1; }
      .asp-hint { font-size:11.5px; color:var(--dsw-alias-label-tertiary); }
      .asp-err { font-size:11px; color:var(--dsw-alias-state-error-primary); }
      .asp-check { display:flex; align-items:center; gap:7px; font-size:12px; padding:3px 0; }
      .asp-devbox { border:1px solid var(--dsw-alias-state-error-primary); border-radius:10px; padding:12px; display:flex; flex-direction:column; gap:10px; }
      .asp-spacer { flex:1; }
      .asp-inline { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .asp-devpage section { display:flex; flex-direction:column; gap:10px; }
      /* Company information: roster, computers, notes, activity. */
      .asp-roster { display:flex; flex-direction:column; gap:10px; }
      .asp-rostercard { border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); border-radius:11px; overflow:hidden; }
      .asp-rosterhead { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; padding:12px 14px; flex-wrap:wrap; }
      .asp-rostername { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; }
      .asp-rostertitle { margin:0; font-size:13.5px; font-weight:650; }
      .asp-roleid { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11px; color:var(--dsw-alias-label-tertiary); }
      .asp-rosterbody { display:flex; flex-wrap:wrap; gap:8px 18px; padding:0 14px 12px; font-size:12px; }
      .asp-rosterbody > span { display:inline-flex; align-items:center; gap:5px; min-width:0; }
      .asp-stateline { color:var(--dsw-alias-label-secondary); font-size:11.5px; }
      .asp-detailbody { border-top:1px solid var(--dsw-alias-border-l1); padding:12px 14px; background:var(--dsw-alias-bg-layer-2); display:flex; flex-direction:column; gap:12px; }
      .asp-kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:8px 16px; font-size:12px; }
      .asp-kv > div { display:flex; flex-direction:column; gap:2px; min-width:0; }
      .asp-kv dt { color:var(--dsw-alias-label-tertiary); font-size:10.5px; }
      .asp-kv dd { margin:0; word-break:break-word; }
      .asp-sublist { display:flex; flex-direction:column; gap:5px; }
      .asp-sublistitem { display:flex; align-items:baseline; justify-content:space-between; gap:10px; font-size:11.5px; padding:4px 0; border-bottom:1px dashed var(--dsw-alias-border-l1); }
      .asp-sublistitem:last-child { border-bottom:0; }
      .asp-tag { display:inline-flex; align-items:center; padding:1px 6px; border-radius:5px; background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-secondary); font-size:10.5px; }
      .asp-filters { display:flex; gap:6px; flex-wrap:wrap; }
      .asp-filter { appearance:none; font:inherit; font-size:11.5px; padding:4px 9px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
      .asp-filter[data-active="true"] { background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l2); font-weight:600; }
      .asp-activity { display:flex; flex-direction:column; gap:2px; max-height:340px; overflow-y:auto; scrollbar-width:thin; }
      .asp-activityrow { display:grid; grid-template-columns:118px 68px 1fr; gap:8px; padding:6px 0; border-bottom:1px solid var(--dsw-alias-border-l1); font-size:12px; align-items:baseline; }
      .asp-activityrow:last-child { border-bottom:0; }
      .asp-activitytime { color:var(--dsw-alias-label-tertiary); font-size:10.5px; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
      .asp-activityrole { color:var(--dsw-alias-label-secondary); font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .asp-activitytext { min-width:0; word-break:break-word; }
      .asp-notelist { display:flex; flex-direction:column; gap:8px; }
      .asp-noteitem { border:1px solid var(--dsw-alias-border-l1); border-radius:9px; background:var(--dsw-alias-bg-layer-2); overflow:hidden; }
      .asp-notehead { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; padding:9px 11px; }
      .asp-notetitle { font-size:12.5px; font-weight:600; }
      .asp-notesummary { margin-top:3px; color:var(--dsw-alias-label-secondary); font-size:11.5px; line-height:1.55; }
      .asp-notebody { border-top:1px solid var(--dsw-alias-border-l1); padding:10px 11px; }
      .asp-notebody pre { white-space:pre-wrap; word-break:break-word; margin:0; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11.5px; line-height:1.6; }
      .asp-backendgrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:10px; align-items:start; }
      .asp-backend { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); padding:10px 12px; display:flex; flex-direction:column; gap:6px; }
      .asp-backendhead { display:flex; align-items:center; justify-content:space-between; gap:8px; }
      .asp-backendname { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; font-weight:650; }
      .asp-backenddetail { color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.5; word-break:break-word; }
      .asp-muteditem { color:var(--dsw-alias-label-tertiary); font-size:11px; }
      .asp-inlinewrap { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
      .asp-noteshead { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
      @media (max-width:720px) { .asp-root { padding:16px; } .asp-top { padding:16px 16px 0; } .asp-scroll { padding:12px 16px 32px; } .asp-pagebody { max-width:none; } .asp-activityrow { grid-template-columns:96px 56px 1fr; } }
    `

    // ---------------------------------------------------------------------
    // Form model — schema envelope -> fields -> draft values -> write ops
    // ---------------------------------------------------------------------

    /**
     * Resolve one schema-envelope reference.
     *
     * @param {object} json schema envelope
     * @param {unknown} node numeric ref or inline node
     * @returns {object|undefined} resolved node
     */
    function resolveNode(json, node) {
      if (typeof node === 'number') return json && json.refs ? json.refs[node] : undefined
      return node !== null && typeof node === 'object' ? node : undefined
    }

    /**
     * @param {object} json schema envelope
     * @returns {object|undefined} root node
     */
    function rootNode(json) {
      return resolveNode(json, json && json.uid)
    }

    /**
     * @param {object|undefined} node schema node
     * @returns {boolean} whether the node is a secret
     */
    function isSecretNode(node) {
      return !!node && node.meta && node.meta.role === 'secret'
    }

    /**
     * Classify one node into a control kind.
     *
     * @param {object} json schema envelope
     * @param {object} node resolved node
     * @returns {'string'|'multiline'|'number'|'boolean'|'enum'|'stringList'|'raw'|'secret'} kind
     */
    function fieldKind(json, node) {
      if (!node) return 'raw'
      if (isSecretNode(node)) return 'secret'
      if (node.type === 'string') return node.meta && node.meta.format === 'multiline' ? 'multiline' : 'string'
      if (node.type === 'number') return 'number'
      if (node.type === 'boolean') return 'boolean'
      if (node.type === 'const') return 'enum'
      if (node.type === 'union') {
        const children = (node.list || []).map(child => resolveNode(json, child))
        return children.length > 0 && children.every(child => child && child.type === 'const') ? 'enum' : 'raw'
      }
      if (node.type === 'array') {
        const inner = resolveNode(json, node.inner)
        return inner && inner.type === 'string' && !isSecretNode(inner) ? 'stringList' : 'raw'
      }
      return 'raw'
    }

    /**
     * Flatten a schema envelope into rendered fields. Plain objects are
     * recursed; every other subtree becomes exactly one control (raw when the
     * model cannot flatten it), so no field can disappear.
     *
     * @param {object} json schema envelope
     * @param {object} [node] starting node
     * @param {string[]} [prefix] path prefix
     * @param {Array<object>} [out] accumulator
     * @returns {Array<{ path: string[], key: string, top: string, node: object, kind: string }>} fields
     */
    function fieldsOf(json, node, prefix, out) {
      const list = out || []
      const path = prefix || []
      const current = resolveNode(json, node === undefined ? rootNode(json) : node)
      if (current === undefined) return list
      if (current.type === 'object' && !isSecretNode(current)) {
        const dict = current.dict || {}
        for (const key of Object.keys(dict)) fieldsOf(json, dict[key], path.concat(key), list)
        return list
      }
      list.push({ path, key: path[path.length - 1] || '', top: path[0] || '', node: current, kind: fieldKind(json, current) })
      return list
    }

    /**
     * Enumerate enum options for a union-of-consts or const node.
     *
     * @param {object} json schema envelope
     * @param {object} node resolved node
     * @returns {Array<{ value: string, label: string }>} options
     */
    function enumOptions(json, node) {
      if (!node) return []
      if (node.type === 'const') return [{ value: node.value, label: String(node.value) }]
      const options = []
      for (const child of (node.list || []).map(entry => resolveNode(json, entry))) {
        if (child && child.type === 'const') options.push({ value: child.value, label: String(child.value) })
      }
      return options
    }

    /**
     * Read one path out of a JSON value.
     *
     * @param {unknown} value container
     * @param {string[]} path path
     * @returns {unknown} value at path
     */
    function readPath(value, path) {
      let current = value
      for (const key of path) {
        if (current === null || typeof current !== 'object') return undefined
        current = current[key]
      }
      return current
    }

    /**
     * @param {string[]} path path
     * @returns {string} stable map key
     */
    function pathKey(path) {
      return path.join('\u0000')
    }

    /**
     * Bracket segments for a readable path.
     *
     * @param {string[]} path path
     * @returns {string} display path
     */
    function pathLabel(path) {
      return path.join('.')
    }

    /**
     * Whether a list field should validate each line as a regular expression.
     *
     * @param {object} field field
     * @param {string} [description] human description
     * @returns {boolean} regex list
     */
    function isRegexField(field, description) {
      const text = `${field.key} ${description || ''}`
      return /regex|pattern|正则/i.test(text)
    }

    /**
     * Validate every non-empty line of a regex list.
     *
     * @param {string[]} lines lines
     * @returns {{ ok: boolean, line?: number, message?: string }} validation
     */
    function validateRegexLines(lines) {
      for (let index = 0; index < lines.length; index += 1) {
        try {
          // eslint-disable-next-line no-new
          new RegExp(lines[index])
        } catch (error) {
          return { ok: false, line: index + 1, message: String((error && error.message) || error) }
        }
      }
      return { ok: true }
    }

    /**
     * Seed a draft map from a namespace view.
     *
     * @param {object} view namespace view
     * @param {Array<object>} fields rendered fields
     * @returns {Record<string, unknown>} draft values keyed by path
     */
    function initialDraft(view, fields) {
      const draft = {}
      for (const field of fields) {
        const value = readPath(view.value, field.path)
        draft[pathKey(field.path)] = draftFor(field, value)
      }
      return draft
    }

    /**
     * Convert a live value into its input representation.
     *
     * @param {object} field field
     * @param {unknown} value live value
     * @returns {unknown} draft value
     */
    function draftFor(field, value) {
      switch (field.kind) {
        case 'number':
          return value === undefined || value === null ? '' : String(value)
        case 'boolean':
          return value === true
        case 'stringList':
          return Array.isArray(value) ? value.slice() : []
        case 'secret':
          return ''
        case 'raw':
          return value === undefined ? '' : JSON.stringify(value, null, 2)
        case 'enum':
          return value === undefined || value === null ? '' : String(value)
        default:
          return value === undefined || value === null ? '' : String(value)
      }
    }

    /**
     * Convert a draft input back into a JSON value.
     *
     * @param {object} field field
     * @param {unknown} draft draft input
     * @param {{ description?: string, regex?: boolean }} [options] validation hints
     * @returns {{ ok: boolean, value?: unknown, error?: string, empty?: boolean }} result
     */
    function fromDraft(field, draft, options) {
      const hints = options || {}
      switch (field.kind) {
        case 'number': {
          const text = String(draft === undefined || draft === null ? '' : draft).trim()
          if (text === '') return { ok: false, error: TEXT.zh.invalidNumber }
          const value = Number(text)
          if (!Number.isFinite(value)) return { ok: false, error: TEXT.zh.invalidNumber }
          return { ok: true, value }
        }
        case 'boolean':
          return { ok: true, value: draft === true }
        case 'stringList': {
          const lines = Array.isArray(draft)
            ? draft.map(line => String(line)).filter(line => line.trim() !== '')
            : String(draft === undefined || draft === null ? '' : draft).split('\n').map(line => line.trim()).filter(line => line !== '')
          if (hints.regex === true || isRegexField(field, hints.description)) {
            const check = validateRegexLines(lines)
            if (!check.ok) return { ok: false, error: { regex: true, line: check.line, message: check.message } }
          }
          return { ok: true, value: lines }
        }
        case 'enum': {
          const text = String(draft === undefined || draft === null ? '' : draft)
          return text === '' ? { ok: true, empty: true, value: undefined } : { ok: true, value: text }
        }
        case 'secret': {
          const text = String(draft === undefined || draft === null ? '' : draft)
          return text === '' ? { ok: true, empty: true, value: undefined } : { ok: true, value: text }
        }
        case 'raw': {
          const text = String(draft === undefined || draft === null ? '' : draft).trim()
          if (text === '') return { ok: true, empty: true, value: undefined }
          try {
            return { ok: true, value: JSON.parse(text) }
          } catch (error) {
            return { ok: false, error: `${TEXT.zh.invalidJson}: ${String(error && error.message)}` }
          }
        }
        default:
          return { ok: true, value: String(draft === undefined || draft === null ? '' : draft) }
      }
    }

    /**
     * Build one `set` op for a field.
     *
     * @param {object} field field
     * @param {unknown} draft draft
     * @param {object} [hints] validation hints
     * @returns {{ op: object, error?: string }} op or validation error
     */
    function opFor(field, draft, hints) {
      const result = fromDraft(field, draft, hints)
      if (!result.ok) return { op: null, error: result.error }
      if (result.empty === true) return { op: { op: 'unset', path: field.path } }
      if (result.empty === true) return { op: { op: 'unset', path: field.path } }
      return { op: { op: 'set', path: field.path, value: result.value } }
    }

    /**
     * Build a full patch of changed top-level members (for `settings.update`).
     *
     * @param {Array<object>} fields rendered fields
     * @param {Record<string, unknown>} draft draft map
     * @param {Record<string, unknown>} baseline draft baseline
     * @param {(field: object) => object} hintsFor hint lookup
     * @returns {{ patch: Record<string, unknown>, errors: Record<string, string> }} patch and per-field errors
     */
    function buildPatch(fields, draft, baseline, hintsFor) {
      const patch = {}
      const errors = {}
      const tops = []
      for (const field of fields) {
        const key = pathKey(field.path)
        if (JSON.stringify(draft[key]) === JSON.stringify(baseline[key])) continue
        if (!tops.includes(field.top)) tops.push(field.top)
        const result = fromDraft(field, draft[key], hintsFor(field))
        if (result && result.ok === false) errors[key] = result.error
      }
      for (const top of tops) {
        const topFields = fields.filter(field => field.top === top)
        if (topFields.length === 1 && topFields[0].path.length === 1) {
          const field = topFields[0]
          const built = opFor(field, draft[pathKey(field.path)], hintsFor(field))
          if (built.error) errors[pathKey(field.path)] = built.error
          else {
            const value = built.op.op === 'set' ? built.op.value : null
            patch[top] = value
          }
          continue
        }
        const value = {}
        let failed = false
        for (const field of topFields) {
          const key = pathKey(field.path)
          if (JSON.stringify(draft[key]) === JSON.stringify(baseline[key])) {
            value[field.key] = readPathFromMap(baseline, field)
            continue
          }
          const built = opFor(field, draft[key], hintsFor(field))
          if (built.error) {
            failed = true
            errors[key] = built.error
          } else {
            value[field.key] = built.op.op === 'set' ? built.op.value : null
          }
        }
        if (!failed) patch[top] = value
      }
      return { patch, errors }
    }

    /**
     * Read a baseline value for a nested field.
     *
     * @param {Record<string, unknown>} baseline baseline map
     * @param {object} field field
     * @returns {unknown} parsed baseline value
     */
    function readPathFromMap(baseline, field) {
      const built = fromDraft(field, baseline[pathKey(field.path)])
      return built.ok && built.empty !== true ? built.value : null
    }

    /**
     * Build mutate ops for every changed field.
     *
     * @param {Array<object>} fields fields
     * @param {Record<string, unknown>} draft draft
     * @param {Record<string, unknown>} baseline baseline
     * @param {(field: object) => object} hintsFor hints
     * @returns {{ ops: object[], errors: Record<string, string> }} ops and errors
     */
    function buildOps(fields, draft, baseline, hintsFor) {
      const ops = []
      const errors = {}
      for (const field of fields) {
        const key = pathKey(field.path)
        if (JSON.stringify(draft[key]) === JSON.stringify(baseline[key])) continue
        const built = opFor(field, draft[key], hintsFor(field))
        if (built.error) errors[key] = built.error
        else if (built.op) ops.push(built.op)
      }
      return { ops, errors }
    }

    /**
     * Build the clear op for a secret.
     *
     * @param {object} field secret field
     * @returns {object} unset op
     */
    function clearSecretOp(field) {
      return { op: 'unset', path: field.path }
    }

    /**
     * Keys of the leaf paths a schema declares (test helper for gate 1).
     *
     * @param {object} json schema envelope
     * @returns {string[][]} paths
     */
    function leafPaths(json) {
      return fieldsOf(json).map(field => field.path)
    }

    // ---------------------------------------------------------------------
    // Remote plumbing
    // ---------------------------------------------------------------------

    /** Strict JSON codec for the client-side descriptor table. */
    const JSON_CODEC = {
      mode: 'strict',
      typeSymbol: 'agent-software-panel/json',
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
        id: `agent-software-panel/${method}`,
        service: 'agentSoftwarePanel',
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: (parameters || []).map(name => ({ name, wire: name, source: 'json', codec: JSON_CODEC })),
        result: JSON_CODEC,
      }
    }

    /** Every Host method the panel calls. */
    const DESCRIPTORS = [
      descriptor('snapshot', ['roleId', 'paging']),
      descriptor('note.read', ['roleId', 'name']),
      descriptor('settings.describe'),
      descriptor('settings.mutate', ['ns', 'ops', 'revision']),
      descriptor('settings.update', ['ns', 'patch', 'revision']),
      descriptor('settings.replace', ['ns', 'section', 'revision']),
      descriptor('settings.reset', ['ns', 'revision']),
      descriptor('action', ['action', 'payload']),
      descriptor('dev', ['op', 'payload']),
    ]

    /**
     * Create the call helper for one client context.
     *
     * @param {object} ctx client context
     * @returns {(method: string, ...args: unknown[]) => Promise<object>} call helper
     */
    function createCall(ctx, mountState) {
      return async function call(method) {
        const args = Array.prototype.slice.call(arguments, 1)
        // A dynamically mounted namespace cannot be named in `inject` (it does
        // not exist before this plugin runs), and Cordis refuses property
        // access without injection. `ctx.get` reads the service directly.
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
            error: {
              code: 'E_REMOTE_UNAVAILABLE',
              message: `Remote 方法不可用：${REMOTE_NAMESPACE}/${method}${detail}。面板 Host 半可能未加载。`,
            },
          }
        }
        try {
          return await fn.apply(namespace, args)
        } catch (error) {
          return { ok: false, error: { code: 'E_REMOTE', message: String((error && error.message) || error) } }
        }
      }
    }

    /**
     * Error text for one failed Remote result.
     *
     * @param {object} result RemoteResult
     * @param {object} t dictionary
     * @returns {string} message
     */
    function errorText(result, t) {
      if (result && result.ok === false) {
        const error = result.error || {}
        return `${error.code || 'E_UNKNOWN'}: ${error.message || t.errorTitle}`
      }
      return t.errorTitle
    }

    // ---------------------------------------------------------------------
    // Small UI primitives
    // ---------------------------------------------------------------------
    function Btn(props) {
      return h('button', {
        type: 'button',
        className: `asp-btn${props.variant ? ` ${props.variant}` : ''}`,
        disabled: props.disabled === true,
        onClick: props.onClick,
        title: props.title,
        'aria-label': props.ariaLabel,
      }, props.children)
    }

    function Pill(props) {
      return h('span', { className: `asp-pill${props.tone ? ` ${props.tone}` : ''}` }, props.children)
    }

    function Card(props) {
      return h('section', { className: 'asp-card' },
        h('div', { className: 'asp-cardhead' },
          h('div', null,
            h('h3', { className: 'asp-cardtitle' }, props.title),
            props.subtitle ? h('p', { className: 'asp-cardsub' }, props.subtitle) : null),
          props.actions || null),
        props.children)
    }

    function Stat(props) {
      return h('div', { className: 'asp-stat' },
        h('div', { className: 'asp-statlabel' }, props.label),
        h('div', { className: `asp-statvalue${props.small ? ' small' : ''}` }, props.value))
    }

    function JsonBlock(props) {
      let text
      try {
        text = typeof props.value === 'string' ? props.value : JSON.stringify(props.value, null, 2)
      } catch {
        text = String(props.value)
      }
      if (text === undefined) text = 'undefined'
      if (text.length > 40000) text = `${text.slice(0, 40000)}\n… (truncated)`
      return h('pre', { className: 'asp-code' }, text)
    }

    function FieldLabel(props) {
      return h('div', { className: 'asp-fieldhead' },
        h('label', { className: 'asp-label', htmlFor: props.id }, props.label),
        props.meta || null)
    }

    function Switch(props) {
      return h('button', {
        type: 'button',
        className: 'asp-switch',
        role: 'switch',
        'aria-checked': props.checked === true ? 'true' : 'false',
        disabled: props.disabled === true,
        onClick: () => { props.onChange(props.checked !== true) },
      },
        h('span', { className: 'asp-switchtrack' }, h('span', { className: 'asp-switchknob' })),
        h('span', null, props.label))
    }

    function Banner(props) {
      return h('div', { className: `asp-banner${props.tone ? ` ${props.tone}` : ''}`, role: props.tone === 'error' ? 'alert' : 'status' },
        h('span', null, props.children),
        props.actions ? h('div', { className: 'asp-banneractions' }, props.actions) : null)
    }

    // ---------------------------------------------------------------------
    // Configuration form
    // ---------------------------------------------------------------------
    function NamespaceForm(props) {
      const { view, ns, call, t, lang, onSaved, onConflict, disabled } = props
      const fields = useMemo(() => (view.available === true && view.schema ? fieldsOf(view.schema) : []), [view.schema, view.available])
      const [draft, setDraft] = useState(() => initialDraft(view, fields))
      const [baseline, setBaseline] = useState(() => initialDraft(view, fields))
      const [errors, setErrors] = useState({})
      const [busy, setBusy] = useState('')
      const [cleared, setCleared] = useState({})
      const [resetPending, setResetPending] = useState(false)
      const revisionRef = useRef(view.revision)
      revisionRef.current = view.revision
      const dirtyRef = useRef(false)
      const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
      dirtyRef.current = dirty

      useEffect(() => {
        const nextFields = view.available === true && view.schema ? fieldsOf(view.schema) : []
        const nextDraft = initialDraft(view, nextFields)
        if (!dirtyRef.current) {
          setDraft(nextDraft)
          setBaseline(nextDraft)
          setErrors({})
          setCleared({})
        }
      }, [view.revision, view.available, view.schema])

      /**
       * Describe hints for one field.
       *
       * @param {object} field field
       * @returns {object} hints
       */
      function hintsFor(field) {
        const label = labelFor(view, field, lang)
        return { description: label.description, regex: isRegexField(field, label.description) }
      }

      /**
       * Whether a secret field currently holds a value.
       *
       * @param {object} field field
       * @returns {boolean} set
       */
      function secretSet(field) {
        const list = Array.isArray(view.secrets) ? view.secrets : []
        return list.some(secret => samePath(secret.path, field.path) && secret.set === true)
      }

      /**
       * Format one field failure for display.
       *
       * @param {unknown} error error shape from the form model or Remote
       * @returns {string} text
       */
      function formatError(error) {
        if (error !== null && typeof error === 'object' && error.regex === true) {
          return t.invalidRegex.replace('{line}', String(error.line)).replace('{message}', String(error.message))
        }
        if (error !== null && typeof error === 'object' && error.code !== undefined) {
          return `${error.code}: ${error.message || t.errorTitle}`
        }
        return String(error)
      }

      /**
       * Submit one field value (or its clear op) immediately.
       *
       * @param {object} field field
       * @param {unknown} value draft value
       * @param {boolean} [clear] emit an unset instead
       * @returns {Promise<boolean>} success
       */
      async function saveValue(field, value, clear) {
        if (disabled) return false
        const key = pathKey(field.path)
        setBusy(key)
        setErrors(previous => {
          const next = { ...previous }
          delete next[key]
          return next
        })
        const hints = hintsFor(field)
        let op
        if (clear === true) op = clearSecretOp(field)
        else {
          // A blank secret input means "keep the stored value": never submit it.
          if (field.kind === 'secret' && String(value === undefined || value === null ? '' : value) === '') {
            setBusy('')
            return true
          }
          const built = opFor(field, value, hints)
          if (built.error) {
            setErrors(previous => ({ ...previous, [key]: formatError(built.error) }))
            setBusy('')
            return false
          }
          op = built.op
        }
        const result = await call('settings.mutate', ns, [op], revisionRef.current)
        setBusy('')
        if (result.ok === true) {
          const nextBaseline = { ...baseline, [key]: clear === true ? '' : value }
          setBaseline(nextBaseline)
          if (clear === true) setCleared(previous => ({ ...previous, [key]: false }))
          onSaved(result.value)
          return true
        }
        if (result.error && result.error.code === 'settings/conflict') {
          const actual = result.error.details && typeof result.error.details.actual === 'number'
            ? result.error.details.actual
            : undefined
          onConflict({
            ns,
            actual,
            retry: async revision => {
              const retry = await call('settings.mutate', ns, [op], revision)
              if (retry.ok === true) {
                setBaseline({ ...baseline, [key]: clear === true ? '' : value })
                if (clear === true) setCleared(previous => ({ ...previous, [key]: false }))
                onSaved(retry.value)
                return true
              }
              return false
            },
          })
        } else {
          setErrors(previous => ({ ...previous, [key]: formatError(result.error) }))
        }
        return false
      }

      /**
       * Save one field immediately from the current draft.
       *
       * @param {object} field field
       * @returns {Promise<boolean>} success
       */
      function saveField(field) {
        const key = pathKey(field.path)
        if (field.kind === 'secret' && cleared[key] === true) return saveValue(field, '', true)
        return saveValue(field, draft[key])
      }

      /**
       * Save every changed field in one `update` call.
       *
       * @returns {Promise<void>} resolves after the attempt
       */
      async function saveAll() {
        if (disabled) return
        const built = buildPatch(fields, draft, baseline, hintsFor)
        if (Object.keys(built.errors).length > 0) {
          setErrors(Object.fromEntries(Object.entries(built.errors).map(([key, value]) => [key, formatError(value)])))
          return
        }
        if (Object.keys(built.patch).length === 0) return
        setBusy('all')
        const result = await call('settings.update', ns, built.patch, revisionRef.current)
        setBusy('')
        if (result.ok === true) {
          setBaseline(draft)
          setErrors({})
          onSaved(result.value)
          return
        }
        if (result.error && result.error.code === 'settings/conflict') {
          onConflict({
            ns,
            actual: result.error.details && typeof result.error.details.actual === 'number' ? result.error.details.actual : undefined,
            retry: async revision => {
              const retry = await call('settings.update', ns, built.patch, revision)
              if (retry.ok === true) {
                setBaseline(draft)
                onSaved(retry.value)
                return true
              }
              return false
            },
          })
        } else {
          setErrors({ _all: errorText(result, t) })
        }
      }

      /**
       * Reset the namespace to inherited values.
       *
       * @returns {Promise<void>} resolves after the attempt
       */
      async function resetNamespace() {
        if (!resetPending) {
          setResetPending(true)
          return
        }
        setResetPending(false)
        setBusy('reset')
        const result = await call('settings.reset', ns, revisionRef.current)
        setBusy('')
        if (result.ok === true) {
          onSaved(result.value)
          return
        }
        if (result.error && result.error.code === 'settings/conflict') {
          onConflict({
            ns,
            actual: result.error.details && typeof result.error.details.actual === 'number' ? result.error.details.actual : undefined,
            retry: async revision => {
              const retry = await call('settings.reset', ns, revision)
              if (retry.ok === true) {
                onSaved(retry.value)
                return true
              }
              return false
            },
          })
        } else {
          setErrors({ _all: errorText(result, t) })
        }
      }

      if (view.available !== true) {
        return h('div', { className: 'asp-empty' },
          view.reason === 'not-loaded'
            ? (t.notInstalled)
            : `${t.unavailable}: ${view.reason || ''} ${view.error || ''}`)
      }

      if (fields.length === 0) return h('div', { className: 'asp-empty' }, t.noData)

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        h('div', { className: 'asp-fields' }, fields.map(field => renderField({
          key: pathKey(field.path), field, view, lang, draft, errors, busy, cleared, secretSet,
          onChange: value => setDraft(previous => ({ ...previous, [pathKey(field.path)]: value })),
          onCommit: next => { void saveValue(field, next) },
          onClearSecret: () => { setCleared(previous => ({ ...previous, [pathKey(field.path)]: true })); void saveValue(field, '', true) },
          onBlur: () => { void saveField(field) },
        }))),
        errors._all ? h('div', { className: 'asp-err' }, formatError(errors._all)) : null,
        h('div', { className: 'asp-inline' },
          h(Btn, { variant: 'primary', onClick: saveAll, disabled: disabled || busy !== '' || !dirty }, busy === 'all' ? t.saving : t.save),
          h(Btn, { onClick: resetNamespace, disabled: disabled || busy !== '' }, resetPending ? t.resetConfirm : t.reset),
          dirty ? h('span', { className: 'asp-hint' }, '●') : null,
          h('span', { className: 'asp-spacer' }),
          view.applies === 'restart' ? h(Pill, { tone: 'warn' }, t.sourceConfig) : h(Pill, { tone: 'ok' }, t.sourceSettings),
          h(Pill, null, `rev ${view.revision}`)))
    }

    /**
     * Compare two paths.
     *
     * @param {string[]} left left
     * @param {string[]} right right
     * @returns {boolean} equal
     */
    function samePath(left, right) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
      for (let index = 0; index < left.length; index += 1) if (String(left[index]) !== String(right[index])) return false
      return true
    }

    /**
     * Resolve the label and description for one field.
     *
     * @param {object} view namespace view
     * @param {object} field field
     * @param {'zh'|'en'} lang language
     * @returns {{ label: string, description: string }} text
     */
    function labelFor(view, field, lang) {
      const row = view.labels ? view.labels[field.top] : undefined
      const text = row ? (lang === 'en' ? row.en : row.zh) : undefined
      const description = row ? (lang === 'en' ? row.enDescription : row.zhDescription) : undefined
      return {
        label: text || (field.node && field.node.meta && field.node.meta.description) || pathLabel(field.path),
        description: description || (field.node && field.node.meta && field.node.meta.description) || '',
      }
    }

    /**
     * Render one form control.
     *
     * @param {object} args render args
     * @returns {object} React node
     */
    function renderField(args) {
      const { field, view, lang, draft, errors, busy, cleared, secretSet, onChange, onCommit, onClearSecret, onBlur } = args
      const key = pathKey(field.path)
      const label = labelFor(view, field, lang)
      const id = `asp-${view.ns}-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`
      const value = draft[key]
      const error = errors[key]
      const wide = field.kind === 'raw' || field.kind === 'stringList' || field.kind === 'multiline'
      const saving = busy === key
      const status = saving ? h('span', { className: 'asp-hint' }, '…') : null
      const meta = h('span', { className: 'asp-inline' },
        field.kind === 'secret'
          ? h(Pill, { tone: secretSet(field) && cleared[key] !== true ? 'ok' : undefined },
            secretSet(field) && cleared[key] !== true ? TEXT[lang].secretSet : TEXT[lang].secretUnset)
          : null,
        field.node && field.node.meta && field.node.meta.required ? h('span', { className: 'asp-hint' }, TEXT[lang].required) : null,
        status)

      let control
      if (field.kind === 'boolean') {
        control = h('div', { className: 'asp-inline' },
          h(Switch, { checked: value === true, label: value === true ? 'true' : 'false', onChange: next => { onChange(next); onCommit(next) } }))
      } else if (field.kind === 'enum') {
        const options = enumOptions(view.schema, field.node)
        control = h('select', {
          id, className: 'asp-select', value: value === undefined ? '' : String(value),
          disabled: options.length === 1,
          onChange: event => { onChange(event.target.value); onCommit(event.target.value) },
        }, options.map(option => h('option', { key: String(option.value), value: String(option.value) }, option.label)))
      } else if (field.kind === 'stringList') {
        control = h('textarea', {
          id, className: 'asp-textarea', rows: Math.min(8, Math.max(3, (Array.isArray(value) ? value.length : 0) + 1)),
          value: Array.isArray(value) ? value.join('\n') : String(value || ''),
          placeholder: lang === 'en' ? 'One value per line' : '每行一个值',
          'aria-invalid': error ? 'true' : 'false',
          onChange: event => onChange(event.target.value.split('\n')),
          onBlur,
        })
      } else if (field.kind === 'raw') {
        control = h('textarea', {
          id, className: 'asp-textarea', rows: 8, spellCheck: false,
          value: String(value === undefined ? '' : value),
          'aria-invalid': error ? 'true' : 'false',
          onChange: event => onChange(event.target.value),
          onBlur,
        })
      } else if (field.kind === 'secret') {
        control = h('div', { className: 'asp-inline' },
          h('input', {
            id, className: 'asp-input', type: 'password', autoComplete: 'new-password',
            value: cleared[key] === true ? '' : String(value || ''),
            placeholder: cleared[key] === true
              ? TEXT[lang].secretUnset
              : (secretSet(field) ? TEXT[lang].secretPlaceholder : TEXT[lang].secretEmpty),
            disabled: cleared[key] === true,
            onChange: event => onChange(event.target.value),
            onBlur,
          }),
          h(Btn, {
            variant: 'ghost',
            disabled: !secretSet(field) && cleared[key] !== true,
            onClick: () => { onClearSecret() },
          }, TEXT[lang].secretClear))
      } else if (field.kind === 'number') {
        control = h('input', {
          id, className: 'asp-input', type: 'number', step: 'any', inputMode: 'decimal',
          value: String(value === undefined ? '' : value),
          'aria-invalid': error ? 'true' : 'false',
          onChange: event => onChange(event.target.value),
          onBlur,
        })
      } else if (field.kind === 'multiline') {
        control = h('textarea', {
          id, className: 'asp-textarea', rows: 4,
          value: String(value === undefined ? '' : value),
          'aria-invalid': error ? 'true' : 'false',
          onChange: event => onChange(event.target.value),
          onBlur,
        })
      } else {
        control = h('input', {
          id, className: 'asp-input', type: 'text',
          value: String(value === undefined ? '' : value),
          'aria-invalid': error ? 'true' : 'false',
          onChange: event => onChange(event.target.value),
          onBlur,
        })
      }

      return h('div', { key, className: `asp-field${wide ? ' wide' : ''}` },
        h(FieldLabel, { id, label: label.label, meta }),
        label.description ? h('div', { className: 'asp-desc' }, label.description) : null,
        control,
        field.kind === 'raw' ? h('div', { className: 'asp-hint' }, TEXT[lang].rawHint) : null,
        error ? h('div', { className: 'asp-err', role: 'alert' }, error) : null)
    }

    // ---------------------------------------------------------------------
    // Service cards
    // ---------------------------------------------------------------------
    /**
     * Find one service row in a snapshot.
     *
     * @param {object} snapshot snapshot
     * @param {string} service service key
     * @returns {object|undefined} row
     */
    function serviceRow(snapshot, service) {
      if (!snapshot || !Array.isArray(snapshot.services)) return undefined
      return snapshot.services.find(row => row.service === service)
    }

    function ServiceStatus(props) {
      const row = props.row
      if (!row) return h(Pill, { tone: 'fail' }, props.t.unavailable)
      if (row.present !== true) return h(Pill, { tone: 'fail' }, props.t.notInstalled)
      if (row.ok !== true) return h(Pill, { tone: 'fail' }, String(row.error && row.error.code || 'error'))
      return h(Pill, { tone: 'ok' }, 'OK')
    }

    function RawDetails(props) {
      return h('details', { className: 'asp-details' },
        h('summary', null, props.title || 'panel() JSON'),
        h(JsonBlock, { value: props.value }))
    }

    /**
     * Resolve the company-clock status the user must see at a glance.
     *
     * A paused clock must never look like a broken one: the automation pause
     * renders as the explicit "waiting for tasks" state (the company is fine,
     * it just has no work), a manual pause says so, and a running clock says
     * "running".
     *
     * @param {object} value `companyClock.panel()` snapshot
     * @returns {{ key: 'waiting' | 'paused' | 'stopped' | 'running', tone: string, label: string, hint: string }} status
     */
    function clockStatusOf(value) {
      const lang = value && value.lang === 'en' ? 'en' : 'zh'
      const waiting = value?.waitingForTasks === true
        || (value?.paused === true && value?.pauseReason === 'waiting-for-tasks')
      const running = value?.running === true
      const paused = value?.paused === true
      if (waiting) {
        return {
          key: 'waiting',
          tone: 'warn',
          label: lang === 'en' ? 'Waiting for tasks' : '等待任务',
          hint: lang === 'en'
            ? 'The day started with no upcoming task, so the company is paused until new work arrives.'
            : '新的一天没有待办任务，公司暂停中；新任务或客户消息到达后自动恢复。',
        }
      }
      if (paused) {
        return {
          key: 'paused',
          tone: 'warn',
          label: lang === 'en' ? 'Paused' : '已暂停',
          hint: lang === 'en' ? 'The clock is frozen.' : '时钟已冻结。',
        }
      }
      if (!running) {
        return {
          key: 'stopped',
          tone: 'fail',
          label: lang === 'en' ? 'Stopped' : '已停止',
          hint: lang === 'en' ? 'The clock is not ticking.' : '时钟未在走时。',
        }
      }
      return {
        key: 'running',
        tone: 'ok',
        label: lang === 'en' ? 'Running' : '运行中',
        hint: lang === 'en' ? 'The simulated clock advances with real time.' : '模拟时间按真实时间 1:1 前进。',
      }
    }

    /**
     * Localized label for a coarse clock state key.
     *
     * @param {string} key state key
     * @param {string} lang language
     * @returns {string} label
     */
    function clockStateLabel(key, lang) {
      const table = {
        running: lang === 'en' ? 'Running' : '运行中',
        'waiting-for-tasks': lang === 'en' ? 'Waiting for tasks' : '等待任务',
        paused: lang === 'en' ? 'Paused' : '已暂停',
        stopped: lang === 'en' ? 'Stopped' : '已停止',
      }
      return table[key] || String(key || '—')
    }

    /**
     * Localized reason for one clock state transition.
     *
     * @param {{ reason?: string }} transition transition record
     * @param {string} lang language
     * @returns {string} reason text
     */
    function clockTransitionReason(transition, lang) {
      const table = {
        'day-start-empty-queue': lang === 'en' ? 'the day started with no upcoming task' : '上班时任务队列没有待办任务',
        'work-arrival': lang === 'en' ? 'new work arrived' : '新任务/客户消息到达',
        'manual-pause': lang === 'en' ? 'paused manually' : '手动点击暂停',
        'manual-resume': lang === 'en' ? 'resumed manually' : '手动点击继续',
        started: lang === 'en' ? 'clock started' : '时钟启动',
        stopped: lang === 'en' ? 'clock stopped' : '时钟停止',
      }
      return table[transition?.reason] || String(transition?.reason || '—')
    }

    /**
     * One transition line: `12-03 08:00 运行中 → 等待任务（上班时任务队列没有
     * 待办任务）`. The round-1 rerun needed this: resume with an empty queue goes
     * back to waiting within seconds (by design), and without the visible reason
     * it read as a bug.
     *
     * @param {object} transition transition record
     * @param {string} lang language
     * @returns {string} line
     */
    function clockTransitionText(transition, lang) {
      const stamp = String(transition?.atVirtual || '').slice(0, 16).replace('T', ' ')
      return `${stamp} ${clockStateLabel(transition?.from, lang)} → ${clockStateLabel(transition?.to, lang)}`
        + `（${clockTransitionReason(transition, lang)}）`
    }

    /**
     * Clock status pill + one-line explanation (used by the clock card and the
     * overview banner; exported for render tests).
     *
     * The three states (运行中 / 已暂停 / 等待任务) stay as they are; on top of
     * them the block narrates two automation facts the boss asked for:
     * a "正在快进（无任务）" chip while the idle-skip run is skipping empty days,
     * and the recent state transitions with their reasons.
     *
     * @param {{ value: object, lang: string }} props clock snapshot + language
     * @returns {object} element
     */
    function ClockStatus(props) {
      const value = props.value || {}
      const lang = props.lang === 'en' ? 'en' : 'zh'
      const status = clockStatusOf({ ...value, lang })
      const streak = Number.isInteger(value.autoSkip?.streak) && value.autoSkip.streak > 0 ? value.autoSkip.streak : 0
      const transitions = [value.autoPause?.previousTransition, value.autoPause?.lastTransition]
        .filter(entry => entry !== null && typeof entry === 'object')
      return h('div', { 'data-clock-status': status.key },
        h('div', { className: 'asp-inline' },
          h(Pill, { tone: status.tone }, status.label),
          streak > 0 ? h('span', { 'data-clock-fastforward': '1' },
            h(Pill, { tone: 'warn' }, lang === 'en' ? 'Fast-forwarding (no tasks)' : '正在快进（无任务）')) : null,
          h('span', { className: 'asp-hint' }, status.hint)),
        streak > 0 ? h('div', { className: 'asp-hint', 'data-clock-fastforward-note': '1' },
          lang === 'en'
            ? `Skipped ${streak} idle day(s) in a row (each with its daily summary generated first); new task or customer message stops the run.`
            : `已连续跳过 ${streak} 个空闲日（每天先生成当日日终总结再进入下一天）；新任务或客户消息到达即停止快进。`) : null,
        transitions.map((entry, index) => h('div', {
          key: index,
          className: 'asp-hint',
          'data-clock-transition': String(entry.reason || ''),
        }, `${lang === 'en' ? 'State change' : '状态变化'}：${clockTransitionText(entry, lang)}`)))
    }

    /**
     * Render one service's page-specific card.
     *
     * @param {{ row: object, t: object, lang: string, snapshot: object, call: Function, onAction: Function }} props card props
     * @returns {object} React node
     */
    function ServiceCard(props) {
      const { row, t, lang, snapshot, call, onAction } = props
      if (!row) return h(Card, { title: t.unavailable }, h('div', { className: 'asp-empty' }, t.noData))
      if (row.present !== true) {
        return h(Card, { title: row[lang] || row.zh, actions: h(Pill, { tone: 'fail' }, t.notInstalled) },
          h('div', { className: 'asp-empty' }, row.error ? row.error.message : t.notInstalled))
      }
      if (row.ok !== true) {
        return h(Card, { title: row[lang] || row.zh, actions: h(Pill, { tone: 'fail' }, t.errorTitle) },
          h('div', { className: 'asp-err' }, row.error ? `${row.error.code}: ${row.error.message}` : t.errorTitle))
      }
      const value = row.value || {}
      const title = row[lang] || row.zh
      switch (row.entryId) {
        case 'agent-software-clock':
          return h(Card, { title, subtitle: value.timezone || 'host', actions: h(ServiceStatus, { row, t }) },
            h(ClockStatus, { value, lang }),
            h('div', { className: 'asp-grid' },
              h(Stat, { label: lang === 'en' ? 'Simulated time' : '模拟时间', value: value.now && (value.now.time || value.now.iso) }),
              h(Stat, { label: lang === 'en' ? 'Phase' : '班次', value: (value.now && value.now.phase) || '—' }),
              h(Stat, { label: t.timers, value: Array.isArray(value.timers) ? value.timers.length : 0 })),
            h('div', { className: 'asp-inline' },
              h(Btn, { onClick: () => onAction('clock.pause'), disabled: value.paused === true }, lang === 'en' ? 'Pause' : '暂停'),
              h(Btn, { onClick: () => onAction('clock.resume'), disabled: value.paused !== true }, lang === 'en' ? 'Resume' : '继续')),
            h(RawDetails, { value }))
        case 'agent-software-roles': {
          const roles = Array.isArray(value.roles) ? value.roles : []
          return h(Card, { title, subtitle: `${roles.length}`, actions: h(ServiceStatus, { row, t }) },
            roles.length === 0 ? h('div', { className: 'asp-empty' }, t.noRoles) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'Name' : '名字'),
                h('th', null, lang === 'en' ? 'State' : '状态'),
                h('th', null, lang === 'en' ? 'Model' : '模型'),
                h('th', null, lang === 'en' ? 'Wakes' : '唤醒'),
                h('th', null, lang === 'en' ? 'Task' : '当前任务'))),
              h('tbody', null, roles.map(role => h('tr', { key: role.id },
                h('td', null, role.name || role.id),
                h('td', null, role.state || '—'),
                h('td', { className: 'asp-mono' }, role.model || '—'),
                h('td', null, String(role.wakeCount == null ? '—' : role.wakeCount)),
                h('td', null, role.currentTask || '—'))))),
            value.budget ? h('div', { className: 'asp-hint' },
              `${t.budget}: $${value.budget.dailyLimitUsd} · ${lang === 'en' ? 'wakes today' : '今日唤醒'} ${value.budget.wakesToday}`) : null,
            h(RawDetails, { value }))
        }
        case 'agent-software-computers': {
          const backends = Array.isArray(value.backends) ? value.backends : []
          const instances = Array.isArray(value.instances) ? value.instances : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-inline' }, backends.map(backend => h(Pill, {
              key: backend.id, tone: backend.available ? 'ok' : 'warn',
            }, `${backend.id}${backend.available ? '' : ' ×'}`))),
            instances.length === 0
              ? h('div', { className: 'asp-empty' }, t.noData)
              : h('table', { className: 'asp-table' },
                h('thead', null, h('tr', null,
                  h('th', null, lang === 'en' ? 'Role' : '角色'),
                  h('th', null, lang === 'en' ? 'Backend' : '后端'),
                  h('th', null, t.dataDir))),
                h('tbody', null, instances.map(instance => h('tr', { key: instance.roleId },
                  h('td', { className: 'asp-mono' }, instance.roleId),
                  h('td', null, instance.backend),
                  h('td', { className: 'asp-mono' }, instance.detail || '—'))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-talk': {
          const groups = Array.isArray(value.groups) ? value.groups : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            groups.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, t.groups),
                h('th', null, lang === 'en' ? 'Members' : '成员'))),
              h('tbody', null, groups.map(group => h('tr', { key: group.name },
                h('td', null, group.name),
                h('td', { className: 'asp-mono' }, (group.members || []).join(', ')))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-client':
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: lang === 'en' ? 'Total' : '总数', value: value.total == null ? '—' : value.total }),
              h(Stat, { label: t.unread, value: value.unread == null ? '—' : value.unread }),
              h(Stat, { label: t.awaiting, value: value.awaitingReply == null ? '—' : value.awaitingReply })),
            h(RawDetails, { value }))
        case 'agent-software-tools-todo': {
          const items = Array.isArray(value.items) ? value.items : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: lang === 'en' ? 'Open' : '未完成', value: value.counts ? value.counts.open : 0 }),
              h(Stat, { label: lang === 'en' ? 'Done' : '已完成', value: value.counts ? value.counts.done : 0 }),
              h(Stat, { label: lang === 'en' ? 'Overdue' : '逾期', value: value.counts ? value.counts.overdue : 0 })),
            items.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'Title' : '标题'),
                h('th', null, lang === 'en' ? 'Status' : '状态'),
                h('th', null, lang === 'en' ? 'Due' : '截止'))),
              h('tbody', null, items.slice(0, 50).map(item => h('tr', { key: item.id },
                h('td', null, item.title || item.id),
                h('td', null, item.done === true ? 'done' : (item.status || 'open')),
                h('td', { className: 'asp-mono' }, item.due || item.dueAt || '—'))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-note': {
          const notes = Array.isArray(value.notes) ? value.notes : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' }, h(Stat, { label: t.notes, value: value.count == null ? notes.length : value.count })),
            notes.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('div', { className: 'asp-inline' },
              notes.slice(0, 80).map(name => h(Pill, { key: String(name) }, String(name)))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-time': {
          const reminders = Array.isArray(value.reminders) ? value.reminders : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: lang === 'en' ? 'Now' : '现在', value: value.now && (value.now.time || value.now.iso) }),
              h(Stat, { label: t.reminders, value: reminders.length })),
            reminders.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'At' : '时间'),
                h('th', null, lang === 'en' ? 'Text' : '内容'))),
              h('tbody', null, reminders.slice(0, 50).map((item, index) => h('tr', { key: `${index}` },
                h('td', { className: 'asp-mono' }, item.at || item.due || '—'),
                h('td', null, item.text || item.title || '—'))))),
            h(RawDetails, { value }))
        }
        // PANEL-6 第一批：邮箱与技能，纯只读展示（不新增 service 调用，
        // 只读 `panel()` 已经返回的字段）。
        case 'agent-software-tools-email': {
          const counts = value.counts !== null && typeof value.counts === 'object' ? value.counts : {}
          const recent = Array.isArray(value.recent) ? value.recent : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: t.emailOutbox, value: counts.outbox == null ? '—' : counts.outbox }),
              h(Stat, { label: t.emailInbound, value: counts.inbound == null ? '—' : counts.inbound }),
              h(Stat, { label: t.emailBoxes, value: counts.boxes == null ? '—' : counts.boxes })),
            recent.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'At' : '时间'),
                h('th', null, lang === 'en' ? 'To' : '收件人'),
                h('th', null, lang === 'en' ? 'Subject' : '主题'),
                h('th', null, lang === 'en' ? 'Status' : '状态'))),
              h('tbody', null, recent.slice(0, 20).map((record, index) => h('tr', { key: record.id || `${index}` },
                h('td', { className: 'asp-mono' }, stampText(record.at)),
                h('td', { className: 'asp-mono' }, (record.to || []).join(', ') || '—'),
                h('td', null, record.subject || '—'),
                h('td', null, record.status || '—'))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-skill': {
          const skills = Array.isArray(value.skills) ? value.skills : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: t.skillCount, value: value.count == null ? skills.length : value.count }),
              h(Stat, { label: t.skillMax, value: value.maxSkills == null ? '—' : value.maxSkills })),
            skills.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('div', { className: 'asp-inline' },
              skills.slice(0, 80).map(id => h(Pill, { key: String(id) }, String(id)))),
            h(RawDetails, { value }))
        }
        // PANEL-6 第二批：记忆 / HR / 看板，同样只读 `panel()` 字段。
        case 'agent-software-tools-memory': {
          const roles = Array.isArray(value.roles) ? value.roles : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: t.memoryTotal, value: value.total == null ? '—' : value.total }),
              h(Stat, { label: t.memoryExportDir, value: value.exportDir || '—', small: true })),
            roles.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'Role' : '角色'),
                h('th', null, lang === 'en' ? 'Memories' : '记忆数'))),
              h('tbody', null, roles.map(role => h('tr', { key: role.roleId },
                h('td', null, role.name || role.roleId),
                h('td', { className: 'asp-mono' }, String(role.count == null ? '—' : role.count)))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-hr': {
          const roster = Array.isArray(value.roster) ? value.roster : []
          const active = roster.filter(role => role.retired !== true)
          const retired = roster.filter(role => role.retired === true)
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: t.hrActive, value: value.active == null ? active.length : value.active }),
              h(Stat, { label: t.hrRetired, value: retired.length })),
            roster.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, lang === 'en' ? 'Name' : '名字'),
                h('th', null, lang === 'en' ? 'Title' : '岗位'),
                h('th', null, lang === 'en' ? 'State' : '状态'))),
              h('tbody', null, roster.slice(0, 50).map(role => h('tr', { key: role.id },
                h('td', null, role.name || role.id),
                h('td', null, role.title || role.templateId || '—'),
                h('td', null, role.retired === true ? t.hrRetired : (role.state || '—')))))),
            h(RawDetails, { value }))
        }
        case 'agent-software-tools-taskview': {
          const tools = Array.isArray(value.tools) ? value.tools : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: lang === 'en' ? 'Max rows' : '行数上限', value: value.maxRows == null ? '—' : value.maxRows }),
              h(Stat, { label: lang === 'en' ? 'Include retired' : '含离职', value: value.includeRetired === true ? 'yes' : 'no' })),
            tools.length === 0 ? h('div', { className: 'asp-empty' }, t.noData) : h('div', { className: 'asp-inline' },
              tools.map(name => h(Pill, { key: String(name) }, String(name)))),
            h(RawDetails, { value }))
        }
        case 'agent-software-app': {
          const missing = Array.isArray(value.missing) ? value.missing : []
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            value.summary ? h('div', { className: 'asp-desc' }, value.summary) : null,
            missing.length === 0
              ? h(Pill, { tone: 'ok' }, lang === 'en' ? 'All companions present' : '所有配套包都在')
              : h('div', { className: 'asp-inline' }, missing.map(item => h(Pill, { key: item.package || item.name, tone: 'warn' },
                `${item.package || item.name}${item.required ? ' *' : ''}`))),
            h(RawDetails, { value }))
        }
        default:
          return h(Card, { title, actions: h(ServiceStatus, { row, t }) },
            h('div', { className: 'asp-grid' },
              h(Stat, { label: t.dataDir, value: value.dataDir || '—', small: true }),
              h(Stat, { label: t.templates, value: value.templateCount == null ? '—' : value.templateCount }),
              h(Stat, { label: lang === 'en' ? 'Roles' : '角色', value: value.roles == null ? '—' : value.roles }),
              h(Stat, { label: lang === 'en' ? 'Journal days' : '期刊天数', value: value.journalDays == null ? '—' : value.journalDays }),
              h(Stat, { label: lang === 'en' ? 'Event files' : '事件文件', value: value.eventFiles == null ? '—' : value.eventFiles })),
            h(RawDetails, { value }))
      }
    }

    // ---------------------------------------------------------------------
    // Company views (roster / computers / notes / activity)
    // ---------------------------------------------------------------------
    /**
     * Read the company block, tolerating an older Host snapshot.
     *
     * @param {object} snapshot snapshot
     * @returns {object} company view
     */
    function companyOf(snapshot) {
      return (snapshot && snapshot.company) || {
        employees: [],
        computers: { loaded: false, backends: [], instances: [], priority: [] },
        notes: { loaded: false, byRole: [], total: null },
        activity: [],
        counts: {},
        errors: [],
      }
    }

    /**
     * Format one timestamp for display.
     *
     * @param {unknown} value timestamp
     * @returns {string} display text
     */
    function stampText(value) {
      if (value === undefined || value === null || value === '') return '—'
      return String(value).replace('T', ' ').replace(/\.\d{3}Z$/, 'Z')
    }

    /**
     * Tone for one role state.
     *
     * @param {string} state role state
     * @param {boolean} retired retired flag
     * @returns {'ok'|'warn'|'fail'|undefined} tone
     */
    function stateTone(state, retired) {
      if (retired === true) return 'warn'
      if (state === 'working') return 'ok'
      if (state === 'idle') return 'ok'
      if (state === 'resting') return 'warn'
      return 'fail'
    }

    /**
     * Localized role state.
     *
     * @param {object} t dictionary
     * @param {string} state role state
     * @param {boolean} retired retired flag
     * @returns {string} label
     */
    function stateText(t, state, retired) {
      if (retired === true) return t.retired
      return t[state] || state || '—'
    }

    /**
     * Localized backend mode.
     *
     * @param {object} t dictionary
     * @param {string} mode mode key
     * @returns {string} label
     */
    function modeText(t, mode) {
      if (mode === 'host') return t.modeHost
      if (mode === 'container') return t.modeContainer
      if (mode === 'vm') return t.modeVm
      return t.modeCustom
    }

    /**
     * Localized provisioned/degraded/not-created status.
     *
     * @param {object} t dictionary
     * @param {string} status status key
     * @returns {string} label
     */
    function computerStatusText(t, status) {
      if (status === 'provisioned') return t.provisioned
      if (status === 'stopped') return t.stopped
      if (status === 'recorded') return t.recorded
      if (status === 'stale') return t.stale
      if (status === 'degraded') return t.degraded
      return t.notCreated
    }

    /**
     * Localized activity summary (shift events are company-wide verbs).
     *
     * @param {object} t dictionary
     * @param {object} record activity record
     * @returns {string} summary
     */
    function activitySummary(t, record) {
      if (record.type === 'shift') return record.summary === 'shift-end' ? t.eventShiftEnd : t.eventShiftStart
      if (record.type === 'hire') return t.eventHire
      return record.summary || '—'
    }

    /**
     * Localized clock phase.
     *
     * @param {object} t dictionary
     * @param {string} phase phase key
     * @returns {string} label
     */
    function phaseText(t, phase) {
      if (phase === 'working') return t.working
      if (phase === 'off') return t.offline
      return phase || ''
    }

    /**
     * Localized activity kind.
     *
     * @param {object} t dictionary
     * @param {string} type activity type
     * @returns {string} label
     */
    function activityTypeText(t, type) {
      if (type === 'shift') return t.filterShift
      if (type === 'hire') return t.filterHire
      if (type === 'task') return t.filterTask
      if (type === 'message') return t.filterMessage
      if (type === 'journal') return t.filterJournal
      return type
    }

    /**
     * One merged company activity feed with client-side type filters.
     *
     * @param {{ company: object, snapshot: object, t: object, lang: string }} props props
     * @returns {object} React node
     */
    function ActivityCard(props) {
      const { company, snapshot, t } = props
      const [filter, setFilter] = useState('all')
      const page = snapshot && snapshot.activityPage ? snapshot.activityPage : null
      const activity = Array.isArray(company.activity) ? company.activity : []
      const sourcesLoaded = (snapshot && Array.isArray(snapshot.services) ? snapshot.services : [])
        .some(row => row.ok === true && ['agentSoftwareRoles', 'companyClock', 'agentSoftwareStore'].includes(row.service))
      const filters = [
        ['all', t.filterAll],
        ['shift', t.filterShift],
        ['hire', t.filterHire],
        ['task', t.filterTask],
        ['message', t.filterMessage],
        ['journal', t.filterJournal],
      ]
      const visible = filter === 'all' ? activity : activity.filter(record => record.type === filter)
      return h(Card, {
        title: t.companyActivity,
        subtitle: t.activityHint,
        actions: h('div', { className: 'asp-filters' }, filters.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          className: 'asp-filter',
          'data-active': filter === id ? 'true' : undefined,
          onClick: () => setFilter(id),
        }, label))),
      },
        visible.length === 0
          ? h('div', { className: 'asp-empty' }, sourcesLoaded ? t.noActivity : t.activityNotLoaded)
          : h('div', { className: 'asp-activity' }, visible.map(record => h('div', { key: record.id, className: 'asp-activityrow' },
            h('span', { className: 'asp-activitytime' }, record.timeLabel || stampText(record.at)),
            h('span', null, h(Pill, { tone: record.type === 'message' ? undefined : record.type === 'hire' ? 'ok' : record.type === 'journal' ? 'warn' : undefined },
              activityTypeText(t, record.type))),
            h('span', { className: 'asp-activitytext' },
              h('span', { className: 'asp-activityrole' }, record.roleName || t.allCompany),
              ' ',
              h('span', null, activitySummary(t, record)),
              record.detail ? h('span', { className: 'asp-muteditem' }, ` · ${record.type === 'shift' ? phaseText(t, record.detail) : record.detail}`) : null)))),
        // PANEL-7: only offer the control when the server says there is more.
        // `snapshot.activityPage` is absent on an older Host, which degrades to
        // "no paging" rather than a broken button.
        page && page.hasMore === true && typeof props.onLoadMore === 'function'
          ? h('div', { className: 'asp-inline', style: { marginTop: '8px' } },
            h(Btn, { onClick: () => props.onLoadMore(page.nextCursor) }, `${t.loadMore} (${page.total - (page.items ? page.items.length : 0)})`))
          : null,
        )
    }

    /**
     * Dev-only inline role editor (R4): name/title/group/prompt/admission.
     *
     * @param {{ employee: object, t: object, call: Function }} props props
     * @returns {object} React node
     */
    function RoleEditor(props) {
      const { employee, t, call } = props
      const [draft, setDraft] = useState({
        name: employee.name || employee.id,
        title: employee.title || '',
        group: employee.group || '',
        systemPromptExtra: employee.context || '',
        membership: employee.membership === 'out' ? 'out' : 'in',
      })
      const [status, setStatus] = useState('')
      const [busy, setBusy] = useState(false)
      const update = (key, value) => setDraft(current => ({ ...current, [key]: value }))
      const save = async () => {
        if (busy || typeof call !== 'function') return
        setBusy(true)
        const result = await call('roles.update', employee.id, {
          name: draft.name,
          title: draft.title,
          group: draft.group,
          systemPromptExtra: draft.systemPromptExtra,
        })
        if (result.ok === true && draft.membership !== employee.membership && typeof call === 'function') {
          await call('roles.membership', employee.id, draft.membership, 'dev edit')
        }
        setBusy(false)
        setStatus(result.ok === true ? t.roleSaved : `${t.roleSaveFailed}: ${result.error?.message ?? result.error?.code ?? ''}`)
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' } },
        h('div', { className: 'asp-label' }, t.editRole),
        h('input', { className: 'asp-input', value: draft.name, placeholder: t.roleName, onChange: event => update('name', event.target.value) }),
        h('input', { className: 'asp-input', value: draft.title, placeholder: t.roleTitle, onChange: event => update('title', event.target.value) }),
        h('input', { className: 'asp-input', value: draft.group, placeholder: t.group, onChange: event => update('group', event.target.value) }),
        h('textarea', { className: 'asp-input', rows: 3, value: draft.systemPromptExtra, placeholder: t.rolePrompt, onChange: event => update('systemPromptExtra', event.target.value) }),
        h('select', { className: 'asp-select', value: draft.membership, onChange: event => update('membership', event.target.value) },
          h('option', { value: 'in' }, t.admitted),
          h('option', { value: 'out' }, t.notAdmitted)),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          h(Btn, { variant: 'primary', onClick: () => { void save() } }, busy ? '…' : t.saveRole),
          status ? h('span', { className: 'asp-muteditem' }, status) : null))
    }

    /**
     * Employee roster with expandable role details and journal summaries.
     *
     * @param {{ company: object, t: object }} props props
     * @returns {object} React node
     */
    function EmployeeRoster(props) {
      const { company, t, devMode, call } = props
      const employees = Array.isArray(company.employees) ? company.employees : []
      const [expanded, setExpanded] = useState(null)
      const [showAll, setShowAll] = useState(false)
      if (employees.length === 0) return h('div', { className: 'asp-empty' }, t.noEmployees)
      const visible = showAll ? employees : employees.filter(employee => employee.membership !== 'out' && employee.disabled !== true)
      const ordered = [...visible].sort((left, right) => {
        const leftGroup = left.group || t.ungrouped
        const rightGroup = right.group || t.ungrouped
        const leftFirst = /^leadership/i.test(leftGroup) ? 0 : 1
        const rightFirst = /^leadership/i.test(rightGroup) ? 0 : 1
        if (leftFirst !== rightFirst) return leftFirst - rightFirst
        return leftGroup.localeCompare(rightGroup) || String(left.name || '').localeCompare(String(right.name || ''))
      })
      let lastGroup = null
      return h('div', null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', margin: '0 0 6px' } },
          h(Btn, { variant: 'ghost', onClick: () => setShowAll(!showAll) }, showAll ? t.onlyAdmitted : t.showAllEmployees)),
        ordered.length === 0
          ? h('div', { className: 'asp-empty' }, t.noEmployees)
          : h('div', { className: 'asp-roster' }, ordered.flatMap(employee => {
        const open = expanded === employee.id
        const notes = employee.notes || { loaded: false, count: null, recent: [] }
        const todos = employee.todos || { loaded: false, open: null, items: [] }
        const journal = employee.journal || { loaded: false, entries: [] }
        const computer = employee.computer
        const head = h('div', { className: 'asp-rosterhead' },
          h('div', { className: 'asp-rostername' },
            h('h3', { className: 'asp-rostertitle' }, employee.name || employee.id),
            h(Pill, { tone: stateTone(employee.state, employee.retired) }, stateText(t, employee.state, employee.retired)),
            h(Pill, { tone: employee.disabled ? 'fail' : employee.membership === 'in' ? 'ok' : 'warn' },
              employee.disabled ? t.disabledRole : employee.membership === 'in' ? t.admitted : t.notAdmitted),
            h('span', { className: 'asp-roleid' }, employee.id),
            employee.title ? h('span', { className: 'asp-tag' }, employee.title) : null),
          h(Btn, { variant: 'ghost', onClick: () => setExpanded(open ? null : employee.id) }, open ? t.collapse : t.expand))
        const summary = h('div', { className: 'asp-rosterbody' },
          h('span', { className: 'asp-stateline' }, `${t.template}: ${employee.templateId || '—'}`),
          h('span', { className: 'asp-stateline' }, `${t.currentTask}: ${employee.currentTask && employee.currentTask.title ? employee.currentTask.title : '—'}`),
          h('span', { className: 'asp-stateline' }, `${t.computer}: ${computer ? `${computer.backend} / ${modeText(t, computer.mode)}` : t.computerNone}`),
          h('span', { className: 'asp-stateline' }, `${t.notes}: ${notes.loaded === false ? t.notLoaded : (notes.count == null ? '—' : notes.count)}`),
          h('span', { className: 'asp-stateline' }, `${t.todos}: ${todos.loaded === false ? t.notLoaded : (todos.open == null ? '—' : todos.open)}`),
          h('span', { className: 'asp-stateline' }, `${t.lastActivity}: ${employee.lastActivity ? stampText(employee.lastActivity.at) : '—'}`))

        let detail = null
        if (open) {
          const modelText = [employee.model && employee.model.provider, employee.model && employee.model.model].filter(Boolean).join(' / ') || '—'
          const journalSection = h('div', { key: 'journal' },
            h('div', { className: 'asp-label' }, t.journalSummary),
            journal.loaded !== true
              ? h('div', { className: 'asp-empty' }, t.journalNotLoaded)
              : journal.entries.length === 0
                ? h('div', { className: 'asp-empty' }, t.journalEmpty)
                : h('div', { className: 'asp-sublist' }, journal.entries.map((entry, index) => h('div', { key: `${entry.date}-${entry.time}-${index}`, className: 'asp-sublistitem' },
                  h('span', null, h('span', { className: 'asp-mono asp-muted' }, `${entry.date} ${entry.time}`), ' · ', entry.title || '—'),
                  entry.excerpt ? h('span', { className: 'asp-muteditem', style: { textAlign: 'right', maxWidth: '52%' } }, entry.excerpt) : null))))
          const notesSection = h('div', { key: 'notes' },
            h('div', { className: 'asp-label' }, t.recentNotes),
            notes.loaded !== true
              ? h('div', { className: 'asp-empty' }, t.notesNotLoaded)
              : (notes.recent || []).length === 0
                ? h('div', { className: 'asp-empty' }, t.notesEmpty)
                : h('div', { className: 'asp-sublist' }, notes.recent.map(note => h('div', { key: note.name, className: 'asp-sublistitem' },
                  h('span', null, note.title || note.name),
                  h('span', { className: 'asp-muteditem' }, stampText(note.updated))))))
          const todosSection = h('div', { key: 'todos' },
            h('div', { className: 'asp-label' }, t.recentTodos),
            todos.loaded !== true
              ? h('div', { className: 'asp-empty' }, t.notLoaded)
              : (todos.items || []).length === 0
                ? h('div', { className: 'asp-empty' }, t.todosEmpty)
                : h('div', { className: 'asp-sublist' }, todos.items.map(item => h('div', { key: item.id, className: 'asp-sublistitem' },
                  h('span', null, item.title),
                  h('span', { className: 'asp-muteditem' }, item.done ? t.doneTask : t.openTask)))))
          detail = h('div', { className: 'asp-detailbody' },
            h('dl', { className: 'asp-kv' },
              h('div', null, h('dt', null, t.template), h('dd', { className: 'asp-mono' }, employee.templateId || '—')),
              h('div', null, h('dt', null, t.group), h('dd', null, employee.group || '—')),
              h('div', null, h('dt', null, t.model), h('dd', { className: 'asp-mono' }, modelText)),
              h('div', null, h('dt', null, t.createdAt), h('dd', null, stampText(employee.createdAt))),
              h('div', null, h('dt', null, t.lastActivity), h('dd', null, stampText(employee.lastActivity && employee.lastActivity.at))),
              h('div', null, h('dt', null, t.wakeCount), h('dd', null, String(employee.wakeCount ?? 0))),
              h('div', null, h('dt', null, t.computer), h('dd', null, computer
                ? `${computer.backend} / ${modeText(t, computer.mode)} / ${computerStatusText(t, computer.status)}${computer.detail ? ` · ${computer.detail}` : ''}`
                : t.computerNone))),
            employee.currentTask && employee.currentTask.title
              ? h('div', null, h('div', { className: 'asp-label' }, t.currentTask),
                h('div', { className: 'asp-desc' }, employee.currentTask.title),
                h('div', { className: 'asp-muteditem' }, stampText(employee.currentTask.at)))
              : null,
            employee.skills && employee.skills.length > 0
              ? h('div', null, h('div', { className: 'asp-label' }, t.skills),
                h('div', { className: 'asp-inlinewrap' }, employee.skills.map(skill => h('span', { key: skill, className: 'asp-tag' }, skill))))
              : null,
            employee.context
              ? h('div', null, h('div', { className: 'asp-label' }, t.context), h('div', { className: 'asp-desc' }, employee.context))
              : null,
            journalSection,
            notesSection,
            todosSection,
            devMode === true ? h(RoleEditor, { key: 'editor', employee, t, call }) : null)
        }
        const groupName = employee.group || t.ungrouped
        const header = groupName === lastGroup
          ? null
          : h('div', { key: `group-${groupName}`, style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', margin: '14px 0 4px', fontWeight: 600 } },
            h('span', null, groupName),
            h('span', { className: 'asp-muteditem' }, String(employees.filter(item => (item.group || t.ungrouped) === groupName).length)))
        lastGroup = groupName
        return [header, h('section', { key: employee.id, className: 'asp-rostercard' }, head, summary, detail)]
      })))
    }

    /**
     * Backend + instance view for the computers page.
     *
     * @param {{ company: object, t: object, lang: string }} props props
     * @returns {object} React node
     */
    function ComputerView(props) {
      const { company, t, lang } = props
      const computers = company.computers || { loaded: false, backends: [], instances: [], priority: [] }
      const backends = Array.isArray(computers.backends) ? computers.backends : []
      const instances = Array.isArray(computers.instances) ? computers.instances : []
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
        h(Card, { title: t.backends, subtitle: computers.loaded === true ? (computers.priority || []).join(' → ') : t.notInstalled },
          computers.loaded !== true
            ? h('div', { className: 'asp-empty' }, computers.error || t.notInstalled)
            : h('div', { className: 'asp-backendgrid' }, backends.map(backend => h('div', { key: backend.id, className: 'asp-backend' },
              h('div', { className: 'asp-backendhead' },
                h('span', { className: 'asp-backendname' }, backend.id),
                h(Pill, { tone: backend.available === true ? 'ok' : backend.installed === true ? 'warn' : 'fail' },
                  backend.available === true ? t.computersAvailable : backend.installed === true ? t.unavailable : t.notInstalledShort)),
              h('div', { className: 'asp-backenddetail' }, `${t.mode}: ${modeText(t, backend.mode)}`),
              h('div', { className: 'asp-backenddetail' }, backend.detail || (backend.installed === true ? '—' : t.notInstalledShort)),
              h('div', { className: 'asp-backenddetail' },
                `${t.boundRoles}: ${(backend.boundRoleNames || backend.boundRoles || []).length === 0 ? '—' : (backend.boundRoleNames || backend.boundRoles || []).join(', ')}`),
              h('div', { className: 'asp-muteditem' }, `${t.lastProbe}: ${backend.lastProbe ? stampText(backend.lastProbe.at) : '—'}`))))),
        h(Card, { title: t.instances, subtitle: String(instances.length) },
          instances.length === 0
            ? h('div', { className: 'asp-empty' }, t.noComputers)
            : h('table', { className: 'asp-table' },
              h('thead', null, h('tr', null,
                h('th', null, t.roles),
                h('th', null, t.backends),
                h('th', null, t.mode),
                h('th', null, lang === 'en' ? 'Status' : '状态'),
                h('th', null, t.dataDir))),
              h('tbody', null, instances.map(instance => h('tr', { key: instance.roleId },
                h('td', null, instance.roleName || instance.roleId),
                h('td', { className: 'asp-mono' }, instance.backend || '—'),
                h('td', null, modeText(t, instance.mode)),
                h('td', null, h(Pill, { tone: instance.status === 'provisioned' ? 'ok' : instance.status === 'degraded' ? 'warn' : 'fail' },
                  instance.status === 'provisioned' ? t.provisioned : instance.status === 'degraded' ? t.degraded : t.notCreated)),
                h('td', { className: 'asp-mono' }, instance.detail || '—'))))))
      )
    }

    /**
     * Per-role note browser with on-demand full text.
     *
     * @param {{ company: object, t: object, lang: string, call: Function }} props props
     * @returns {object} React node
     */
    function NotesBrowser(props) {
      const { company, t, lang, call } = props
      const roles = (company.notes && Array.isArray(company.notes.byRole)) ? company.notes.byRole : []
      const [selected, setSelected] = useState(roles.length > 0 ? roles[0].roleId : '')
      const [expanded, setExpanded] = useState(null)
      const [body, setBody] = useState({ status: 'idle', name: '', content: '', error: '' })
      const requestRef = useRef(0)
      const view = roles.find(row => row.roleId === selected) || roles[0]

      useEffect(() => {
        requestRef.current += 1
        setExpanded(null)
        setBody({ status: 'idle', name: '', content: '', error: '' })
      }, [selected])

      /**
       * Open or close one note; the body is fetched only on open.
       *
       * @param {object} note note metadata
       * @returns {Promise<void>} resolves after the attempt
       */
      async function toggle(note) {
        if (expanded === note.name) {
          requestRef.current += 1
          setExpanded(null)
          return
        }
        const token = requestRef.current + 1
        requestRef.current = token
        setExpanded(note.name)
        setBody({ status: 'loading', name: note.name, content: '', error: '' })
        const result = await call('note.read', view.roleId, note.name)
        if (token !== requestRef.current) return
        // The Gateway wraps Host return values as `{ ok: true, value }`; the
        // Host method itself returns `{ ok, note }` or `{ ok: false, error }`.
        const payload = result && result.ok === true && result.value !== undefined ? result.value : result
        if (payload && payload.ok === true && payload.note) {
          setBody({ status: 'ready', name: note.name, content: String(payload.note.content ?? ''), error: '' })
          return
        }
        setBody({ status: 'error', name: note.name, content: '', error: errorText(payload, t) })
      }

      return h(Card, { title: t.notesBrowser, subtitle: t.notesBrowserHint,
        actions: roles.length > 0
          ? h('select', {
            className: 'asp-select', style: { width: 'auto' }, value: view.roleId,
            'aria-label': t.selectRole,
            onChange: event => setSelected(event.target.value),
          }, roles.map(row => h('option', { key: row.roleId, value: row.roleId }, `${row.roleName || row.roleId} (${row.count == null ? '—' : row.count})`)))
          : null },
      roles.length === 0
        ? h('div', { className: 'asp-empty' }, t.noEmployees)
        : view.loaded !== true
          ? h('div', { className: 'asp-empty' }, `${t.notesNotLoaded}${view.reason ? ` · ${view.reason}` : ''}`)
          : (view.notes || []).length === 0
            ? h('div', { className: 'asp-empty' }, t.notesEmpty)
            : h('div', { className: 'asp-notelist' }, view.notes.map(note => {
              const open = expanded === note.name
              return h('div', { key: note.name, className: 'asp-noteitem' },
                h('div', { className: 'asp-notehead' },
                  h('div', { style: { minWidth: 0 } },
                    h('div', { className: 'asp-notetitle' }, note.title || note.name),
                    h('div', { className: 'asp-muteditem' },
                      `${t.updatedAt}: ${stampText(note.updated)}`,
                      note.tags && note.tags.length > 0 ? ` · ${note.tags.join(', ')}` : ''),
                    note.summary ? h('div', { className: 'asp-notesummary' }, h('span', { className: 'asp-label' }, `${t.noteSummary}: `), note.summary) : null),
                  h(Btn, { variant: 'ghost', onClick: () => { void toggle(note) } }, open ? t.closeNote : t.openNote)),
                open ? h('div', { className: 'asp-notebody' },
                  body.status === 'loading'
                    ? h('div', { className: 'asp-empty' }, t.loadingNote)
                    : body.status === 'error'
                      ? h('div', { className: 'asp-err' }, `${t.noteLoadFailed}: ${body.error}`)
                      : h('pre', null, body.content)) : null)
            })))
    }


    /**
     * Page frame with the per-page "hide" action.
     *
     * @param {object} props frame props
     * @returns {object} React node
     */
    function PageFrame(props) {
      return h('div', { className: 'asp-page' },
        h('div', { className: 'asp-pagehead' },
          h('h2', { className: 'asp-cardtitle', style: { fontSize: '16px' } }, props.title),
          h('div', { className: 'asp-inline' },
            props.actions || null,
            props.hideable === false ? null : h(Btn, { variant: 'ghost', onClick: props.onHide }, props.t.hide))),
        props.children)
    }

    /**
     * Render the namespace form for one entry id when the describe result has it.
     *
     * @param {object} props props
     * @returns {object} React node
     */
    function NamespaceBlock(props) {
      const view = props.description && Array.isArray(props.description.namespaces)
        ? props.description.namespaces.find(row => row.ns === props.ns)
        : undefined
      if (!view) {
        return h(Card, { title: props.title }, h('div', { className: 'asp-empty' }, props.t.noData))
      }
      return h(Card, {
        title: props.title || (view.title ? view.title[props.lang] : props.ns),
        subtitle: props.ns,
        actions: h(Pill, { tone: view.available === true ? (view.source === 'settings' ? 'ok' : 'warn') : 'fail' },
          view.available !== true ? props.t.unavailable : (view.source === 'settings' ? props.t.sourceSettings : props.t.sourceConfig)),
      }, h(NamespaceForm, {
        view, ns: props.ns, call: props.call, t: props.t, lang: props.lang,
        disabled: props.description && props.description.writable === false,
        onSaved: props.onSaved, onConflict: props.onConflict,
      }))
    }

    // ---------------------------------------------------------------------
    // Company identity + the explicit task board (done vs stale)
    // ---------------------------------------------------------------------
    /**
     * One task status pill.
     *
     * `done` and `stale` must be distinguishable at a glance *and* in the DOM:
     * a timeout is not a delivery, so the two never share a class or a label.
     *
     * @param {{ status: string, t: object }} props status + dictionary
     * @returns {object} element
     */
    function TaskStatus(props) {
      const { status, t } = props
      const table = {
        done: { tone: 'ok', cls: 'asp-status-done', label: t.tasksDone },
        stale: { tone: 'warn', cls: 'asp-status-stale', label: t.tasksStale },
        in_progress: { tone: '', cls: 'asp-status-open', label: t.tasksOpen },
        failed: { tone: 'fail', cls: 'asp-status-failed', label: t.tasksFailed },
      }
      const entry = table[status] || { tone: '', cls: 'asp-status-unknown', label: String(status || 'unknown') }
      return h('span', { className: `asp-pill ${entry.cls}`, 'data-task-status': status }, entry.label)
    }

    /**
     * Company identity plus the task board.
     *
     * The day comes from the Host (`clock.json`), so an unknown clock renders as
     * a placeholder instead of "day 0".
     *
     * @param {{ company: object, t: object }} props company view + dictionary
     * @returns {object} element
     */
    function CompanyTasksCard(props) {
      const { company, t } = props
      const tasks = company.tasks || { rows: [], counts: {}, delivered: 0 }
      const rows = Array.isArray(tasks.rows) ? tasks.rows : []
      const counts = tasks.counts || {}
      const day = Number.isInteger(company.day) ? String(company.day) : null
      const name = company.name || 'AgentSoftware'
      // The episode label already carries both timelines (项目第 N 天（dayIndex=M）);
      // fall back to the calendar-only label for older Host snapshots.
      const episodeLabel = company.episode && typeof company.episode.label === 'string' && company.episode.label !== ''
        ? company.episode.label
        : null
      const dayLabel = episodeLabel !== null
        ? episodeLabel
        : (day === null ? null : String(t.companyDay || '%s').replace('%s', day))
      const title = dayLabel === null ? `${name} · ${t.tasks}` : `${name} · ${dayLabel} · ${t.tasks}`
      const subtitle = `${t.tasksDelivered} ${tasks.delivered == null ? (counts.done || 0) : tasks.delivered}` +
        ` · ${t.tasksStale} ${counts.stale == null ? 0 : counts.stale}` +
        (tasks.staleAfterHours == null ? '' : ` · >${tasks.staleAfterHours}h`)
      const head = h('thead', null, h('tr', null,
        h('th', null, '角色'), h('th', null, '任务'), h('th', null, '状态'), h('th', null, '时间')))
      const body = h('tbody', null, rows.map(row => h('tr', {
        key: row.id,
        className: row.status === 'stale' ? 'asp-row-stale' : undefined,
        'data-task-id': row.id,
      },
      h('td', null, row.roleName || row.roleId),
      h('td', null, row.title || row.id),
      h('td', null, h(TaskStatus, { status: row.status, t })),
      h('td', { className: 'asp-mono' }, row.completedVirtual || row.staleAt || row.startedVirtual || '—'))))
      const board = rows.length === 0
        ? h('div', { className: 'asp-empty' }, t.tasksNone)
        : h('table', { className: 'asp-table', 'data-table': 'company-tasks' }, head, body)
      const hint = (counts.stale || 0) > 0 ? h('div', { className: 'asp-hint' }, t.tasksStaleHint) : null
      return h(Card, { title, subtitle }, board, hint)
    }

    function OverviewPage(props) {
      const { snapshot, description, t, lang, call, onSaved, onConflict, onAction, onRefresh } = props
      const counts = (snapshot && snapshot.counts) || {}
      const company = companyOf(snapshot)
      const latest = counts.latestActivityAt ? stampText(counts.latestActivityAt) : '—'
      const clockValue = (serviceRow(snapshot, 'companyClock') || {}).value || {}
      return h(PageFrame, { title: t.overview, t, onHide: () => props.onHide('overview') },
        h(ClockStatus, { value: clockValue, lang }),
        h('div', { className: 'asp-grid' },
          statCard(t, t.employees, counts.employees == null ? '—' : counts.employees,
            `${t.online}: ${counts.onlineEmployees == null ? '—' : counts.onlineEmployees}`),
          statCard(t, t.working, counts.workingEmployees == null ? '—' : counts.workingEmployees,
            `${t.resting} ${counts.restingEmployees ?? 0} · ${t.offline} ${counts.offlineEmployees ?? 0} · ${t.retired} ${counts.retiredEmployees ?? 0}`),
          statCard(t, t.computers, counts.computerInstances == null ? '—' : counts.computerInstances,
            `${t.computersAvailable}: ${counts.backendsAvailable ?? 0}/${counts.backends ?? 0}`),
          statCard(t, t.backends, `${counts.backendsAvailable ?? 0}/${counts.backends ?? 0}`,
            `${t.computersMissing}: ${counts.backendsMissing ?? 0}`),
          statCard(t, t.notes, counts.notesTotal == null ? t.notLoaded : counts.notesTotal,
            company.notes && company.notes.loaded === true ? t.notesTotal : t.notesNotLoaded),
          statCard(t, t.todos, counts.todosTotalOpen == null ? t.notLoaded : counts.todosTotalOpen,
            `${lang === 'en' ? 'total' : '共'} ${counts.todosTotal == null ? '—' : counts.todosTotal}`),
          statCard(t, t.unread, counts.clientUnread, lang === 'en' ? 'client inbox' : '客户收件箱'),
          statCard(t, t.latestActivity, latest, `${t.companyActivity}: ${counts.activity ?? 0}`, true)),
        h(CompanyTasksCard, { company, t }),
        company.errors && company.errors.length > 0
          ? h(Banner, { tone: 'warn' }, `${t.loadFailed}: ${company.errors.slice(0, 3).map(entry => `${entry.source}${entry.roleId ? `/${entry.roleId}` : ''}: ${entry.message}`).join(' · ')}`)
          : null,
        h(ActivityCard, { company, snapshot, t, lang, onLoadMore: props.onLoadMore }),
        h(Card, { title: t.services, subtitle: `${(snapshot && snapshot.services ? snapshot.services.filter(row => row.ok).length : 0)}/${snapshot && snapshot.services ? snapshot.services.length : 0}`,
          actions: h('div', { className: 'asp-inline' },
            h(Btn, { onClick: () => onAction('health') }, t.health),
            h(Btn, { onClick: () => onAction('export') }, t.export),
            h(Btn, { onClick: onRefresh }, t.refresh)) },
          h('div', null, (snapshot && snapshot.services ? snapshot.services : []).map(row => h('div', { key: row.service, className: 'asp-row' },
            h('span', null, row[lang] || row.zh),
            h('span', { className: 'asp-inline' },
              h('span', { className: 'asp-mono asp-muted' }, row.service),
              h(ServiceStatus, { row, t })))))),
        h('div', { className: 'asp-grid' },
          h(NamespaceBlock, { ns: 'agent-software-core', description, t, lang, call, onSaved, onConflict }),
          h(NamespaceBlock, { ns: 'agent-software-app', description, t, lang, call, onSaved, onConflict })))
    }

    /**
     * @param {object} t text
     * @param {string} label label
     * @param {unknown} value value
     * @param {string} [sub] hint
     * @returns {object} card
     */
    function statCard(t, label, value, sub, small) {
      return h('div', { className: 'asp-card' },
        h(Stat, { label, value: value == null ? '—' : value, small: small === true }),
        sub ? h('div', { className: 'asp-hint' }, String(sub)) : null)
    }

    function ClockPage(props) {
      const { snapshot, t, lang, onAction, onHide } = props
      return h(PageFrame, { title: t.clock, t, onHide: () => onHide('clock') },
        h(ServiceCard, { row: serviceRow(snapshot, 'companyClock'), t, lang, snapshot, call: props.call, onAction }),
        h(NamespaceBlock, { ns: 'agent-software-clock', description: props.description, t, lang, call: props.call, onSaved: props.onSaved, onConflict: props.onConflict }))
    }

    function RolesPage(props) {
      const { snapshot, t, lang } = props
      const company = companyOf(snapshot)
      return h(PageFrame, { title: t.roles, t, onHide: () => onHide('roles') },
        h(Card, { title: t.roster, subtitle: t.rosterHint },
          h(EmployeeRoster, { company, t, lang, devMode: snapshot && snapshot.panel && snapshot.panel.devMode === true, call: props.call })),
        h(NamespaceBlock, { ns: 'agent-software-roles', description: props.description, t, lang, call: props.call, onSaved: props.onSaved, onConflict: props.onConflict }))
    }

    function ComputersPage(props) {
      const { snapshot, t, lang } = props
      const company = companyOf(snapshot)
      return h(PageFrame, { title: t.computers, t, onHide: () => onHide('computers') },
        h(ComputerView, { company, t, lang }),
        h(NamespaceBlock, { ns: 'agent-software-computers', description: props.description, t, lang, call: props.call, onSaved: props.onSaved, onConflict: props.onConflict }))
    }

    /**
     * Catalogue rows that belong on the tools page, in catalogue order.
     *
     * PANEL-3: the list is derived from the server's snapshot rows, each of
     * which carries the catalogue `page` (PANEL-9), so adding a package to
     * `catalog.js` makes it appear here with no client edit. The snapshot is
     * already filtered to `SNAPSHOT_TARGETS`, so the panel's own namespace
     * (which has no `panel()`) can never show up.
     *
     * @param {object} snapshot snapshot
     * @param {string} [page] page id to select
     * @returns {object[]} service rows for that page
     */
    function rowsForPage(snapshot, page) {
      if (!snapshot || !Array.isArray(snapshot.services)) return []
      return snapshot.services.filter(row => row && row.page === page)
    }

    /**
     * The single human window (v1): employee→human calls + human replies.
     *
     * @param {{ t: object, call: Function }} props props
     * @returns {object} React node
     */
    function CustomerWindow(props) {
      const { t, call } = props
      const [threads, setThreads] = useState([])
      const [selected, setSelected] = useState(null)
      const [messages, setMessages] = useState([])
      const [draft, setDraft] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [targets, setTargets] = useState([])
      const [target, setTarget] = useState('')
      const [mode, setMode] = useState('talk')
      const [lock, setLock] = useState({ active: false, roleId: null })

      const loadThreads = async () => {
        const result = await call('client.threads')
        if (result.ok === true) setThreads(Array.isArray(result.value?.threads) ? result.value.threads : [])
        else setError(`${t.customerLoadFailed}: ${result.error?.message ?? result.error?.code ?? 'unknown'}`)
      }
      const loadState = async () => {
        const result = await call('client.state')
        if (result.ok === true) {
          const value = result.value ?? {}
          setTargets(Array.isArray(value.targets) ? value.targets : [])
          setLock(value.lock && value.lock.active === true ? value.lock : { active: false, roleId: null })
          if (value.lock && value.lock.active === true && typeof value.lock.roleId === 'string') setTarget(value.lock.roleId)
        }
      }
      const loadThread = async roleId => {
        setSelected(roleId)
        const result = await call('client.thread', roleId)
        if (result.ok === true) setMessages(Array.isArray(result.value?.messages) ? result.value.messages : [])
        else setError(`${t.customerLoadFailed}: ${result.error?.message ?? result.error?.code ?? 'unknown'}`)
      }
      useEffect(() => { void loadThreads(); void loadState() }, [])
      const openRequest = [...messages].reverse().find(message => message.direction === 'to_client' && message.status === 'open')
      const send = async () => {
        if (draft.trim() === '' || busy) return
        if (target === '' && openRequest === undefined) return
        setBusy(true)
        const result = target !== ''
          ? await call('client.send', target, mode, draft.trim())
          : await call('client.reply', openRequest.requestId, draft.trim())
        setBusy(false)
        if (result.ok === true) {
          setDraft('')
          if (target !== '') setSelected(target)
          await loadThread(target !== '' ? target : selected)
          await loadThreads()
          await loadState()
        } else setError(`${t.customerLoadFailed}: ${result.error?.message ?? result.error?.code ?? 'unknown'}`)
      }
      const endChat = async () => {
        if (busy) return
        setBusy(true)
        const result = await call('client.end')
        setBusy(false)
        if (result.ok === true) { setTarget(''); await loadState(); await loadThreads() }
        else setError(`${t.customerLoadFailed}: ${result.error?.message ?? result.error?.code ?? 'unknown'}`)
      }
      const list = threads.length === 0
        ? h('div', { className: 'asp-empty' }, t.customerEmpty)
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '520px', overflow: 'auto' } },
          threads.map(thread => h(Btn, {
            key: thread.roleId,
            variant: thread.roleId === selected ? 'primary' : 'ghost',
            onClick: () => { void loadThread(thread.roleId) },
          }, `${thread.roleName}${thread.awaiting ? ' · ●' : ''}${thread.unread > 0 ? ` (${thread.unread})` : ''}`)))
      const targetOptions = targets.map(item => h('option', { key: item.roleId, value: item.roleId }, `${item.name} (${item.roleId}${item.group ? ` · ${item.group}` : ''})`))
      return h(PageFrame, { title: t.customer, t, onHide: props.onHide },
        error ? h(Banner, { tone: 'warn' }, error) : null,
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' } },
          h('span', { className: 'asp-label' }, t.customerTarget),
          h('select', { className: 'asp-select', style: { width: 'auto' }, value: target, onChange: event => setTarget(event.target.value) },
            h('option', { value: '' }, t.customerTargetReply),
            targetOptions),
          h('select', { className: 'asp-select', style: { width: 'auto' }, value: mode, onChange: event => setMode(event.target.value) },
            h('option', { value: 'talk' }, t.customerModeTalk),
            h('option', { value: 'email' }, t.customerModeEmail)),
          h(Btn, { variant: 'ghost', onClick: () => { void endChat() } }, t.customerEnd),
          lock.active ? h('span', { className: 'asp-muteditem' }, `${t.customerBusy}: ${lock.roleId}`) : null),
        h('div', { style: { display: 'grid', gridTemplateColumns: '260px 1fr', gap: '16px' } },
          h(Card, { title: t.customer }, list),
          h(Card, { title: selected ?? t.customerSelect },
            messages.length === 0
              ? h('div', { className: 'asp-empty' }, selected === null ? t.customerSelect : t.customerNoOpen)
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '420px', overflow: 'auto' } },
                messages.map(message => h('div', {
                  key: message.id,
                  style: {
                    alignSelf: message.direction === 'from_client' ? 'flex-end' : 'flex-start',
                    maxWidth: '80%',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: message.direction === 'from_client' ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
                    border: '1px solid var(--dsw-alias-border-l1)',
                  },
                }, message.body))),
            (openRequest === undefined && target === '')
              ? h('div', { className: 'asp-hint' }, targets.length === 0 ? t.customerNoTargets : t.customerNoOpen)
              : h('div', { style: { marginTop: '12px', display: 'flex', gap: '8px' } },
                h('textarea', {
                  className: 'asp-input',
                  rows: 2,
                  style: { flex: 1 },
                  placeholder: t.customerReply,
                  value: draft,
                  onChange: event => setDraft(event.target.value),
                }),
                h(Btn, { variant: 'primary', onClick: () => { void send() } }, busy ? '…' : (target !== '' ? t.customerSendClient : t.customerSend))))),
      )
    }

    function ToolsPage(props) {
      const { snapshot, t, lang } = props
      const company = companyOf(snapshot)
      const rows = rowsForPage(snapshot, 'tools')
      return h(PageFrame, { title: t.tools, t, onHide: () => onHide('tools') },
        h(NotesBrowser, { company, t, lang, call: props.call }),
        rows.map(row => h('div', { key: row.entryId, style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
          h(ServiceCard, { row, t, lang, snapshot, call: props.call, onAction: props.onAction }),
          h(NamespaceBlock, { ns: row.entryId, description: props.description, t, lang, call: props.call, onSaved: props.onSaved, onConflict: props.onConflict }))))
    }

    // ---------------------------------------------------------------------
    // Settings page
    // ---------------------------------------------------------------------
    function SettingsPage(props) {
      const { snapshot, description, t, lang, call, onSaved, onConflict, onRefresh } = props
      const panelView = description && Array.isArray(description.namespaces)
        ? description.namespaces.find(row => row.ns === 'agent-software-panel')
        : undefined
      const hidden = (snapshot && snapshot.panel && Array.isArray(snapshot.panel.hiddenPanels))
        ? snapshot.panel.hiddenPanels
        : []
      const pages = (snapshot && snapshot.panel && Array.isArray(snapshot.panel.pages)) ? snapshot.panel.pages : []
      const devMode = snapshot && snapshot.panel ? snapshot.panel.devMode === true : false

      /**
       * Persist one panel config field through the same settings proxy.
       *
       * @param {string} field field key
       * @param {unknown} value value
       * @returns {Promise<void>} resolves after the write
       */
      async function writePanel(field, value) {
        if (!panelView) return
        const result = await call('settings.mutate', 'agent-software-panel', [{ op: 'set', path: [field], value }], panelView.revision)
        if (result.ok === true) {
          onSaved(result.value)
          onRefresh()
          return
        }
        if (result.error && result.error.code === 'settings/conflict') {
          onConflict({
            ns: 'agent-software-panel',
            actual: result.error.details && typeof result.error.details.actual === 'number' ? result.error.details.actual : undefined,
            retry: async revision => {
              const retry = await call('settings.mutate', 'agent-software-panel', [{ op: 'set', path: [field], value }], revision)
              if (retry.ok === true) {
                onSaved(retry.value)
                onRefresh()
                return true
              }
              return false
            },
          })
        }
      }

      /**
       * Toggle one page.
       *
       * @param {string} id page id
       * @returns {Promise<void>} resolves after the write
       */
      async function togglePage(id) {
        const next = hidden.includes(id) ? hidden.filter(item => item !== id) : hidden.concat(id)
        await writePanel('hiddenPanels', next)
      }

      const rows = description && Array.isArray(description.namespaces) ? description.namespaces : []
      const namespaceRows = rows.map(view => h('div', { key: view.ns, className: 'asp-row' },
        h('span', { className: 'asp-inline' },
          h('span', null, view.title ? view.title[lang] : view.ns),
          h('span', { className: 'asp-mono asp-hint' }, view.ns)),
        h('span', { className: 'asp-inline' },
          h(Pill, { tone: view.available === true ? (view.source === 'settings' ? 'ok' : 'warn') : 'fail' },
            view.available === true ? (view.source === 'settings' ? t.sourceSettings : t.sourceConfig) : t.unavailable),
          props.onGoPage
            ? h(Btn, { variant: 'ghost', onClick: () => props.onGoPage(pageOfNamespace(view.ns, view.page)) }, t.goPage)
            : null)))

      return h(PageFrame, { title: t.settings, t, hideable: false },
        h(Card, { title: t.visibility, subtitle: t.visibilityHint },
          pages.filter(page => page.id !== 'dev' && page.id !== 'settings').map(page => h('label', { key: page.id, className: 'asp-check' },
            h('input', {
              type: 'checkbox',
              checked: !hidden.includes(page.id),
              onChange: () => { void togglePage(page.id) },
            }),
            h('span', null, page[lang] || page.zh),
            h('span', { className: 'asp-mono asp-hint' }, page.id))),
          h('div', { className: 'asp-inline' },
            h(Btn, { onClick: () => { void writePanel('hiddenPanels', []) }, disabled: hidden.length === 0 }, t.showAll)),
          h('div', { className: 'asp-hint' }, t.hideDev)),
        h(Card, { title: t.devMode },
          h('div', { className: 'asp-inline' },
            h(Switch, { checked: devMode, label: devMode ? 'on' : 'off', onChange: value => { void writePanel('devMode', value) } }),
            h('span', { className: 'asp-desc' }, t.devModeHint))),
        h(Card, { title: t.allConfigs }, h('div', null, namespaceRows)),
        panelView
          ? h(Card, { title: t.ownConfig, subtitle: 'agent-software-panel' },
            h(NamespaceForm, {
              view: panelView, ns: 'agent-software-panel', call, t, lang,
              disabled: description.writable === false,
              onSaved, onConflict,
            }))
          : null)
    }

    /**
     * Page that hosts one namespace's form.
     *
     * PANEL-9: the page comes from the catalogue row the server sent with the
     * description (`view.page`), so adding a package to `catalog.js` is enough
     * to route it — the client keeps no table of its own. The fallback only
     * covers a namespace whose row is missing the field (an older server or a
     * hand-built view); `tools` is the catch-all because most tool packages
     * live there.
     *
     * @param {string} ns namespace
     * @param {string} [page] server-supplied page id
     * @returns {string} page id
     */
    function pageOfNamespace(ns, page) {
      if (typeof page === 'string' && page !== '') return page
      if (ns === 'agent-software-panel') return 'settings'
      if (ns === 'agent-software-core' || ns === 'agent-software-app') return 'overview'
      if (ns === 'agent-software-clock') return 'clock'
      if (ns === 'agent-software-roles') return 'roles'
      if (ns === 'agent-software-computers') return 'computers'
      return 'tools'
    }

    // ---------------------------------------------------------------------
    // Developer page
    // ---------------------------------------------------------------------
    function DevPage(props) {
      const { snapshot, t, lang, call, onRefresh } = props
      const [raw, setRaw] = useState(null)
      const [log, setLog] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [confirm, setConfirm] = useState('')
      const [tickDone, setTickDone] = useState(null)
      const [importFile, setImportFile] = useState('company.json')
      const [importText, setImportText] = useState('')
      const [preview, setPreview] = useState(null)
      const [resetTarget, setResetTarget] = useState('company')
      const [resetRole, setResetRole] = useState('')
      const [resetDone, setResetDone] = useState(null)
      const confirmed = confirm.trim() === CONFIRM_WORD

      /**
       * Run one developer call.
       *
       * @param {string} op operation
       * @param {object} payload payload
       * @returns {Promise<object|null>} value or null
       */
      async function run(op, payload) {
        setBusy(op)
        setError('')
        const result = await call('dev', op, payload || {})
        setBusy('')
        if (result.ok === true) return result.value
        setError(errorText(result, t))
        return null
      }

      async function loadRaw() {
        const value = await run('raw', {})
        if (value) setRaw(value)
      }

      async function loadLog() {
        const value = await run('logTail', {})
        if (value) setLog(value)
      }

      async function forceTick() {
        const value = await run('tick.force', { confirm })
        if (value) {
          setTickDone(value.now)
          onRefresh()
        }
      }

      async function previewImport() {
        const value = await run('import.preview', { file: importFile, json: importText })
        if (value) setPreview(value)
      }

      async function applyImport() {
        if (!preview) return
        const value = await run('import.apply', { previewId: preview.previewId, confirm })
        if (value) {
          setPreview(null)
          setImportText('')
          onRefresh()
        }
      }

      // Load the read-only dump once when the developer page opens; the
      // buttons refresh it on demand and after each dangerous action.
      useEffect(() => { void loadRaw() }, [])

      async function runReset() {
        const payload = { target: resetTarget, confirm }
        if (resetTarget === 'role-todos' || resetTarget === 'role-reminders') payload.roleId = resetRole
        const value = await run('reset', payload)
        if (value) {
          setResetDone(value)
          onRefresh()
        }
      }

      return h(PageFrame, { title: t.dev, t, hideable: false, actions: h(Btn, { onClick: loadRaw }, t.rawTitle) },
        error ? h(Banner, { tone: 'error' }, error) : null,
        h(Card, { title: t.rawTitle, subtitle: raw ? raw.generatedAt : '',
          actions: h('div', { className: 'asp-inline' },
            h(Btn, { onClick: loadRaw, disabled: busy !== '' }, t.refresh),
            h(Btn, { onClick: loadLog, disabled: busy !== '' }, t.loadLog)) },
          raw
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
              h('div', { className: 'asp-grid' },
                h(Stat, { label: 'node', value: raw.env.node, small: true }),
                h(Stat, { label: 'platform', value: `${raw.env.platform}/${raw.env.arch}`, small: true }),
                h(Stat, { label: 'DSH_HOME', value: raw.env.dshHome, small: true }),
                h(Stat, { label: 'pid', value: String(raw.env.pid), small: true })),
              h('div', { className: 'asp-hint' }, `${t.contract}: ${raw.contracts.remote.namespace} · ${raw.contracts.remote.methods.join(', ')}`),
              h('div', { className: 'asp-hint' }, `${t.confirmWord}: ${raw.contracts.confirmWord}`),
              raw.settingsAutoPages
                ? h('div', null,
                  h('div', { className: 'asp-label' }, t.autoPages),
                  h('div', { className: 'asp-hint' },
                    raw.settingsAutoPages.available
                      ? `${raw.settingsAutoPages.pages.length} page(s) in ctx.settings.describe()`
                      : 'ctx.settings unavailable'),
                  raw.settingsAutoPages.managed.map(row => h('div', { key: row.ns, className: 'asp-row' },
                    h('span', { className: 'asp-mono' }, row.ns),
                    h('span', { className: 'asp-inline' },
                      h(Pill, { tone: row.listed && row.autoGenerate ? 'warn' : 'ok' },
                        row.listed ? `autoGenerate=${row.autoGenerate}` : 'not listed')))))
                : null,
              raw.unknownKinds.length > 0
                ? h('div', null, h('div', { className: 'asp-label' }, t.unknownKinds),
                  raw.unknownKinds.map((kind, index) => h('div', { key: `${kind.ns}-${index}`, className: 'asp-row' },
                    h('span', { className: 'asp-mono' }, `${kind.ns} · ${kind.path || '$'}`),
                    h('span', { className: 'asp-mono asp-muted' }, kind.type))))
                : h('div', { className: 'asp-hint' }, `${t.unknownKinds}: 0`),
              h('div', null, raw.services.map(row => h('details', { key: row.service, className: 'asp-details' },
                h('summary', null, `${row.service} ${row.present ? '' : '· missing'}`),
                h(JsonBlock, { value: row.raw })))),
              h('div', null, h('div', { className: 'asp-label' }, t.timeline),
                h(JsonBlock, { value: raw.timeline })),
              h('div', null, h('div', { className: 'asp-label' }, t.audit),
                h(JsonBlock, { value: raw.audit })))
            : h('div', { className: 'asp-empty' }, t.noData)),
        log
          ? h(Card, { title: t.logTail, subtitle: log.log.file || log.log.note || '' },
            log.log.lines.length === 0
              ? h('div', { className: 'asp-empty' }, log.log.note || t.noData)
              : h(JsonBlock, { value: log.log.lines.join('\n') }),
            h('div', { className: 'asp-label' }, t.audit),
            h(JsonBlock, { value: log.audit }))
          : null,
        h('div', { className: 'asp-devbox' },
          h('div', { className: 'asp-label' }, t.devWarning),
          h('div', { className: 'asp-field' },
            h(FieldLabel, { label: `${t.confirmWord} — ${CONFIRM_WORD}`, meta: null }),
            h('input', {
              className: 'asp-input', value: confirm, placeholder: CONFIRM_WORD,
              onChange: event => setConfirm(event.target.value),
            }),
            h('div', { className: 'asp-hint' }, t.confirmHint)),
          h('div', { className: 'asp-inline' },
            h(Btn, { variant: 'danger', disabled: !confirmed || busy !== '', onClick: forceTick }, t.tickForce),
            tickDone ? h('span', { className: 'asp-hint' }, String(tickDone.iso || tickDone.time)) : null),
          h('div', { className: 'asp-label' }, t.importTitle),
          h('div', { className: 'asp-fields' },
            h('div', { className: 'asp-field' },
              h(FieldLabel, { label: t.importFile }),
              h('input', { className: 'asp-input asp-mono', value: importFile, onChange: event => setImportFile(event.target.value) })),
            h('div', { className: 'asp-field wide' },
              h(FieldLabel, { label: t.importJson }),
              h('textarea', {
                className: 'asp-textarea', rows: 6, value: importText,
                onChange: event => setImportText(event.target.value),
              }))),
          h('div', { className: 'asp-inline' },
            h(Btn, { disabled: busy !== '' || importText.trim() === '', onClick: previewImport }, t.preview),
            preview ? h(Btn, { variant: 'danger', disabled: !confirmed || busy !== '', onClick: applyImport }, t.applyImport) : null),
          preview ? h('div', { className: 'asp-details' },
            h('div', { className: 'asp-label' }, `${t.previewTitle} · ${preview.file}`),
            h('div', { className: 'asp-hint' }, `${t.backup}: ${preview.backup ? preview.backup.path : '—'}`),
            h(JsonBlock, { value: preview.diff })) : null,
          h('div', { className: 'asp-label' }, t.resetTitle),
          h('div', { className: 'asp-inline' },
            h('select', { className: 'asp-select', style: { width: 'auto' }, value: resetTarget, onChange: event => setResetTarget(event.target.value) },
              (props.contract && props.contract.resets ? props.contract.resets : [
                { id: 'company' }, { id: 'groups' }, { id: 'clock-timers' }, { id: 'role-todos' }, { id: 'role-reminders' },
              ]).map(row => h('option', { key: row.id, value: row.id }, row.id))),
            (resetTarget === 'role-todos' || resetTarget === 'role-reminders')
              ? h('input', { className: 'asp-input', style: { width: '220px' }, placeholder: t.roleId, value: resetRole, onChange: event => setResetRole(event.target.value) })
              : null,
            h(Btn, { variant: 'danger', disabled: !confirmed || busy !== '', onClick: runReset }, t.runReset)),
          resetDone ? h('div', { className: 'asp-hint' }, `${t.backup}: ${resetDone.backup ? resetDone.backup.path : '—'}`) : null))
    }

    // ---------------------------------------------------------------------
    // Panel root
    // ---------------------------------------------------------------------
    function Panel(props) {
      const { call, t, lang } = props
      const [state, setState] = useState({ status: 'loading', snapshot: null, description: null, error: '' })
      const [tab, setTab] = useState('overview')
      // PANEL-4: the role the tool cards are scoped to. `null` means "let the
      // Host pick" (it returns the first role), which is what the panel used to
      // send unconditionally — that is why switching roles never changed any
      // data: the request never carried the selection.
      const [roleId, setRoleId] = useState(null)
      // PANEL-7: the activity stream is paged. The cursor is opaque and only
      // ever echoed back. It is held as a primitive string rather than an
      // options object: an object literal in `reload`'s dependency array is a
      // new reference on every render, which would refetch forever.
      const [activityCursor, setActivityCursor] = useState('')
      const [banner, setBanner] = useState(null)
      const [actionBusy, setActionBusy] = useState('')
      const [resetToken, setResetToken] = useState(0)
      const busyRef = useRef(false)

      const reload = useCallback(async function reload(quiet) {
        if (busyRef.current) return
        busyRef.current = true
        if (quiet !== true) setState(previous => ({ ...previous, status: previous.snapshot ? 'ready' : 'loading' }))
        const paging = activityCursor === '' ? {} : { activityCursor }
        const results = await Promise.all([call('snapshot', roleId, paging), call('settings.describe')])
        busyRef.current = false
        const [snapshotResult, describeResult] = results
        if (snapshotResult.ok !== true) {
          setState(previous => ({ ...previous, status: 'error', error: errorText(snapshotResult, t) }))
          return
        }
        if (describeResult.ok !== true) {
          setState(previous => ({
            ...previous, status: 'ready', snapshot: snapshotResult.value, description: previous.description,
            error: errorText(describeResult, t),
          }))
          return
        }
        setState({ status: 'ready', snapshot: snapshotResult.value, description: describeResult.value, error: '' })
      }, [call, t, roleId, activityCursor])

      useEffect(() => {
        void reload(false)
      }, [reload])

      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          void reload(true)
        }, 4000)
        return () => clearInterval(timer)
      }, [reload])

      const snapshot = state.snapshot
      const description = state.description
      const pages = (snapshot && snapshot.panel && Array.isArray(snapshot.panel.pages)) ? snapshot.panel.pages : []
      const hidden = (snapshot && snapshot.panel && Array.isArray(snapshot.panel.hiddenPanels)) ? snapshot.panel.hiddenPanels : []
      const devMode = snapshot && snapshot.panel ? snapshot.panel.devMode === true : false
      const visible = pages.filter(page => page.id === 'settings' || !hidden.includes(page.id))
        .filter(page => page.id !== 'dev' || devMode)
      // The selected tab wins only while it is visible; a hidden or absent page
      // falls back to the first visible one without latching the fallback into
      // state (which would keep the panel on Settings before the first load).
      const active = visible.some(page => page.id === tab) ? tab : (visible[0] ? visible[0].id : 'overview')

      /**
       * Merge one fresh namespace view into the description.
       *
       * @param {object} view namespace view
       * @returns {void}
       */
      function onSaved(view) {
        if (!view) return
        setState(previous => {
          if (!previous.description) return previous
          const namespaces = previous.description.namespaces.map(row => (row.ns === view.ns ? view : row))
          return { ...previous, description: { ...previous.description, namespaces } }
        })
        setBanner({ tone: 'ok', text: t.saved })
      }

      /**
       * Show the conflict banner with overwrite/discard actions.
       *
       * @param {{ ns: string, actual?: number, retry: (revision: number) => Promise<boolean> }} conflict conflict handlers
       * @returns {void}
       */
      function onConflict(conflict) {
        setBanner({
          tone: 'warn',
          text: `${t.conflict} ${t.conflictHint}`,
          actions: [
            h(Btn, {
              key: 'overwrite',
              variant: 'danger',
              onClick: async () => {
                let revision = typeof conflict.actual === 'number' ? conflict.actual : undefined
                if (revision === undefined) {
                  const fresh = await call('settings.describe')
                  const view = fresh.ok === true
                    ? fresh.value.namespaces.find(row => row.ns === conflict.ns)
                    : undefined
                  revision = view ? view.revision : undefined
                }
                if (revision === undefined) {
                  setBanner({ tone: 'error', text: t.errorTitle })
                  return
                }
                const ok = await conflict.retry(revision)
                if (ok) setBanner({ tone: 'ok', text: t.saved })
                else setBanner({ tone: 'error', text: t.errorTitle })
              },
            }, t.overwrite),
            h(Btn, {
              key: 'discard',
              onClick: () => {
                setBanner(null)
                // Remount the active page so every draft on it is dropped and
                // the form re-seeds from the freshly read values.
                setResetToken(value => value + 1)
                void reload(false)
              },
            }, t.discard),
          ],
        })
      }

      /**
       * Run one safe action and refresh.
       *
       * @param {string} name action
       * @returns {Promise<void>} resolves after the attempt
       */
      async function onAction(name) {
        setActionBusy(name)
        const result = await call('action', name, {})
        setActionBusy('')
        if (result.ok !== true) {
          setBanner({ tone: 'error', text: errorText(result, t) })
          return
        }
        if (name === 'export' && result.value && result.value.json) {
          try {
            const blob = new Blob([result.value.json], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const anchor = document.createElement('a')
            anchor.href = url
            anchor.download = result.value.filename || 'agent-software-config.json'
            anchor.click()
            setTimeout(() => URL.revokeObjectURL(url), 2000)
            setBanner({ tone: 'ok', text: `${t.export}: ${result.value.filename}` })
          } catch (error) {
            setBanner({ tone: 'error', text: String(error && error.message || error) })
          }
          return
        }
        if (name === 'health' && result.value && result.value.health) {
          const report = result.value.health
          setBanner({ tone: report.ok ? 'ok' : 'warn', text: `${t.health}: ${report.summary}` })
          return
        }
        setBanner({ tone: 'ok', text: t.saved })
        void reload(true)
      }

      /**
       * Hide one page through the panel's own config.
       *
       * @param {string} id page id
       * @returns {Promise<void>} resolves after the write
       */
      async function hidePage(id) {
        if (id === 'settings') return
        const next = hidden.includes(id) ? hidden : hidden.concat(id)
        const panelView = description && Array.isArray(description.namespaces)
          ? description.namespaces.find(row => row.ns === 'agent-software-panel')
          : undefined
        const result = await call('settings.mutate', 'agent-software-panel', [{ op: 'set', path: ['hiddenPanels'], value: next }], panelView ? panelView.revision : undefined)
        if (result.ok !== true) {
          setBanner({ tone: 'error', text: errorText(result, t) })
          return
        }
        setBanner({ tone: 'ok', text: `${t.hide}: ${id}` })
        void reload(true)
      }

      if (state.status === 'loading') {
        return h('div', { className: 'asp-shell' },
          h('div', { className: 'asp-scroll' }, h('div', { className: 'asp-pagebody' },
            h('div', { className: 'asp-empty' }, t.loading))))
      }
      if (state.status === 'error' && !snapshot) {
        return h('div', { className: 'asp-shell' },
          h('div', { className: 'asp-scroll' }, h('div', { className: 'asp-pagebody' },
            h(Banner, { tone: 'error' },
              `${t.errorTitle}: ${state.error}`,
              h(Btn, { onClick: () => reload(false) }, t.retry)))))
      }

      // PANEL-4: the role selector. `snapshot.roleId` is the role the Host
      // actually scoped this payload to, so the select reflects reality even
      // before the user picks (first load, or a role that just retired).
      const roleIds = Array.isArray(snapshot?.roleIds) ? snapshot.roleIds : []
      const activeRole = typeof snapshot?.roleId === 'string' && snapshot.roleId !== ''
        ? snapshot.roleId
        : (roleId ?? '')
      const rolePicker = roleIds.length === 0 ? null : h('label', { className: 'asp-inline' },
        h('span', { className: 'asp-hint' }, t.selectRole),
        h('select', {
          className: 'asp-select',
          style: { width: 'auto' },
          value: activeRole,
          onChange: event => setRoleId(event.target.value === '' ? null : event.target.value),
        }, roleIds.map(id => h('option', { key: id, value: id }, id))))

      const common = {
        snapshot, description, t, lang, call, onSaved, onConflict, onAction,
        onRefresh: () => { void reload(false) },
        onHide: hidePage,
        onGoPage: id => setTab(id),
        roleId: activeRole,
        roleIds,
        onLoadMore: cursor => setActivityCursor(typeof cursor === 'string' ? cursor : ''),
        onRoleChange: id => setRoleId(id === '' || id === null || id === undefined ? null : id),
      }

      let page
      switch (active) {
        case 'clock': page = h(ClockPage, common); break
        case 'roles': page = h(RolesPage, common); break
        case 'computers': page = h(ComputersPage, common); break
        case 'customer': page = h(CustomerWindow, common); break
        case 'tools': page = h(ToolsPage, common); break
        case 'settings': page = h(SettingsPage, common); break
        case 'dev': page = devMode ? h(DevPage, { ...common, contract: undefined }) : h(Banner, { tone: 'warn' }, t.devRequired); break
        default: page = h(OverviewPage, common)
      }

      return h('div', { className: 'asp-shell' },
        h('div', { className: 'asp-top' },
          h('div', { className: 'asp-header' },
            h('div', null,
              h('h1', { className: 'asp-title' }, t.panel),
              h('p', { className: 'asp-sub' },
                `${snapshot && snapshot.generatedAt ? snapshot.generatedAt : ''}${snapshot && snapshot.roleId ? ` · role=${snapshot.roleId}` : ''}`)),
            h('div', { className: 'asp-inline' },
              rolePicker,
              h(Btn, { onClick: () => reload(false), disabled: actionBusy !== '' }, t.refresh))),
          state.error ? h(Banner, { tone: 'error' }, state.error) : null,
          banner ? h(Banner, { tone: banner.tone, actions: banner.actions }, banner.text) : null,
          h('div', { className: 'asp-tabs', role: 'tablist' }, visible.map(page => h('button', {
            key: page.id,
            type: 'button',
            role: 'tab',
            className: 'asp-tab',
            'data-active': active === page.id ? 'true' : undefined,
            'aria-selected': active === page.id ? 'true' : 'false',
            onClick: () => setTab(page.id),
          }, page[lang] || page.zh)))),
        h('div', {
          className: 'asp-scroll',
          tabIndex: 0,
          role: 'region',
          'aria-label': t.panel,
        }, h('div', { key: `${active}-${resetToken}`, className: 'asp-pagebody' }, page)))
    }

    // ---------------------------------------------------------------------
    // Settings-section escape hatch (independent of the panel Remote)
    // ---------------------------------------------------------------------
    /**
     * DSH Settings section that edits the panel's two volatile fields through
     * `ctx.configForms`, not through the panel's own Remote namespace.
     *
     * @param {object} props slot props
     * @returns {object} React node
     */
    function PanelSettingsSection(props) {
      const { t, form } = props
      const subscribe = useCallback(callback => form.subscribe(callback), [form])
      const snapshot = useSyncExternalStore(subscribe, () => form.getSnapshot(), () => form.getSnapshot())
      const [message, setMessage] = useState('')
      const value = snapshot.value || {}
      const hidden = Array.isArray(value.hiddenPanels) ? value.hiddenPanels : []
      const devMode = value.devMode === true
      const loading = snapshot.status === 'loading'

      /**
       * Write one field through DSH's own settings form.
       *
       * @param {string} field field name
       * @param {unknown} next value
       * @returns {Promise<void>} resolves after the attempt
       */
      async function write(field, next) {
        setMessage('')
        try {
          const ok = await form.set(field, next)
          setMessage(ok ? t('escapeSaved') : t('escapeFailed'))
        } catch (error) {
          setMessage(`${t('escapeFailed')}: ${String((error && error.message) || error)}`)
        }
      }

      /**
       * Toggle one page id in hiddenPanels.
       *
       * @param {string} id page id
       * @returns {Promise<void>} resolves after the write
       */
      async function toggle(id) {
        const next = hidden.includes(id) ? hidden.filter(item => item !== id) : hidden.concat(id)
        await write('hiddenPanels', next)
      }

      const pages = [
        ['overview', 'overview'],
        ['clock', 'clock'],
        ['roles', 'roles'],
        ['computers', 'computers'],
        ['tools', 'tools'],
      ]

      return h('div', { className: 'asp-root', style: { maxWidth: '720px', paddingTop: '8px' } },
        h('h2', { className: 'asp-title' }, t('escapeHatch')),
        h('p', { className: 'asp-sub' }, t('escapeHatchHint')),
        loading
          ? h('div', { className: 'asp-empty' }, t('escapeLoading'))
          : h('div', { className: 'asp-card' },
            h('h3', { className: 'asp-cardtitle' }, t('visibility')),
            pages.map(([id, key]) => h('label', { key: id, className: 'asp-check' },
              h('input', {
                type: 'checkbox',
                checked: !hidden.includes(id),
                onChange: () => { void toggle(id) },
              }),
              h('span', null, t(key)),
              h('span', { className: 'asp-mono asp-hint' }, id))),
            h('div', { className: 'asp-inline' },
              h(Btn, { onClick: () => { void write('hiddenPanels', []) }, disabled: hidden.length === 0 }, t('showAll'))),
            h('div', { style: { height: '10px' } }),
            h('h3', { className: 'asp-cardtitle' }, t('devMode')),
            h('div', { className: 'asp-inline' },
              h(Switch, { checked: devMode, label: devMode ? 'on' : 'off', onChange: next => { void write('devMode', next) } }),
              h('span', { className: 'asp-hint' }, t('devModeHint')))),
        message ? h('div', { className: 'asp-hint' }, message) : null)
    }

    // ---------------------------------------------------------------------
    // Apply
    // ---------------------------------------------------------------------
    function PanelIcon(props) {
      const size = props && props.size ? props.size : 18
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true,
        style: { display: 'block' },
      }, h('path', {
        fill: 'currentColor', fillRule: 'evenodd',
        d: 'M9 30V13.2l9-5.7 9 5.7V30H9Zm3.4-13.4h2.8v2.8h-2.8v-2.8Zm5.6 0h2.8v2.8H18v-2.8Zm5.6 0H26v2.8h-2.4v-2.8ZM16.6 22h2.8v2.8h-2.8V22Zm5.8 0H25v2.8h-2.6V22Zm-8.4 0H17v2.8h-3V22Zm-1.6 4.2h2.8V30h-2.8v-3.8Zm5.2 0h2.8V30h-2.8v-3.8Z',
      }))
    }

    /** Pure helpers exposed to Node tests; the browser ignores unknown exports. */
    const __test = {
      pages: { OverviewPage, CompanyTasksCard, TaskStatus, EmployeeRoster, RolesPage, ClockStatus },
      fieldsOf, fieldKind, resolveNode, rootNode, enumOptions, initialDraft, draftFor, fromDraft,
      opFor, buildOps, buildPatch, validateRegexLines, isRegexField, leafPaths, pathKey, samePath,
      labelFor, TEXT, companyOf, stampText, stateTone, stateText, modeText, computerStatusText, activityTypeText, activitySummary, phaseText,
      clockStatusOf,
      rowsForPage,
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      PANEL_ID,
      __test,
      async apply(ctx) {
        const disposeLocale = ctx.locale.register(NS, TEXT)
        ctx.effect(() => disposeLocale, 'agent-software-panel: dictionaries')
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.plugin = 'agent-software-panel'
          style.textContent = CSS
          document.head.append(style)
          return () => { style.remove() }
        }, 'agent-software-panel: styles')
        const t = ctx.locale.bind(NS)

        // Register the Host's namespace for this browser session. The Host
        // resolves the methods through its source-mode markers; the client
        // descriptors only declare signatures and wire fields.
        const mountState = { error: '' }
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          try {
            await ctx.remote.$mount({ package: 'agent-software-panel', descriptors: DESCRIPTORS })
          } catch (error) {
            mountState.error = String((error && error.message) || error)
            ctx.logger?.warn?.(`agent-software-panel: remote mount failed: ${mountState.error}`)
          }
        }
        const call = createCall(ctx, mountState)
        const subscribeLocale = callback => ctx.locale.subscribe(callback)
        const localeSnapshot = () => ctx.locale.getSnapshot().active
        const language = () => (localeSnapshot() === 'zh' ? 'zh' : 'en')

        /**
         * Reactive language hook for the panel component.
         *
         * @returns {'zh'|'en'} language
         */
        function useLanguage() {
          const active = useSyncExternalStore(subscribeLocale, localeSnapshot, localeSnapshot)
          return active === 'zh' ? 'zh' : 'en'
        }

        function PanelRoot() {
          const lang = useLanguage()
          // `t` here is the dictionary for the active language: every `t.foo`
          // read in the panel is a plain object lookup, not a locale call.
          return h(Panel, { call, t: TEXT[lang], lang })
        }

        ctx.effect(() => {
          const disposers = [
            ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              locale: NS,
              label: () => ctx.locale.bind(NS)('panel'),
            }, PanelIcon)),
            ctx.slots.inject('main', () => ctx.slots.register({
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            }, PanelRoot)),
            ctx.slots.inject('settings.section', () => {
              const forms = ctx.get('configForms')
              if (forms === undefined || forms === null) return () => {}
              const form = forms.get('agent-software-panel')
              if (form === undefined || form === null) return () => {}
              return ctx.slots.register({
                name: 'settings.section',
                id: PANEL_ID,
                order: 40,
                label: () => ctx.locale.bind(NS)('settingsSection'),
                locale: NS,
                inject: () => ({ form }),
              }, PanelSettingsSection)
            }),
            ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
              name: 'settings.section.icon',
              id: PANEL_ID,
              locale: NS,
            }, PanelIcon)),
          ]
          return () => {
            for (const dispose of disposers) {
              try { dispose() } catch {}
            }
          }
        }, 'agent-software-panel: sidebar + main')
      },
    }
  },
})
