/**
 * Subagent manager, browser half.
 *
 * Draws one page in the Web Plugins view listing every installed subagent
 * provider as a compact card: the model and, where the provider has them, the
 * non-interactive permission mode. Saving writes this row's volatile settings
 * section; the host half pushes those values onto the provider rows.
 *
 * Plain lazy-CJS: no build step, React comes from the browser module table.
 *
 * @module @local/dsh-subagent-manager/client
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-subagent-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    /** Locale namespace owned by this page. */
    const NS = 'subagentManager'

    // Hero and composer controls can coexist for the same session.
    const modeChanges = new EventTarget()
    const nativeMode = { kind: 'native', route: '', model: '', effort: '', routes: [] }

    async function runModeCommand(execute, line) {
      const reply = await execute(line)
      const result = reply?.value?.result ?? reply?.result ?? reply
      if (reply?.ok === false || result?.kind === 'error') {
        throw new Error(result?.text ?? reply?.error?.message ?? 'Command failed')
      }
      if (typeof result?.text !== 'string') throw new Error('Missing command result')
      return result.text
    }

    function AgentsCommandRow({ node }) {
      const args = node.args?.trim() ?? ''
      if (args === 'status' || /^models\s+[^\s]+$/.test(args) || node.outcome?.text?.startsWith('mode-json=')) {
        return h('span', { hidden: true, 'data-dsh-agents-query': '' })
      }
      return h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 13, whiteSpace: 'pre-wrap' } },
        `›_  agents${node.outcome?.text ? ` · ${node.outcome.text}` : ''}`)
    }

    /** Message id -> { provider, model }, collected from the session log by the model-tag Definition. */
    const modelTags = new Map()
    /** Bumped on every modelTags write, so subscribed components re-read. */
    let modelTagVersion = 0
    const modelTagListeners = new Set()
    const recordModelTag = (messageId, tag) => {
      const previous = modelTags.get(messageId)
      if (previous !== undefined && previous.provider === tag.provider && previous.model === tag.model) return
      modelTags.set(messageId, tag)
      modelTagVersion += 1
      for (const listener of modelTagListeners) listener()
    }
    // Module-level bound functions: an unbound subscribe crashed the dock once.
    const subscribeModelTags = listener => {
      modelTagListeners.add(listener)
      return () => { modelTagListeners.delete(listener) }
    }
    const getModelTagVersion = () => modelTagVersion

    /** Chinese copy. */
    const zh = {
      title: '子智能体',
      summary: '查看并修改已安装的子智能体（Codex、Claude Code、SmartWork 等）使用的模型与权限模式。',
      intro: '每个提供方对应 profile 里的一条插件行，修改会写回该行并在下一次委派时生效。',
      loading: '正在读取子智能体配置…',
      unavailable: '当前 Host 没有提供可编辑的子智能体配置。',
      empty: '没有发现子智能体提供方。',
      model: '模型',
      permission: '权限',
      approval: '审批',
      effort: '思考强度',
      modelPlaceholder: '默认',
      customModel: '自定义…',
      useList: '列表',
      save: '保存',
      saving: '保存中…',
      reset: '放弃',
      saved: '已保存，约一秒后生效。',
      refused: 'Host 拒绝了这次修改。',
      failed: '写入失败，请重试。',
      dirtyHint: '有未保存的修改',
      notEditable: '由 preset 决定，不在此页配置',
      footnote: '留空表示沿用提供方默认模型；进程内的 spawn / fork 由 Agent preset 组合。',
      panelTitle: '子智能体',
      routingTitle: '单路模式（由子智能体直接回答）',
      routingBody: '在模型选择器里选「Codex (agent)」或「Claude Code (agent)」，该会话的每次回答都由对应 agent 产出，主模型不参与；选回默认模型就是协作模式。',
      tabSingle: '单路模式',
      singleAgentsTitle: '可用的 Agent',
      singleAgentsHint: '这里设置每个 agent 在单路模式下默认使用的模型；具体哪个会话由哪个 agent 回答，用输入框下方的按钮切换，会话内也可在模型选择器里改。',
      tabMulti: '多 Agent 模式',
      multiIntro: '主模型作为调度中心，下面的子智能体作为工具被派活。',
      collaborationTitle: '协作模式',
      collaborationBody: '选回默认模型后，主模型作为调度中心，通过上面的子智能体工具派任务；上下文由它写进任务简报。',
      modeTitle: '这个会话由谁回答',
      modeNative: '原生',
      modeNativeHint: '当前模型直接回答，所有工具可用。',
      modeSingle: '单路',
      modeSingleHint: '只对接一个子智能体，它全权回答，主模型不参与。',
      modeSingleNow: '当前',
      modeMulti: '协作',
      modeMultiHint: '主模型调度，按需把任务派给勾选的子智能体。',
      modeApply: '应用到协作',
      modeApplySingle: '应用单路',
    }

    /** English copy. */
    const en = {
      title: 'Subagents',
      summary: 'Inspect and change the model and permission mode every installed subagent provider (Codex, Claude Code, SmartWork, …) runs with.',
      intro: 'Each card is one plugin row in this profile; saving writes that row and applies to the next delegation.',
      loading: 'Reading the subagent configuration…',
      unavailable: 'This host does not expose an editable subagent configuration.',
      empty: 'No subagent provider is installed.',
      model: 'Model',
      permission: 'Permissions',
      approval: 'Approval',
      effort: 'Reasoning effort',
      modelPlaceholder: 'Default',
      customModel: 'Custom…',
      useList: 'List',
      save: 'Save',
      saving: 'Saving…',
      reset: 'Discard',
      saved: 'Saved — effective in about a second.',
      refused: 'The host refused this change.',
      failed: 'The write failed. Try again.',
      dirtyHint: 'Unsaved changes',
      notEditable: 'Composed by the preset; not configured here',
      footnote: 'An empty model keeps the provider default; in-process spawn / fork come from the agent preset.',
      panelTitle: 'Subagents',
      routingTitle: 'Single-route mode (answered by a subagent)',
      routingBody: 'Pick "Codex (agent)" or "Claude Code (agent)" in the model selector and every reply in that Session is produced by that agent, with the main model uninvolved. Switch back to the default model for collaboration mode.',
      tabSingle: 'Single route',
      singleAgentsTitle: 'Available agents',
      singleAgentsHint: 'Set the default model each agent uses in single-route mode; pick which agent answers a Session with the button below the composer, and override the model per Session in the model selector.',
      tabMulti: 'Multi-agent',
      multiIntro: 'The main model orchestrates, delegating through the subagents below.',
      collaborationTitle: 'Collaboration mode',
      collaborationBody: 'With the default model selected, the main model orchestrates and delegates through the subagent tools above, carrying the context it writes into each task brief.',
      modeTitle: 'Who answers this Session',
      modeNative: 'Native',
      modeNativeHint: 'The selected model answers directly with every tool available.',
      modeSingle: 'Direct',
      modeSingleHint: 'One subagent answers everything; the harness model stays out.',
      modeSingleNow: 'Current',
      modeMulti: 'Team',
      modeMultiHint: 'The harness model orchestrates and hands tasks to the checked subagents.',
      modeApply: 'Use for team mode',
      modeApplySingle: 'Apply single route',
    }

    /** Known permission modes per provider name. */
    const PERMISSIONS = {
      codex: ['never', 'approve-for-me', 'dangerously-bypass-approvals-and-sandbox'],
      'claude-code': ['dontAsk', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'],
    }

    /** Sentinel option that switches the model field to free text. */
    const CUSTOM = '\u0000custom'

    /** Approval policies the Codex route accepts. */
    const ROUTE_APPROVAL = ['never', 'approve-for-me', 'dangerously-bypass']

    /** Permission modes the Claude Code route accepts. */
    const CLAUDE_ROUTE_APPROVAL = ['bypassPermissions', 'acceptEdits', 'auto', 'plan', 'dontAsk']

    /** Route approval modes per provider (empty = route default). */
    const ROUTE_APPROVAL_FOR = {
      codex: ROUTE_APPROVAL,
      'claude-code': CLAUDE_ROUTE_APPROVAL,
    }

    /**
     * Reasoning-effort levels the settings page offers per provider. These
     * mirror the `reasoning.efforts` each route advertises on the LLM seam
     * (`routes.js`, `claude-route.js`); keep the two lists in step.
     */
    const ROUTE_EFFORTS = {
      codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
    }

    /** Compact card and control styling over host theme tokens. */
    const css = {
      dockRoot: { position: 'relative', display: 'inline-flex' },
      dockButton: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', height: '24px',
        padding: '0 8px', borderRadius: '999px', cursor: 'pointer', fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)', background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l1)', whiteSpace: 'nowrap',
      },
      dockCaret: { fontSize: '9px', opacity: 0.7 },
      dockMenu: {
        position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, zIndex: 30,
        display: 'flex', flexDirection: 'column', gap: '8px', width: '288px', padding: '10px',
        borderRadius: '12px', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base))',
        boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
      },
      dockMenuHead: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      dockNotice: { margin: 0, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '16px' },
      modeRow: {
        display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '7px 8px', cursor: 'pointer',
        borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', textAlign: 'left',
      },
      modeRowText: { display: 'flex', flexDirection: 'column', gap: '2px' },
      modeRowTitle: { fontSize: '12px', fontWeight: 600 },
      modeRowHint: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      modeGroupActive: {
        display: 'flex', flexDirection: 'column', gap: '5px', padding: '6px 7px',
        borderRadius: '9px', border: '1px solid var(--dsw-static-deepseek-500, #4176e6)',
        background: 'color-mix(in srgb, var(--dsw-static-deepseek-500, #4176e6) 8%, transparent)',
      },
      modeRowActive: {
        display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '7px 8px', cursor: 'pointer',
        borderRadius: '8px', textAlign: 'left', color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-static-deepseek-500, #4176e6)',
        background: 'color-mix(in srgb, var(--dsw-static-deepseek-500, #4176e6) 8%, transparent)',
      },
      modeGroup: { display: 'flex', flexDirection: 'column', gap: '5px' },
      modeGroupHead: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      modeGroupHint: { margin: 0, fontSize: '11px', lineHeight: '15px', color: 'var(--dsw-alias-label-secondary)' },
      modeChips: { display: 'flex', flexWrap: 'wrap', gap: '5px' },
      modeChip: {
        padding: '3px 9px', borderRadius: '999px', cursor: 'pointer', fontSize: '11px',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
      },
      modeChipOn: {
        padding: '3px 9px', borderRadius: '999px', cursor: 'pointer', fontSize: '11px',
        border: '1px solid var(--dsw-static-deepseek-500, #4176e6)',
        background: 'var(--dsw-static-deepseek-500, #4176e6)', color: '#fff',
      },
      modeApply: {
        alignSelf: 'flex-start', padding: '3px 10px', borderRadius: '6px', cursor: 'pointer',
        fontSize: '11px', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent', color: 'var(--dsw-alias-label-primary)',
      },
      modeNote: { margin: 0, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      page: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '2px 0 6px' },
      intro: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      grid: {
        display: 'grid', gap: '8px',
        gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
      },
      card: {
        display: 'flex', flexDirection: 'column', gap: '8px', padding: '9px 11px',
        borderRadius: '10px', border: '1px solid var(--dsw-alias-settings-card-stroke)',
        background: 'var(--dsw-alias-settings-card-fill)', minWidth: 0,
      },
      head: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      cardTitle: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      name: {
        fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      badge: {
        flexShrink: 0, fontSize: '10px', lineHeight: '16px', padding: '0 5px', borderRadius: '5px',
        color: 'var(--dsw-alias-label-tertiary)', background: 'var(--dsw-alias-bg-layer-2)',
      },
      fields: { display: 'grid', gap: '8px', alignItems: 'end', gridTemplateColumns: '1fr' },
      fieldsPaired: { display: 'grid', gap: '8px', alignItems: 'end', gridTemplateColumns: 'minmax(0, 1fr) auto' },
      field: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
      label: { fontSize: '11px', lineHeight: '14px', color: 'var(--dsw-alias-label-tertiary)' },
      control: {
        height: '28px', padding: '0 8px', fontSize: '12px', borderRadius: '6px', minWidth: 0,
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
      },
      inline: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      mini: {
        flexShrink: 0, height: '28px', padding: '0 8px', fontSize: '11px', borderRadius: '6px',
        cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      },
      muted: { margin: 0, fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-caption)' },
      tabs: {
        display: 'inline-flex', gap: '2px', padding: '2px', borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)',
        alignSelf: 'flex-start',
      },
      tab: {
        height: '26px', padding: '0 12px', fontSize: '12px', borderRadius: '6px', cursor: 'pointer',
        border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
      },
      tabActive: {
        height: '26px', padding: '0 12px', fontSize: '12px', fontWeight: 600, borderRadius: '6px',
        cursor: 'pointer', border: 'none',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
      },
      routingCard: {
        display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 12px', marginBottom: '2px',
        borderRadius: '10px', border: '1px solid var(--dsw-alias-settings-card-stroke)',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      routingHead: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      routingTitle: { margin: 0, fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      routingBody: { margin: 0, fontSize: '11px', lineHeight: '17px', color: 'var(--dsw-alias-label-secondary)' },
      panelPage: {
        display: 'flex', flexDirection: 'column', gap: '10px',
        padding: '16px 20px 24px', maxWidth: '980px', boxSizing: 'border-box',
      },
      panelHead: { display: 'flex', flexDirection: 'column', gap: '2px' },
      panelTitle: { margin: 0, fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      footer: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '2px' },
      status: { flex: 1, margin: 0, fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      primary: {
        height: '28px', padding: '0 12px', fontSize: '12px', fontWeight: 500, borderRadius: '6px',
        border: 'none', cursor: 'pointer', color: '#fff', fontWeight: 600,
        // The host's own primary fill is the near-white brand colour; this
        // palette blue stays readable with white text in both light and dark.
        background: 'var(--dsw-static-deepseek-500, #4176e6)',
        transition: 'filter 120ms ease',
      },
      secondary: {
        height: '28px', padding: '0 12px', fontSize: '12px', borderRadius: '6px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
      },
    }

    /**
     * Card title: display name plus the profile row id.
     * @param props - the provider and `t`.
     * @returns the header element.
     */
    function CardHead(props) {
      const { item } = props
      const title = item.toolName ? `${item.id} · ${item.toolName}` : item.id
      return h('header', { style: css.head, title },
        h('span', { style: css.name }, item.label || item.provider || item.id),
        h('code', { style: css.badge }, item.id),
      )
    }

    /**
     * One provider card: a compact model control and, when the provider has
     * permission modes, a mode select beside it.
     * @param props - the provider, the pending draft, the change sink, and `t`.
     * @returns the card.
     */
    function ProviderCard(props) {
      const { item, draft, onChange, t, showPermission = true, modelKey = 'model', customKey = 'custom' } = props
      const modes = showPermission ? (PERMISSIONS[item.provider] ?? PERMISSIONS[item.id] ?? []) : []
      const candidates = Array.isArray(item.candidates) ? item.candidates : []
      const model = draft[modelKey] ?? item[modelKey] ?? ''
      const permissionMode = draft.permissionMode ?? item.permissionMode ?? ''
      if (item.editable === false) {
        return h('section', { style: css.card },
          h(CardHead, { item, t }),
          h('p', { style: css.muted }, t('notEditable')),
        )
      }
      const listed = candidates.includes(model)
      const custom = draft[customKey] === true || !listed
      const modelControl = candidates.length > 0 && !custom
        ? h('select', {
          style: css.control, value: model,
          onChange: (event) => {
            const value = event.target.value
            if (value === CUSTOM) onChange(item.id, { [modelKey]: '', [customKey]: true })
            else onChange(item.id, { [modelKey]: value, [customKey]: false })
          },
        },
        candidates.map(name => h('option', { key: name, value: name }, name)),
        h('option', { key: CUSTOM, value: CUSTOM }, t('customModel')),
        )
        : h('div', { style: css.inline },
          h('input', {
            style: { ...css.control, flex: 1 }, type: 'text', value: model, spellCheck: false,
            placeholder: item[modelKey] || t('modelPlaceholder'),
            onChange: (event) => { onChange(item.id, { [modelKey]: event.target.value, [customKey]: true }) },
          }),
          candidates.length > 0
            ? h('button', {
              type: 'button', style: css.mini, title: candidates.join(' / '),
              onClick: () => { onChange(item.id, { [modelKey]: candidates[0], [customKey]: false }) },
            }, t('useList'))
            : null,
        )
      return h('section', { style: css.card },
        h(CardHead, { item, t }),
        h('div', { style: modes.length > 0 ? css.fieldsPaired : css.fields },
          h('label', { style: css.field },
            h('span', { style: css.label }, t('model')),
            modelControl,
          ),
          modes.length > 0
            ? h('label', { style: { ...css.field, gridColumn: 'auto' } },
              h('span', { style: css.label }, t('permission')),
              h('select', {
                style: { ...css.control, width: '132px' }, value: permissionMode,
                onChange: (event) => { onChange(item.id, { permissionMode: event.target.value }) },
              }, modes.map(mode => h('option', { key: mode, value: mode }, mode))),
            )
            : null,
        ),
      )
    }

    /**
     * One single-route agent card: default model, approval mode, and reasoning
     * effort — the values `/agents single <route>` uses for that agent.
     * @param props - the provider, pending draft, change sink, and `t`.
     * @returns the card.
     */
    function SingleAgentCard(props) {
      const { item, draft, onChange, t } = props
      const candidates = Array.isArray(item.candidates) ? item.candidates : []
      const model = draft.singleModel ?? item.singleModel ?? ''
      const approval = draft.routeApprovalMode ?? item.routeApprovalMode ?? ''
      const effort = draft.reasoningEffort ?? item.reasoningEffort ?? ''
      const approvalModes = ROUTE_APPROVAL_FOR[item.provider] ?? []
      const effortModes = ROUTE_EFFORTS[item.provider] ?? []
      const listed = candidates.includes(model)
      const custom = draft.singleCustom === true || !listed
      const modelControl = candidates.length > 0 && !custom
        ? h('select', {
          style: css.control, value: model,
          onChange: (event) => {
            const value = event.target.value
            if (value === CUSTOM) onChange(item.id, { singleModel: '', singleCustom: true })
            else onChange(item.id, { singleModel: value, singleCustom: false })
          },
        },
        candidates.map(name => h('option', { key: name, value: name }, name)),
        h('option', { key: CUSTOM, value: CUSTOM }, t('customModel')),
        )
        : h('div', { style: css.inline },
          h('input', {
            style: { ...css.control, flex: 1 }, type: 'text', value: model, spellCheck: false,
            placeholder: item.singleModel || t('modelPlaceholder'),
            onChange: (event) => { onChange(item.id, { singleModel: event.target.value, singleCustom: true }) },
          }),
          candidates.length > 0
            ? h('button', {
              type: 'button', style: css.mini, title: candidates.join(' / '),
              onClick: () => { onChange(item.id, { singleModel: candidates[0], singleCustom: false }) },
            }, t('useList'))
            : null,
        )
      return h('section', { style: css.card },
        h('div', { style: css.head },
          h('strong', { style: css.cardTitle }, item.label || item.provider),
          h('code', { style: css.badge }, item.provider),
        ),
        h('label', { style: css.field },
          h('span', { style: css.label }, t('model')),
          modelControl,
        ),
        approvalModes.length > 0
          ? h('label', { style: css.field },
            h('span', { style: css.label }, t('approval')),
            h('select', {
              style: css.control, value: approval,
              onChange: (event) => { onChange(item.id, { routeApprovalMode: event.target.value }) },
            },
            h('option', { key: '', value: '' }, t('modelPlaceholder')),
            approvalModes.map(mode => h('option', { key: mode, value: mode }, mode))),
          )
          : null,
        effortModes.length > 0
          ? h('label', { style: css.field },
            h('span', { style: css.label }, t('effort')),
            h('select', {
              style: css.control, value: effort,
              onChange: (event) => { onChange(item.id, { reasoningEffort: event.target.value }) },
            },
            h('option', { key: '', value: '' }, t('modelPlaceholder')),
            effortModes.map(mode => h('option', { key: mode, value: mode }, mode))),
          )
          : null,
      )
    }

    /**
     * The Plugins page entry: a summary line, or the compact card grid.
     * @param props - slot props: `view`, the page's `form`, and `t`.
     * @returns the rendered view.
     */
    function SubagentManagerItem(props) {
      if (props.view === 'summary') return props.t('summary')
      return h(PageContent, { t: props.t, form: props.form })
    }

    /**
     * The compact card grid, shared by the Plugins page entry and the panel the
     * sidebar entry opens.
     * @param props - locale, the page's form, and whether it renders standalone.
     * @returns the page body.
     */
    function PageContent(props) {
      const { t, form, standalone } = props
      const state = form === undefined ? undefined : form.state
      const value = state === undefined ? undefined : state.value
      const providers = value !== undefined && Array.isArray(value.providers) ? value.providers : []
      const [drafts, setDrafts] = React.useState({})
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [tab, setTab] = React.useState('single')

      const onChange = (id, patch) => {
        setNotice(null)
        setDrafts(previous => ({ ...previous, [id]: { ...previous[id], ...patch } }))
      }
      const dirty = providers.some((item) => {
        const draft = drafts[item.id] ?? {}
        if (typeof draft.model === 'string' && draft.model !== item.model) return true
        if (typeof draft.singleModel === 'string' && draft.singleModel !== item.singleModel) return true
        if (typeof draft.routeApprovalMode === 'string' && draft.routeApprovalMode !== item.routeApprovalMode) return true
        if (typeof draft.reasoningEffort === 'string' && draft.reasoningEffort !== item.reasoningEffort) return true
        return typeof draft.permissionMode === 'string' && draft.permissionMode !== item.permissionMode
      })

      const onSave = async () => {
        if (form === undefined) return
        setSaving(true)
        setNotice(null)
        const next = providers.map((item) => {
          const draft = drafts[item.id] ?? {}
          const merged = { ...item }
          if (typeof draft.model === 'string') merged.model = draft.model
          if (typeof draft.singleModel === 'string') merged.singleModel = draft.singleModel
          if (typeof draft.routeApprovalMode === 'string') merged.routeApprovalMode = draft.routeApprovalMode
          if (typeof draft.reasoningEffort === 'string') merged.reasoningEffort = draft.reasoningEffort
          if (typeof draft.permissionMode === 'string') merged.permissionMode = draft.permissionMode
          return merged
        })
        const ops = [{ op: 'set', path: ['providers'], value: next }]
        try {
          const accepted = await form.mutate(ops, state.revision)
          setNotice(accepted ? 'saved' : 'refused')
          if (accepted) setDrafts({})
        } catch {
          setNotice('failed')
        } finally {
          setSaving(false)
        }
      }

      const body = []
      body.push(h('p', { key: 'intro', style: css.intro }, t('intro')))
      body.push(h('div', { key: 'tabs', style: css.tabs, role: 'tablist' },
        h('button', {
          type: 'button', role: 'tab', 'aria-selected': tab === 'single',
          style: tab === 'single' ? css.tabActive : css.tab,
          onClick: () => { setTab('single') },
        }, t('tabSingle')),
        h('button', {
          type: 'button', role: 'tab', 'aria-selected': tab === 'multi',
          style: tab === 'multi' ? css.tabActive : css.tab,
          onClick: () => { setTab('multi') },
        }, t('tabMulti')),
      ))
      if (tab === 'single') body.push(h('section', { key: 'routing', style: css.routingCard },
        h('div', { style: css.routingHead },
          h('h3', { style: css.routingTitle }, t('routingTitle')),
          h('code', { style: css.badge }, 'Codex (agent)'),
          h('code', { style: css.badge }, 'Claude Code (agent)'),
        ),
        h('p', { style: css.routingBody }, t('routingBody')),
      ))
      // The single-route tab configures each agent's model, approval mode and
      // reasoning effort for single mode — the values `/agents single <route>`
      // uses. The per-Session choice is still the composer button, and the
      // Session's model selector can override the model afterwards.
      if (tab === 'single' && providers.length > 0) {
        body.push(h('h3', { key: 'agentsHead', style: css.routingTitle }, t('singleAgentsTitle')))
        body.push(h('div', { key: 'agents', style: css.grid },
          providers.filter(item => item.provider !== 'spawn' && item.provider !== 'fork').map(item => h(SingleAgentCard, {
            key: item.id, item, draft: drafts[item.id] ?? {}, onChange, t,
          })),
        ))
        body.push(h('p', { key: 'agentsHint', style: css.muted }, t('singleAgentsHint')))
      }
      if (form !== undefined && tab === 'multi') body.push(h('p', { key: 'multiIntro', style: css.intro }, t('multiIntro')))
      if (form === undefined) {
        body.push(h('p', { key: 'state', style: css.muted }, state?.status === 'loading' ? t('loading') : t('unavailable')))
      } else if (tab === 'multi' && providers.length === 0) {
        body.push(h('p', { key: 'state', style: css.muted }, state.status === 'loading' ? t('loading') : t('empty')))
      } else if (tab === 'multi') {
        body.push(h('div', { key: 'grid', style: css.grid },
          providers.map(item => h(ProviderCard, {
            key: item.id, item, draft: drafts[item.id] ?? {}, onChange, t,
          })),
        ))
      }
      body.push(h('div', { key: 'footer', style: css.footer },
        h('p', { style: css.status }, notice !== null ? t(notice) : dirty ? t('dirtyHint') : ''),
        h('button', {
          type: 'button', style: css.secondary, disabled: !dirty || saving,
          onClick: () => { setDrafts({}); setNotice(null) },
        }, t('reset')),
        h('button', {
          type: 'button',
          style: { ...css.primary, opacity: !dirty || saving || form === undefined ? 0.55 : 1 },
          disabled: !dirty || saving || form === undefined,
          onMouseEnter: (event) => { event.currentTarget.style.filter = 'brightness(1.1)' },
          onMouseLeave: (event) => { event.currentTarget.style.filter = 'none' },
          onClick: () => { void onSave() },
        }, saving ? t('saving') : t('save')),
      ))
      body.push(h('p', { key: 'footnote', style: css.muted }, t('footnote')))
      if (tab === 'multi') body.push(h('p', { key: 'collab', style: css.muted }, `${t('collaborationTitle')}：${t('collaborationBody')}`))
      if (standalone) {
        body.unshift(h('header', { key: 'head', style: css.panelHead },
          h('h2', { style: css.panelTitle }, t('panelTitle')),
        ))
      }
      return h('div', { style: standalone ? css.panelPage : css.page }, body)
    }

    /**
     * Sidebar glyph for the panel entry; the sidebar owns the button, label,
     * and selected state around it.
     * @param props - the requested edge.
     * @returns the icon.
     */
    function PanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 20
      const line = { stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', fill: 'none' }
      return h('svg', { viewBox: '0 0 20 20', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } },
        h('circle', { cx: 10, cy: 3.6, r: 2, fill: 'currentColor' }),
        h('path', { ...line, d: 'M10 5.6v2' }),
        h('path', { ...line, d: 'M10 7.6C7 7.6 5 9.4 5 11.6' }),
        h('path', { ...line, d: 'M10 7.6c3 0 5 1.8 5 4' }),
        h('rect', { ...line, x: 2.2, y: 11.4, width: 5.6, height: 5.6, rx: 1.6 }),
        h('rect', { ...line, x: 7.2, y: 11.4, width: 5.6, height: 5.6, rx: 1.6 }),
        h('rect', { ...line, x: 12.2, y: 11.4, width: 5.6, height: 5.6, rx: 1.6 }),
      )
    }



    /** Glyph for one mode; the dock shows which mode the Session runs. */
    function ModeGlyph(props) {
      const line = { stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', fill: 'none' }
      if (props.kind === 'single') {
        return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
          h('circle', { cx: 8, cy: 8, r: 4.2, ...line }),
          h('circle', { cx: 8, cy: 8, r: 1.4, fill: 'currentColor' }),
        )
      }
      if (props.kind === 'multi') {
        return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
          h('circle', { cx: 4, cy: 5, r: 1.8, ...line }),
          h('circle', { cx: 12, cy: 5, r: 1.8, ...line }),
          h('circle', { cx: 8, cy: 11.5, r: 1.8, ...line }),
          h('path', { ...line, d: 'M5.2 6.3 7 10M10.8 6.3 9 10M5.8 5h4.4' }),
        )
      }
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
        h('path', { ...line, d: 'M8 2.4 9.6 6l3.6 1.6L9.6 9.2 8 12.8 6.4 9.2 2.8 7.6 6.4 6z' }),
      )
    }

    /**
     * The mode switch that sits in the composer dock: one button showing the
     * Session's agent mode, opening a menu that writes the same `/agents`
     * command the composer accepts.
     * @param props - the bound Session id, the settings snapshot, `t`, and the
     *   hero flag (the blank-Session slot stages single-route picks locally).
     * @returns the dock control.
     */
    function ModeDock({ sessionId, execute, readStatus, service, t, hero = false }) {
      let providerRows = []
      try {
        const snapshot = typeof service?.getSnapshot === 'function' ? service.getSnapshot() : undefined
        providerRows = snapshot?.value?.providers ?? []
      } catch {
        // Candidates are advisory; a missing settings surface just hides the model select.
      }
      // Route name -> { model, candidates }, read from this plugin's own settings.
      const routeModels = {}
      for (const row of providerRows) {
        const route = row?.provider
        if (typeof route !== 'string' || route === '') continue
        routeModels[route] = {
          model: typeof row.singleModel === 'string' && row.singleModel !== ''
            ? row.singleModel
            : typeof row.model === 'string' ? row.model : '',
          candidates: Array.isArray(row.candidates) ? row.candidates : [],
        }
      }
      const [routes, setRoutes] = React.useState([])
      const [mode, setMode] = React.useState(nativeMode)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [pickedRoutes, setPickedRoutes] = React.useState([])
      const [singleRoutes, setSingleRoutes] = React.useState([])
      // The hero menu stages a single-route pick in these locals and writes only
      // on confirm; the composer dock keeps applying every pick immediately.
      const [stagedRoute, setStagedRoute] = React.useState('')
      const [stagedModel, setStagedModel] = React.useState('')

      const dockRoot = React.useRef(null)
      React.useEffect(() => {
        const root = dockRoot.current
        if (!open || root === null) return

        const document = root.ownerDocument
        const dismissOutside = (event) => {
          if (!event.composedPath().includes(root)) setOpen(false)
        }
        document.addEventListener('click', dismissOutside, true)
        return () => document.removeEventListener('click', dismissOutside, true)
      }, [open])

      const refreshVersion = React.useRef(0)
      const refresh = React.useCallback(async () => {
        const version = ++refreshVersion.current
        try {
          const value = await readStatus()
          if (version !== refreshVersion.current) return
          setNotice('')
          setMode(value.mode)
          setRoutes(value.routes)
          setSingleRoutes(value.singleRoutes)
        } catch (error) {
          if (version === refreshVersion.current) setNotice(String(error?.message ?? error))
        }
      }, [readStatus])

      const multiKey = mode.routes.join(',')
      React.useEffect(() => { setPickedRoutes(multiKey === '' ? [] : multiKey.split(',')) }, [multiKey])
      React.useEffect(() => {
        const update = (event) => { if (event.detail === sessionId) void refresh() }
        void refresh()
        modeChanges.addEventListener('change', update)
        return () => {
          modeChanges.removeEventListener('change', update)
          refreshVersion.current += 1
        }
      }, [sessionId, refresh])

      const run = async (line) => {
        if (busy) return
        setBusy(true)
        setNotice('')
        try {
          await runModeCommand(execute, line)
          modeChanges.dispatchEvent(new CustomEvent('change', { detail: sessionId }))
          setOpen(false)
        } catch (error) {
          setNotice(String(error?.message ?? error))
        } finally {
          setBusy(false)
        }
      }

      // Seed the staged route from the active mode when the hero menu opens.
      // This is all local: opening the menu never runs a mode command.
      const toggleOpen = () => {
        if (!open) void refresh()
        if (hero && !open) {
          const currentRoute = mode.kind === 'single' ? mode.route : ''
          const entry = routeModels[currentRoute]
          setStagedRoute(currentRoute)
          setStagedModel(currentRoute === ''
            ? ''
            : mode.model !== ''
              ? mode.model
              : (entry?.model || entry?.candidates[0] || ''))
        }
        setOpen(value => !value)
      }

      const stageSingle = (route) => {
        if (busy || stagedRoute === route) return
        const entry = routeModels[route]
        const currentRoute = mode.kind === 'single' && mode.route === route
        setStagedRoute(route)
        setStagedModel(currentRoute && mode.model !== ''
          ? mode.model
          : (entry?.model || entry?.candidates[0] || ''))
      }

      // One `/agents single` write on confirm. A route without configured
      // candidates sends no model, letting the backend apply its default; the
      // current effort rides along only when the same route is already active.
      const applySingle = () => {
        if (stagedRoute === '' || busy) return
        const reuseEffort = mode.kind === 'single' && mode.route === stagedRoute && mode.effort !== ''
        const model = stagedModel !== '' ? stagedModel : (reuseEffort ? mode.model : '')
        const line = [`/agents`, 'single', stagedRoute]
        if (model !== '') {
          line.push(model)
          if (reuseEffort) line.push(mode.effort)
        }
        void run(line.join(' '))
      }

      const label = mode.kind === 'single'
        ? `${t('modeSingle')} · ${mode.route}${mode.model === '' ? '' : ` ${mode.model}`}`
        : mode.kind === 'multi'
          ? `${t('modeMulti')} · ${mode.routes.join(', ')}`
          : t('modeNative')

      // The hero edits a draft. The composer applies changes to its active route.
      const singleModelControl = (() => {
        const route = hero ? stagedRoute : mode.kind === 'single' ? mode.route : ''
        if (route === '') return null
        const entry = routeModels[route]
        const candidates = entry?.candidates ?? []
        if (!hero && candidates.length === 0) return null
        const current = (hero ? stagedModel : mode.model) || entry?.model || candidates[0] || ''
        const options = current === '' || candidates.includes(current) ? candidates : [current, ...candidates]
        return h('label', { style: { ...css.field, marginTop: '2px' } },
          h('span', { style: css.label }, t('model')),
          h('select', {
            style: css.control,
            value: current,
            disabled: busy,
            onChange: (event) => {
              const model = event.target.value
              if (hero) setStagedModel(model)
              else void run(`/agents single ${route} ${model}${mode.effort === '' ? '' : ` ${mode.effort}`}`)
            },
          },
            options.length === 0
              ? h('option', { value: '' }, t('modelPlaceholder'))
              : options.map(model => h('option', { key: model, value: model }, model)),
          ),
        )
      })()

      const rows = [
        h('button', {
          key: 'native', type: 'button',
          style: mode.kind === 'native' ? css.modeRowActive : css.modeRow,
          onClick: () => { void run('/agents native') },
        },
          h(ModeGlyph, { kind: 'native' }),
          h('span', { style: css.modeRowText },
            h('strong', { style: css.modeRowTitle }, t('modeNative')),
            h('span', { style: css.modeRowHint }, t('modeNativeHint')),
          ),
        ),
        h('div', { key: 'single', style: (hero ? stagedRoute !== '' : mode.kind === 'single') ? css.modeGroupActive : css.modeGroup },
          h('div', { style: css.modeGroupHead }, h(ModeGlyph, { kind: 'single' }), h('span', null, t('modeSingle'))),
          h('p', { style: css.modeGroupHint }, t('modeSingleHint')),
          h('div', { style: css.modeChips },
            singleRoutes.map(route => h('button', {
              key: route, type: 'button', disabled: busy,
              style: (hero ? stagedRoute === route : mode.kind === 'single' && mode.route === route)
                ? css.modeChipOn
                : css.modeChip,
              'aria-pressed': hero ? stagedRoute === route : undefined,
              onClick: () => { hero ? stageSingle(route) : void run(`/agents single ${route}`) },
            }, route)),
          ),
          singleModelControl,
          hero
            ? h('button', {
              type: 'button',
              disabled: busy || stagedRoute === '',
              style: { ...css.modeApply, opacity: stagedRoute === '' ? 0.5 : 1 },
              onClick: applySingle,
            }, t('modeApplySingle'))
            : mode.kind === 'single'
              ? h('p', { style: css.modeNote }, `${t('modeSingleNow')}：${mode.route} ${mode.model}`.trim())
              : null,
        ),
        h('div', { key: 'multi', style: mode.kind === 'multi' ? css.modeGroupActive : css.modeGroup },
          h('div', { style: css.modeGroupHead }, h(ModeGlyph, { kind: 'multi' }), h('span', null, t('modeMulti'))),
          h('p', { style: css.modeGroupHint }, t('modeMultiHint')),
          h('div', { style: css.modeChips },
            routes.map(route => h('button', {
              key: route, type: 'button',
              style: pickedRoutes.includes(route) ? css.modeChipOn : css.modeChip,
              'aria-pressed': pickedRoutes.includes(route),
              onClick: () => setPickedRoutes(current => current.includes(route)
                ? current.filter(name => name !== route)
                : [...current, route]),
            }, route)),
          ),
          h('button', {
            type: 'button', disabled: busy || pickedRoutes.length === 0,
            style: { ...css.modeApply, opacity: pickedRoutes.length === 0 ? 0.5 : 1 },
            onClick: () => { void run(`/agents multi ${pickedRoutes.join(',')}`) },
          }, t('modeApply')),
        ),
      ]

      // The composer dock opens upward above the composer; the hero sits at the
      // top of the page, so its menu opens below and stays inside the viewport.
      const menuStyle = hero
        ? {
          ...css.dockMenu,
          bottom: 'auto',
          top: 'calc(100% + 6px)',
          left: '50%',
          transform: 'translateX(-50%)',
          width: 'min(288px, calc(100vw - 24px))',
          maxHeight: 'min(360px, 45vh)',
          overflowY: 'auto',
        }
        : css.dockMenu

      return h('div', { ref: dockRoot, style: css.dockRoot },
        open
          ? h('div', { style: menuStyle, role: 'dialog', 'aria-label': t('modeTitle') },
            h('div', { style: css.dockMenuHead }, t('modeTitle')),
            notice === '' ? null : h('p', { style: css.dockNotice }, notice),
            rows,
          )
          : null,
        h('button', {
          type: 'button',
          style: css.dockButton,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: toggleOpen,
        },
          h(ModeGlyph, { kind: mode.kind }),
          h('span', null, label),
          h('span', { style: css.dockCaret }, '▾'),
        ),
      )
    }

    /** Styling of the model tag beside the message action row. */
    const modelTagCss = {
      tag: {
        display: 'inline-flex', alignItems: 'center', height: '16px', margin: '0 2px',
        padding: '0 7px', borderRadius: '999px', fontSize: '10px', lineHeight: '16px',
        maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary)', background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l2)', userSelect: 'none',
      },
    }

    /**
     * One assistant message's model tag, rendered inside the action row the
     * host draws under the reply (copy, branch, time). The model identity is
     * collected from the durable `assistant/message` source by the model-tag
     * Definition registered in apply; messages without one render nothing.
     * @param props - runtime props with `messageId`, plus `t`.
     * @returns the tag, or null.
     */
    function ModelTagAction(props) {
      const messageId = props.messageId
      React.useSyncExternalStore(subscribeModelTags, getModelTagVersion)
      if (typeof messageId !== 'string' || messageId === '') return null
      const tag = modelTags.get(messageId)
      if (tag === undefined) return null
      const label = tag.model !== '' ? tag.model : tag.provider
      if (label === '') return null
      const title = `${tag.provider}/${tag.model}`
      return h('span', { style: modelTagCss.tag, title, 'data-model-tag': title }, label)
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.commands', 'connection', 'uiConversation'],
      async apply(ctx) {
        const t = ctx.locale.bind(NS)
        const service = ctx.configForms.get('subagent-manager')
        /**
         * Mount into one slot when the host declares it. `ctx.slots.inject`
         * is synchronous and throws for an undeclared slot, so a host without
         * one of these slots must not take the panel and sidebar entry down
         * with it. Only that one error is reported as "skipped"; a
         * registration that fails for any other reason (duplicate id, invalid
         * options) is logged as an error with its full stack, so it is never
         * mistaken for a missing slot.
         * @param name - slot name.
         * @param register - callback that registers into the slot.
         * @returns the slot's disposer, or undefined when the slot is absent.
         */
        const mount = (name, register) => {
          try {
            const dispose = ctx.slots.inject(name, register)
            ctx.effect(() => dispose, `subagent-manager: ${name}`)
            return dispose
          } catch (error) {
            if (error instanceof Error && /slot ".*" is not declared/.test(error.message)) {
              console.warn(`subagent-manager: slot ${name} not declared by this host; entry skipped`)
              return undefined
            }
            console.error(`subagent-manager: registering into slot ${name} failed: ${String(error?.stack ?? error)}`)
            return undefined
          }
        }
        // The dock already refreshes after its own commands; this catches the
        // same `/agents` mode commands when the user types them in the composer.
        ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== 'agents' || result?.kind !== 'success' || typeof result.text !== 'string') return
          if (result.text !== 'mode=native' && !result.text.startsWith('mode=single:') && !result.text.startsWith('mode=multi:')) return
          modeChanges.dispatchEvent(new CustomEvent('change', { detail: sessionId }))
        })
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'subagent-manager: dictionaries')
        // Collect which provider/model produced each assistant message, straight
        // from the durable session log: `assistant/message` embeds the message
        // whose `source` is `{ kind: 'model', provider, model }`. This mirrors
        // ui-schedule's turn Definition; no host change involved.
        const modelTagDefinition = {
          kind: 'subagent-model-tag',
          match: (event) => {
            if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
            if (event.type === 'assistant/message') return { id: String(event.data.turn), role: 'update' }
            return null
          },
          start: (_context, match) => {
            if (match.event.type !== 'turn/start') throw new Error('subagent-model-tag start requires turn/start')
            return { turn: match.event.data.turn }
          },
          update: (context, match) => {
            if (match.event.type !== 'assistant/message') return context.state
            const message = match.event.data.message
            const source = message?.source
            const messageId = message?.id
            if (typeof messageId === 'string' && messageId !== ''
              && source !== undefined && source !== null
              && typeof source.provider === 'string' && typeof source.model === 'string') {
              recordModelTag(messageId, { provider: source.provider, model: source.model })
            }
            return context.state
          },
        }
        ctx.uiConversation.events.register(modelTagDefinition)
        // The Plugins page hands its own form down; the standalone panel reads the
        // same namespace from the settings service. Before the host row has
        // created that namespace there is nothing to bind yet; the panel then
        // renders its "unavailable" state instead of crashing.
        // useSyncExternalStore re-renders until getSnapshot returns a stable
        // reference, so the fallback must be one object, not a fresh literal.
        const noService = Object.freeze({ value: undefined, revision: 0, status: 'unavailable' })
        const subscribe = listener => service?.subscribe(listener) ?? (() => {})
        const getSnapshot = () => service?.getSnapshot() ?? noService
        function PanelPage(props) {
          const state = React.useSyncExternalStore(subscribe, getSnapshot)
          return h(PageContent, {
            t,
            form: service === undefined ? undefined : { state, mutate: (ops, revision) => service.mutate(ops, revision) },
            standalone: true,
          })
        }
        mount('plugins.item', () => ctx.slots.register({
          name: 'plugins.item',
          id: 'subagent-manager',
          order: 50,
          label: () => t('title'),
          locale: NS,
        }, SubagentManagerItem))
        mount('main', () => ctx.slots.register({
          name: 'main',
          key: 'subagent-manager',
          locale: NS,
        }, PanelPage))
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = '[data-chat-node-key]:has([data-dsh-agents-query]) { display: none; }'
          document.head.append(style)
          return () => style.remove()
        }, 'subagent-manager: hide old mode queries')
        mount('conversation.chat.commandview', () => ctx.slots.register({
          name: 'conversation.chat.commandview', key: 'agents',
        }, AgentsCommandRow))
        const sessionControl = sessionId => {
          const execute = line => ctx.remote.commands.execute(sessionId, line, [])
          return { props: {
            sessionId, t, service, execute,
            readStatus: async () => {
              try {
                const reply = await ctx.connection.rpc.call('/api', 'subagentModeQuery/status', { args: { agentId: sessionId } })
                if (reply.ok) return reply.value
              } catch {
                // The command transport can activate a blank session on hosts
                // where the read-only lookup requires an already live agent.
              }
              const result = await runModeCommand(execute, '/agents status')
              if (!result.startsWith('mode-json=')) throw new Error('Missing session mode')
              return JSON.parse(result.slice('mode-json='.length))
            },
          } }
        }
        const mountForSession = (Component, extra = {}) => ({ props }) => props?.sessionId === undefined
          ? null : h(Component, { ...props, ...extra, key: props.sessionId })
        mount('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'subagent-mode',
          order: 20,
          locale: NS,
          inject: sessionControl,
        }, mountForSession(ModeDock)))
        mount('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'subagent-default-mode',
          order: 30,
          locale: NS,
          inject: sessionControl,
        }, mountForSession(ModeDock, { hero: true })))
        mount('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'subagent-model-tag',
          order: 30,
          locale: NS,
        }, ModelTagAction))
        mount('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'subagent-manager',
          order: 60,
          label: () => t('panelTitle'),
          locale: NS,
        }, PanelIcon))
      },
    }
  },
})
