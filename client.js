window.__ModuleLoader__.load({
  id: 'dsh-topic-handoff',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const NS = 'topic-handoff'

    const zh = {
      nav: '主题交接',
      title: '跨会话主题交接',
      subtitle: '新会话只在你需要时取用当前主题状态；旧内容不会默认注入。',
      loading: '加载中…',
      retry: '重试',
      save: '保存',
      cancel: '取消',
      edit: '编辑',
      delete: '删除',
      confirmDelete: '确认删除',
      deleteHint: '删除卡片和卡片里的历史细节。DSH 原会话记录仍然存在，以后再整理同一主题时可能重新生成。',
      archive: '归档',
      restore: '恢复',
      refresh: '整理新更新',
      refreshing: '整理中…',
      pending: '待整理 {count} 条',
      noPending: '已是最新',
      active: '使用中',
      archived: '已归档',
      cards: '主题卡',
      search: '搜索标题、别名或状态…',
      noCards: '还没有主题卡。新会话需要某个主题时，会按需从历史会话生成。',
      noMatch: '没有匹配的主题。',
      noSelection: '选择左侧一张卡查看详情。',
      status: '当前状态',
      summary: '是什么',
      facts: '当前要点',
      changes: '近期变化',
      links: '相关主题',
      details: '可按需查看的历史细节',
      noDetails: '没有历史细节。',
      versions: '版本历史',
      noVersions: '没有历史版本。',
      updated: '更新于 {time}',
      created: '创建于 {time}',
      revision: '版本 {n}',
      settings: 'API 设置',
      settingsNote: '只在需要整理新更新时调用 API；不常驻本地模型。密钥只保存在本机。',
      endpoint: '完整接口地址',
      model: '模型',
      apiKey: 'API 密钥',
      keySet: '已设置；留空表示不改变',
      keyUnset: '未设置',
      clearKey: '清除密钥',
      enabled: '启用 API 整理',
      saveSettings: '保存设置',
      settingsSaved: '设置已保存',
      apiMissing: '还没有可用 API 密钥；需要整理新更新时要先填写。',
      backfill: '历史扫描',
      backfillNote: '扫描已关闭会话，并补录仍被列为 live 的会话在安装前的历史（与实时捕获自动去重），不会调用 API。子会话和需迁移的旧记录会跳过。',
      startBackfill: '重新扫描历史会话',
      backfillRunning: '正在扫描… {processed}/{total}',
      backfillDone: '已完成：扫描 {scanned} 个会话（实时会话补录 {live} 个），跳过 {skipped} 个',
      backfillNever: '尚未扫描',
      backfillError: '扫描出错：{error}',
      backfillUnavailable: '当前 DSH 配置没有 sessionQuery 服务，无法扫描历史。',
      backfillDoneAt: '上次扫描：{time}',
      archiveNote: '原始日志深度档案：流式解析全部会话的完整历史（包括已被上下文压缩掉的早期轮次），只保留截断后的轮次摘要，不调用 API；旧历史不会撑大当前卡片，也不会覆盖比卡片更新的状态。',
      archiveRunning: '正在建立深度档案… {processed}/{total}',
      archiveDone: '深度档案：已扫描 {scanned} 个原始会话，本次新增 {added} 轮，未变化跳过 {skipped} 个',
      archiveDoneAt: '深度档案完成时间：{time}',
      archiveError: '深度档案错误：{error}',
      archiveNever: '深度档案尚未扫描',
      editTitle: '标题',
      aliases: '别名（每行一个）',
      statusField: '当前状态',
      summaryField: '是什么（一句话）',
      factsField: '当前要点（每行一条）',
      changesField: '近期变化（每行一条）',
      linksField: '相关主题（每行：主题 | 备注）',
      detailsField: '历史细节（JSON 数组）',
      editHint: '保存后，下一次取用时模型看到的是修改后的当前卡。',
      invalidDetails: '历史细节需要是 JSON 数组，每项包含 title 和 content。',
      requestFailed: '请求失败：{error}',
      saveFailed: '保存失败：{error}',
      noPendingDetail: '没有新的相关会话记录需要整理。',
      detailsToggle: '展开',
      versionShow: '查看',
      versionHide: '收起',
      cardCount: '{count} 张卡',
      turnCount: '{count} 轮会话记录',
      loadingCard: '读取卡片…',
      keyCleared: '密钥已清除',
      started: '已开始扫描',
      currentStatus: '当前状态',
      historicalWarning: '以下是历史细节，可能与当前状态不同；请先看当前状态。',
      noArchived: '没有已归档的主题。',
      open: '打开',
      close: '收起',
      settingsSavedNoKey: '设置已保存；尚未设置 API 密钥。',
      apiDisabled: 'API 整理已关闭。',
      edited: '已保存修改',
      copied: '已复制',
      cancelEdit: '取消编辑',
      editAction: '保存修改',
      deleteAction: '确认删除',
      deleteCancel: '不删了',
      toggleArchived: '显示归档',
      hideArchived: '隐藏归档',
    }

    const en = {
      nav: 'Topic handoff',
      title: 'Cross-session topic handoff',
      subtitle: 'A new session fetches a current topic state only when it needs it; old content is not injected by default.',
      loading: 'Loading…',
      retry: 'Retry',
      save: 'Save',
      cancel: 'Cancel',
      edit: 'Edit',
      delete: 'Delete',
      confirmDelete: 'Confirm delete',
      deleteHint: 'Deletes the card and its stored details. The original DSH sessions remain, so a later lookup may rebuild the same topic.',
      archive: 'Archive',
      restore: 'Restore',
      refresh: 'Merge new updates',
      refreshing: 'Merging…',
      pending: '{count} pending',
      noPending: 'Up to date',
      active: 'Active',
      archived: 'Archived',
      cards: 'Topic cards',
      search: 'Search title, alias, or status…',
      noCards: 'No topic cards yet. A new session builds one on demand from earlier sessions.',
      noMatch: 'No matching topics.',
      noSelection: 'Select a card to view its details.',
      status: 'Current status',
      summary: 'What it is',
      facts: 'Current facts',
      changes: 'Recent changes',
      links: 'Related topics',
      details: 'Historical details available on request',
      noDetails: 'No stored details.',
      versions: 'Versions',
      noVersions: 'No earlier versions.',
      updated: 'Updated {time}',
      created: 'Created {time}',
      revision: 'Revision {n}',
      settings: 'API settings',
      settingsNote: 'The API is called only when new updates need merging; no local model is kept running. The key stays on this machine.',
      endpoint: 'Full endpoint URL',
      model: 'Model',
      apiKey: 'API key',
      keySet: 'Set; leave blank to keep it',
      keyUnset: 'Not set',
      clearKey: 'Clear key',
      enabled: 'Enable API merging',
      saveSettings: 'Save settings',
      settingsSaved: 'Settings saved',
      apiMissing: 'No usable API key yet; configure one before merging new updates.',
      backfill: 'History scan',
      backfillNote: 'Indexes closed sessions and backfills pre-install history of sessions still marked live (deduplicated against live capture) without calling the API. Subagent and legacy records are skipped.',
      startBackfill: 'Rescan history',
      backfillRunning: 'Scanning… {processed}/{total}',
      backfillDone: 'Done: scanned {scanned} sessions ({live} live-session bootstraps), skipped {skipped}',
      backfillNever: 'Not scanned yet',
      backfillError: 'Scan error: {error}',
      backfillUnavailable: 'This DSH profile has no sessionQuery service, so history cannot be scanned.',
      backfillDoneAt: 'Last scan: {time}',
      archiveNote: 'Deep archive: streams every raw session log, including turns compacted away from the visible surface, and stores only compact turn summaries without calling the API. Old history does not enlarge current cards or override newer card state.',
      archiveRunning: 'Building deep archive… {processed}/{total}',
      archiveDone: 'Deep archive: scanned {scanned} raw sessions, added {added} turns, skipped {skipped} unchanged',
      archiveDoneAt: 'Deep archive completed: {time}',
      archiveError: 'Deep archive error: {error}',
      archiveNever: 'Deep archive not scanned yet',
      editTitle: 'Title',
      aliases: 'Aliases (one per line)',
      statusField: 'Current status',
      summaryField: 'What it is (one sentence)',
      factsField: 'Current facts (one per line)',
      changesField: 'Recent changes (one per line)',
      linksField: 'Related topics (one per line: topic | note)',
      detailsField: 'Historical details (JSON array)',
      editHint: 'After saving, the next lookup sees the edited current card.',
      invalidDetails: 'Historical details must be a JSON array of objects with title and content.',
      requestFailed: 'Request failed: {error}',
      saveFailed: 'Save failed: {error}',
      noPendingDetail: 'No new relevant session records to merge.',
      detailsToggle: 'Expand',
      versionShow: 'Show',
      versionHide: 'Hide',
      cardCount: '{count} cards',
      turnCount: '{count} stored turns',
      loadingCard: 'Reading card…',
      keyCleared: 'Key cleared',
      started: 'Scan started',
      currentStatus: 'Current status',
      historicalWarning: 'This is historical detail and may differ from the current status; read the current status first.',
      noArchived: 'No archived topics.',
      open: 'Open',
      close: 'Close',
      settingsSavedNoKey: 'Settings saved; no API key set yet.',
      apiDisabled: 'API merging is off.',
      edited: 'Changes saved',
      copied: 'Copied',
      cancelEdit: 'Cancel editing',
      editAction: 'Save changes',
      deleteAction: 'Confirm delete',
      deleteCancel: 'Keep it',
      toggleArchived: 'Show archived',
      hideArchived: 'Hide archived',
    }

    function formatTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString()
    }

    function lines(text) {
      return String(text ?? '').split(/\r?\n/).map(item => item.trim()).filter(Boolean)
    }

    function Button({ children, onClick, primary, danger, disabled, title, type }) {
      return h('button', {
        type: type ?? 'button',
        className: `th-btn${primary ? ' th-btn-primary' : ''}${danger ? ' th-btn-danger' : ''}`,
        onClick,
        disabled,
        title,
      }, children)
    }

    function Field({ label, children }) {
      return h('label', { className: 'th-field' },
        h('span', { className: 'th-label' }, label),
        children)
    }

    function Icon({ size }) {
      const edge = Number.isFinite(size) ? size : 18
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': true,
        focusable: 'false',
      },
      h('rect', { x: 5, y: 7, width: 15, height: 20, rx: 3, stroke: 'currentColor', strokeWidth: 2 }),
      h('rect', { x: 14, y: 11, width: 17, height: 18, rx: 3, stroke: 'currentColor', strokeWidth: 2, fill: 'var(--dsw-alias-bg-layer-1)' }),
      h('path', { d: 'M18 16h9M18 20h6M18 24h8', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }))
    }

    function Section({ t, rpc }) {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [filter, setFilter] = useState('')
      const [showArchived, setShowArchived] = useState(true)
      const [selectedId, setSelectedId] = useState(null)
      const [card, setCard] = useState(null)
      const [cardLoading, setCardLoading] = useState(false)
      const [busy, setBusy] = useState('')
      const [confirmDelete, setConfirmDelete] = useState(false)
      const [viewVersion, setViewVersion] = useState(null)
      const [editing, setEditing] = useState(false)
      const [editForm, setEditForm] = useState(null)
      const [settingsForm, setSettingsForm] = useState({
        endpoint: '',
        model: '',
        enabled: true,
        key: '',
      })

      const loadState = useCallback(async () => {
        const next = await rpc('state', {})
        setData(next)
        return next
      }, [rpc])

      const loadCard = useCallback(async id => {
        if (!id) {
          setCard(null)
          return
        }
        setCardLoading(true)
        try {
          const next = await rpc('card', { id })
          setCard(next)
          setSelectedId(next.id)
          setEditing(false)
          setConfirmDelete(false)
          setViewVersion(null)
        } finally {
          setCardLoading(false)
        }
      }, [rpc])

      const reload = useCallback(async () => {
        try {
          const next = await loadState()
          if (selectedId) await loadCard(selectedId)
          return next
        } catch (err) {
          setError(t('requestFailed', { error: err?.message ?? String(err) }))
          return null
        }
      }, [loadState, loadCard, selectedId, t])

      useEffect(() => {
        let active = true
        setLoading(true)
        loadState()
          .catch(err => { if (active) setError(t('requestFailed', { error: err?.message ?? String(err) })) })
          .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
      }, [loadState, t])

      useEffect(() => {
        if (!data?.settings) return
        setSettingsForm({
          endpoint: data.settings.apiEndpoint ?? '',
          model: data.settings.apiModel ?? '',
          enabled: data.settings.apiEnabled !== false,
          key: '',
        })
      }, [data?.settings?.apiEndpoint, data?.settings?.apiModel, data?.settings?.apiEnabled])

      useEffect(() => {
        if (!data?.backfill?.running && !data?.backfill?.archive?.running) return undefined
        const timer = setInterval(() => {
          loadState().catch(() => {})
        }, 1500)
        return () => clearInterval(timer)
      }, [data?.backfill?.running, data?.backfill?.archive?.running, loadState])

      const cards = useMemo(() => {
        const list = data?.cards ?? []
        const needle = filter.trim().toLowerCase()
        return list.filter(item => {
          if (!showArchived && item.archived) return false
          if (!needle) return true
          return [item.title, item.status, item.summary, ...(item.aliases ?? [])]
            .filter(Boolean)
            .some(value => String(value).toLowerCase().includes(needle))
        }).sort((a, b) => Number(a.archived) - Number(b.archived) || b.updatedAt.localeCompare(a.updatedAt))
      }, [data?.cards, filter, showArchived])

      const run = useCallback(async (label, action, success) => {
        setBusy(label)
        setError('')
        setNotice('')
        try {
          const result = await action()
          if (success) setNotice(success)
          return result
        } catch (err) {
          setError(t('requestFailed', { error: err?.message ?? String(err) }))
          return undefined
        } finally {
          setBusy('')
        }
      }, [t])

      const onSelect = useCallback(async id => {
        setError('')
        setNotice('')
        setEditing(false)
        setConfirmDelete(false)
        setViewVersion(null)
        try {
          await loadCard(id)
        } catch (err) {
          setError(t('requestFailed', { error: err?.message ?? String(err) }))
        }
      }, [loadCard, t])

      const onRefresh = useCallback(async () => {
        if (!card) return
        await run('refresh', async () => {
          const next = await rpc('refresh', { id: card.id })
          setCard(next)
          await loadState()
          setNotice(next.pendingCount > 0 ? t('pending', { count: next.pendingCount }) : t('noPendingDetail'))
        })
      }, [card, rpc, run, loadState, t])

      const startEdit = useCallback(() => {
        if (!card) return
        setEditForm({
          title: card.title ?? '',
          aliases: (card.aliases ?? []).join('\n'),
          status: card.status ?? '',
          summary: card.summary ?? '',
          facts: (card.facts ?? []).join('\n'),
          changes: (card.changes ?? []).join('\n'),
          links: (card.links ?? []).map(link => `${link.topic}${link.note ? ` | ${link.note}` : ''}`).join('\n'),
          details: JSON.stringify(card.details ?? [], null, 2),
        })
        setEditing(true)
        setConfirmDelete(false)
      }, [card])

      const saveEdit = useCallback(async () => {
        if (!card || !editForm) return
        let details
        try {
          details = JSON.parse(editForm.details || '[]')
        } catch {
          setError(t('invalidDetails'))
          return
        }
        if (!Array.isArray(details)) {
          setError(t('invalidDetails'))
          return
        }
        const links = lines(editForm.links).map(line => {
          const [topic, ...rest] = line.split('|')
          return { topic: topic.trim(), note: rest.join('|').trim() }
        }).filter(item => item.topic)
        const patch = {
          title: editForm.title,
          aliases: lines(editForm.aliases),
          status: editForm.status,
          summary: editForm.summary,
          facts: lines(editForm.facts),
          changes: lines(editForm.changes),
          links,
          details,
        }
        await run('save', async () => {
          const next = await rpc('save', { id: card.id, patch })
          setCard(next)
          setEditing(false)
          await loadState()
          setNotice(t('edited'))
        })
      }, [card, editForm, rpc, run, loadState, t])

      const toggleArchive = useCallback(async () => {
        if (!card) return
        await run('archive', async () => {
          const next = await rpc('archive', { id: card.id, archived: !card.archived })
          setCard(next)
          await loadState()
        })
      }, [card, rpc, run, loadState])

      const removeCard = useCallback(async () => {
        if (!card) return
        await run('delete', async () => {
          await rpc('delete', { id: card.id })
          setCard(null)
          setSelectedId(null)
          setEditing(false)
          setConfirmDelete(false)
          await loadState()
        })
      }, [card, rpc, run, loadState])

      const saveSettings = useCallback(async () => {
        await run('settings', async () => {
          const payload = {
            apiEndpoint: settingsForm.endpoint,
            apiModel: settingsForm.model,
            apiEnabled: settingsForm.enabled,
          }
          if (settingsForm.key.trim() !== '') payload.apiKey = settingsForm.key.trim()
          const result = await rpc('settings', payload)
          setData(result.state)
          setSettingsForm(form => ({ ...form, key: '' }))
          setNotice(result.state.settings.apiKeySet ? t('settingsSaved') : t('settingsSavedNoKey'))
        })
      }, [settingsForm, rpc, run, t])

      const clearKey = useCallback(async () => {
        await run('key', async () => {
          const result = await rpc('settings', { clearKey: true })
          setData(result.state)
          setSettingsForm(form => ({ ...form, key: '' }))
          setNotice(t('keyCleared'))
        })
      }, [rpc, run, t])

      const runBackfill = useCallback(async () => {
        await run('backfill', async () => {
          await rpc('backfill', { force: true })
          await loadState()
          setNotice(t('started'))
        })
      }, [rpc, run, loadState, t])

      const detailContent = useCallback(detail => {
        if (!detail) return null
        return h('details', { className: 'th-detail', key: detail.title },
          h('summary', { className: 'th-summary' },
            h('span', { className: 'th-detailTitle' }, detail.title || 'detail'),
            h('span', { className: 'th-hint' }, t('detailsToggle'))),
          h('div', { className: 'th-hint' }, t('historicalWarning')),
          h('pre', { className: 'th-pre' }, detail.content ?? ''))
      }, [t])

      const renderCard = () => {
        if (!selectedId) return h('div', { className: 'th-empty' }, t('noSelection'))
        if (cardLoading) return h('div', { className: 'th-empty' }, t('loadingCard'))
        if (!card) return h('div', { className: 'th-empty' }, t('noSelection'))
        if (editing && editForm) {
          return h('div', { className: 'th-detailPanel' },
            h('div', { className: 'th-row th-between' },
              h('strong', null, card.title || ''),
              h(Button, { onClick: () => setEditing(false) }, t('cancelEdit'))),
            h('div', { className: 'th-grid' },
              h(Field, { label: t('editTitle') },
                h('input', { className: 'th-input', value: editForm.title, onChange: event => setEditForm({ ...editForm, title: event.target.value }) })),
              h(Field, { label: t('aliases') },
                h('textarea', { className: 'th-textarea', value: editForm.aliases, onChange: event => setEditForm({ ...editForm, aliases: event.target.value }) })),
              h(Field, { label: t('statusField') },
                h('input', { className: 'th-input', value: editForm.status, onChange: event => setEditForm({ ...editForm, status: event.target.value }) })),
              h(Field, { label: t('summaryField') },
                h('input', { className: 'th-input', value: editForm.summary, onChange: event => setEditForm({ ...editForm, summary: event.target.value }) })),
              h(Field, { label: t('factsField') },
                h('textarea', { className: 'th-textarea', value: editForm.facts, onChange: event => setEditForm({ ...editForm, facts: event.target.value }) })),
              h(Field, { label: t('changesField') },
                h('textarea', { className: 'th-textarea', value: editForm.changes, onChange: event => setEditForm({ ...editForm, changes: event.target.value }) })),
              h(Field, { label: t('linksField') },
                h('textarea', { className: 'th-textarea', value: editForm.links, onChange: event => setEditForm({ ...editForm, links: event.target.value }) })),
              h(Field, { label: t('detailsField') },
                h('textarea', { className: 'th-textarea th-mono', value: editForm.details, onChange: event => setEditForm({ ...editForm, details: event.target.value }) })),
            ),
            h('div', { className: 'th-hint' }, t('editHint')),
            h('div', { className: 'th-row' },
              h(Button, { primary: true, onClick: saveEdit, disabled: busy === 'save' }, t('editAction')),
              h(Button, { onClick: () => setEditing(false) }, t('cancelEdit'))))
        }
        const details = card.details ?? []
        const versions = [...(card.versions ?? [])].reverse()
        return h('div', { className: 'th-detailPanel' },
          h('div', { className: 'th-row th-between' },
            h('div', null,
              h('div', { className: 'th-title' }, card.title),
              h('div', { className: 'th-hint' }, t('revision', { n: card.revision }))),
            h('div', { className: 'th-badges' },
              h('span', { className: `th-badge${card.archived ? ' th-badge-archived' : ''}` }, card.archived ? t('archived') : t('active')),
              h('span', { className: 'th-badge' }, card.pendingCount > 0 ? t('pending', { count: card.pendingCount }) : t('noPending')))),
          h('div', { className: 'th-row th-actions' },
            h(Button, { primary: true, onClick: onRefresh, disabled: Boolean(busy) || card.archived }, busy === 'refresh' ? t('refreshing') : t('refresh')),
            h(Button, { onClick: startEdit, disabled: Boolean(busy) }, t('edit')),
            h(Button, { onClick: toggleArchive, disabled: Boolean(busy) }, card.archived ? t('restore') : t('archive')),
            h(Button, { danger: true, onClick: () => setConfirmDelete(true), disabled: Boolean(busy) }, t('delete'))),
          confirmDelete
            ? h('div', { className: 'th-danger' },
              h('div', null, t('deleteHint')),
              h('div', { className: 'th-row' },
                h(Button, { danger: true, onClick: removeCard, disabled: Boolean(busy) }, t('deleteAction')),
                h(Button, { onClick: () => setConfirmDelete(false), disabled: Boolean(busy) }, t('deleteCancel'))))
            : null,
          h('div', { className: 'th-hint' }, `${t('created', { time: formatTime(card.createdAt) })} · ${t('updated', { time: formatTime(card.updatedAt) })}`),
          card.status ? h('div', { className: 'th-section' }, h('div', { className: 'th-sectionTitle' }, t('status')), h('div', { className: 'th-status' }, card.status)) : null,
          card.summary ? h('div', { className: 'th-section' }, h('div', { className: 'th-sectionTitle' }, t('summary')), h('div', null, card.summary)) : null,
          (card.facts ?? []).length > 0 ? h('div', { className: 'th-section' },
            h('div', { className: 'th-sectionTitle' }, t('facts')),
            h('ul', { className: 'th-list' }, card.facts.map((fact, index) => h('li', { key: index }, fact)))) : null,
          (card.changes ?? []).length > 0 ? h('div', { className: 'th-section' },
            h('div', { className: 'th-sectionTitle' }, t('changes')),
            h('ul', { className: 'th-list' }, card.changes.map((change, index) => h('li', { key: index }, change)))) : null,
          (card.links ?? []).length > 0 ? h('div', { className: 'th-section' },
            h('div', { className: 'th-sectionTitle' }, t('links')),
            h('ul', { className: 'th-list' }, card.links.map((link, index) => h('li', { key: index }, `${link.topic}${link.note ? ` — ${link.note}` : ''}`)))) : null,
          details.length > 0 ? h('div', { className: 'th-section' },
            h('div', { className: 'th-sectionTitle' }, `${t('details')} (${details.length})`),
            details.map(detailContent)) : h('div', { className: 'th-hint' }, t('noDetails')),
          versions.length > 0 ? h('div', { className: 'th-section' },
            h('div', { className: 'th-sectionTitle' }, t('versions')),
            versions.map((version, index) => h('div', { className: 'th-version', key: `${version.revision}-${index}` },
              h('button', {
                type: 'button',
                className: 'th-linkButton',
                onClick: () => setViewVersion(viewVersion === version ? null : version),
              }, `${t('revision', { n: version.revision })} · ${formatTime(version.at)} · ${version.archived ? t('archived') : t('active')} · ${version.status || ''}`),
              viewVersion === version ? h('pre', { className: 'th-pre' }, JSON.stringify(version, null, 2)) : null)))
            : null)
      }

      const css = `
        .th-wrap { width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 14px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.45; }
        .th-header { display: flex; flex-direction: column; gap: 4px; }
        .th-title { font-size: 16px; font-weight: 600; line-height: 1.35; }
        .th-sub, .th-hint, .th-label { color: var(--dsw-alias-label-secondary); font-size: 12px; }
        .th-hint { line-height: 1.45; }
        .th-card { border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 12px; min-width: 0; }
        .th-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .th-between { justify-content: space-between; align-items: flex-start; }
        .th-actions { margin: 10px 0 2px; }
        .th-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-top: 10px; }
        .th-layout { display: grid; grid-template-columns: minmax(220px, 0.85fr) minmax(0, 1.5fr); gap: 14px; align-items: start; }
        .th-listCol, .th-detailPanel { min-width: 0; }
        .th-search { margin: 6px 0 8px; }
        .th-cardList { display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; padding-right: 2px; }
        .th-listItem { width: 100%; text-align: left; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); padding: 8px 9px; cursor: pointer; font: inherit; display: flex; flex-direction: column; gap: 3px; }
        .th-listItem:hover { background: var(--dsw-alias-bg-layer-2); }
        .th-listItemSelected { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-brand-primary); }
        .th-listTitle { font-weight: 600; overflow-wrap: anywhere; }
        .th-listStatus { color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
        .th-badge { display: inline-flex; align-items: center; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); padding: 1px 8px; font-size: 11px; white-space: nowrap; }
        .th-badge-archived { color: var(--dsw-alias-label-tertiary); }
        .th-badges { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
        .th-btn { font: inherit; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; min-height: 28px; padding: 0 10px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
        .th-btn:hover { background: var(--dsw-alias-bg-layer-1); }
        .th-btn:disabled { opacity: 0.55; cursor: default; }
        .th-btn-primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-inverted); border-color: transparent; }
        .th-btn-primary:hover { filter: brightness(1.05); background: var(--dsw-alias-brand-primary); }
        .th-btn-danger { color: var(--dsw-alias-state-error-primary); }
        .th-input, .th-textarea { box-sizing: border-box; width: 100%; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); padding: 7px 9px; font: inherit; }
        .th-textarea { min-height: 72px; resize: vertical; }
        .th-mono, .th-pre { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); }
        .th-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
        .th-check { display: flex; align-items: center; gap: 8px; }
        .th-section { margin-top: 12px; }
        .th-sectionTitle { font-weight: 600; margin-bottom: 4px; }
        .th-status { font-weight: 600; }
        .th-list { margin: 0; padding-left: 18px; }
        .th-list li { margin: 2px 0; overflow-wrap: anywhere; }
        .th-detail { border-top: 0.5px solid var(--dsw-alias-border-l2); padding: 8px 0; }
        .th-summary { cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .th-detailTitle { font-weight: 600; overflow-wrap: anywhere; }
        .th-pre { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; background: var(--dsw-alias-bg-layer-2); border-radius: 8px; padding: 8px; max-height: 320px; overflow: auto; margin: 6px 0 0; font-size: 12px; }
        .th-empty { color: var(--dsw-alias-label-secondary); padding: 24px 0; text-align: center; }
        .th-error { color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
        .th-notice { color: var(--dsw-alias-state-success-primary); overflow-wrap: anywhere; }
        .th-version { margin-top: 6px; }
        .th-linkButton { background: none; border: 0; padding: 0; color: var(--dsw-alias-brand-primary); font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
        .th-danger { border: 0.5px solid var(--dsw-alias-state-error-primary); border-radius: 8px; padding: 8px; margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
        .th-settingsGrid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
        .th-wide { grid-column: 1 / -1; }
        @media (max-width: 640px) {
          .th-layout { grid-template-columns: minmax(0, 1fr); }
          .th-settingsGrid { grid-template-columns: minmax(0, 1fr); }
          .th-wide { grid-column: auto; }
        }
      `

      if (loading && !data) {
        return h('div', { className: 'th-wrap' },
          h('style', null, css),
          h('div', { className: 'th-title' }, t('title')),
          h('div', { className: 'th-empty' }, t('loading')))
      }

      const backfill = data?.backfill ?? {}
      const settings = data?.settings ?? {}
      const settingsMissing = !settings.apiKeySet

      return h('div', { className: 'th-wrap' },
        h('style', null, css),
        h('div', { className: 'th-header' },
          h('div', { className: 'th-title' }, t('title')),
          h('div', { className: 'th-sub' }, t('subtitle')),
          data ? h('div', { className: 'th-row th-hint' },
            h('span', null, t('cardCount', { count: data.totals?.cards ?? 0 })),
            h('span', null, '·'),
            h('span', null, t('turnCount', { count: data.totals?.turns ?? 0 }))) : null),
        h('div', { className: 'th-card' },
          h('div', { className: 'th-row th-between' },
            h('div', { className: 'th-sectionTitle' }, t('settings')),
            h('div', { className: 'th-row' },
              settingsMissing ? h('span', { className: 'th-badge' }, t('apiMissing')) : null,
              h(Button, { onClick: clearKey, disabled: Boolean(busy) || !settings.apiKeySet }, t('clearKey')))),
          h('div', { className: 'th-hint' }, t('settingsNote')),
          h('div', { className: 'th-grid th-settingsGrid' },
            h(Field, { label: t('endpoint') },
              h('input', { className: 'th-input', value: settingsForm.endpoint, onChange: event => setSettingsForm({ ...settingsForm, endpoint: event.target.value }), placeholder: 'https://api.deepseek.com/chat/completions' })),
            h(Field, { label: t('model') },
              h('input', { className: 'th-input', value: settingsForm.model, onChange: event => setSettingsForm({ ...settingsForm, model: event.target.value }), placeholder: 'deepseek-chat' })),
            h(Field, { label: `${t('apiKey')} · ${settings.apiKeySet ? t('keySet') : t('keyUnset')}` },
              h('input', { className: 'th-input', type: 'password', autoComplete: 'off', value: settingsForm.key, onChange: event => setSettingsForm({ ...settingsForm, key: event.target.value }), placeholder: settings.apiKeySet ? t('keySet') : t('keyUnset') })),
            h('label', { className: 'th-check' },
              h('input', { type: 'checkbox', checked: settingsForm.enabled, onChange: event => setSettingsForm({ ...settingsForm, enabled: event.target.checked }) }),
              h('span', null, t('enabled')))),
          h('div', { className: 'th-row' },
            h(Button, { primary: true, onClick: saveSettings, disabled: Boolean(busy) }, t('saveSettings')))),
        h('div', { className: 'th-card' },
          h('div', { className: 'th-row th-between' },
            h('div', { className: 'th-sectionTitle' }, t('backfill')),
            h(Button, { onClick: runBackfill, disabled: Boolean(busy) || !backfill.available || backfill.running }, t('startBackfill'))),
          h('div', { className: 'th-hint' }, t('backfillNote')),
          h('div', { className: 'th-hint' },
            !backfill.available ? t('backfillUnavailable')
              : backfill.running ? t('backfillRunning', { processed: backfill.processed ?? 0, total: backfill.total ?? 0 })
                : backfill.completedAt ? t('backfillDone', { scanned: backfill.scanned ?? 0, live: backfill.bootstrappedLive ?? 0, skipped: backfill.skippedLive ?? 0 })
                  : t('backfillNever')),
          backfill.error ? h('div', { className: 'th-error' }, t('backfillError', { error: backfill.error })) : null,
          backfill.completedAt ? h('div', { className: 'th-hint' }, t('backfillDoneAt', { time: formatTime(backfill.completedAt) })) : null,
          backfill.archive ? h('div', { className: 'th-hint' }, t('archiveNote')) : null,
          backfill.archive ? h('div', { className: 'th-hint' },
            !backfill.archive.available ? null
              : backfill.archive.running ? t('archiveRunning', { processed: backfill.archive.processed ?? 0, total: backfill.archive.total ?? 0 })
                : backfill.archive.completedAt ? t('archiveDone', { scanned: backfill.archive.scanned ?? 0, added: backfill.archive.addedTurns ?? 0, skipped: backfill.archive.skipped ?? 0 })
                  : t('archiveNever')) : null,
          backfill.archive?.error ? h('div', { className: 'th-error' }, t('archiveError', { error: backfill.archive.error })) : null,
          backfill.archive?.completedAt ? h('div', { className: 'th-hint' }, t('archiveDoneAt', { time: formatTime(backfill.archive.completedAt) })) : null),
        error ? h('div', { className: 'th-error' }, error) : null,
        notice ? h('div', { className: 'th-notice' }, notice) : null,
        h('div', { className: 'th-row th-between' },
          h('div', { className: 'th-sectionTitle' }, t('cards')),
          h(Button, { onClick: () => setShowArchived(!showArchived) }, showArchived ? t('hideArchived') : t('toggleArchived'))),
        h('div', { className: 'th-layout' },
          h('div', { className: 'th-listCol' },
            h('input', {
              className: 'th-input th-search',
              value: filter,
              onChange: event => setFilter(event.target.value),
              placeholder: t('search'),
              'aria-label': t('search'),
            }),
            cards.length === 0
              ? h('div', { className: 'th-empty' }, data?.cards?.length ? t('noMatch') : t('noCards'))
              : h('div', { className: 'th-cardList' }, cards.map(item => h('button', {
                key: item.id,
                type: 'button',
                className: `th-listItem${selectedId === item.id ? ' th-listItemSelected' : ''}`,
                onClick: () => onSelect(item.id),
              },
              h('span', { className: 'th-listTitle' }, item.title || item.id),
              h('span', { className: 'th-listStatus' }, `${item.status || '—'}${item.archived ? ` · ${t('archived')}` : ''}`),
              h('span', { className: 'th-hint' }, t('updated', { time: formatTime(item.updatedAt) }))))),
            h('div', { className: 'th-hint' }, data?.loadWarning ?? '')),
          h('div', { className: 'th-card' }, renderCard())))
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        const connection = ctx.get('connection')
        if (!connection?.rpc?.call) {
          ctx.logger?.warn?.('[topic-handoff] connection RPC is unavailable; the management page cannot load data')
          return
        }
        const t = ctx.locale.bind(NS)
        const rpc = async (endpoint, payload) => {
          const result = await connection.rpc.call('/topic-handoff', endpoint, payload ?? {})
          if (!result || result.ok !== true) {
            const error = new Error(result?.error?.message || 'Topic handoff request failed')
            error.code = result?.error?.code
            throw error
          }
          return result.value
        }
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'topic-handoff: dictionaries')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'topic-handoff',
          order: 100,
          label: () => t('nav'),
          inject: () => ({ t, rpc }),
        }, Section))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'topic-handoff',
          label: () => t('nav'),
        }, Icon))
      },
    }
  },
})
