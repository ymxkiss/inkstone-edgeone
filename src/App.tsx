import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, FilePlus2, Loader2, RefreshCw } from 'lucide-react'
import { api, ApiError, setUnauthorizedHandler } from './api'
import { Editor, type EditorHandle } from './components/Editor'
import { EditorToolbar } from './components/EditorToolbar'
import { LoginPage } from './components/LoginPage'
import { PasswordDialog } from './components/PasswordDialog'
import { Preview } from './components/Preview'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { Topbar } from './components/Topbar'
import { countText, deriveTitle } from './lib/format'
import type { AuthStatus, AuthUser, Draft, Filter, Folder, Note, SaveState, ViewMode } from './types'

const SAVE_DELAY = 800
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

function toDraft(note: Note): Draft {
  return {
    id: note.id,
    title: note.title,
    content: note.content,
    folderId: note.folderId,
    isPinned: note.isPinned,
    isStarred: note.isStarred,
    rev: note.rev,
  }
}

function sortNotes(list: Note[]): Note[] {
  return [...list].sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.updatedAt - a.updatedAt)
}

function computeVisible(notes: Note[], filter: Filter, query: string): Note[] {
  const q = query.trim().toLowerCase()
  const filtered = notes.filter((note) => {
    if (filter.kind === 'trash') return note.deletedAt !== null
    if (note.deletedAt !== null) return false
    if (filter.kind === 'starred' && !note.isStarred) return false
    if (filter.kind === 'folder' && note.folderId !== filter.folderId) return false
    if (!q) return true
    return note.title.toLowerCase().includes(q) || note.content.toLowerCase().includes(q)
  })
  return sortNotes(filtered)
}

function initialTheme(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function initialMode(): ViewMode {
  const saved = localStorage.getItem('inkstone.mode')
  return saved === 'edit' || saved === 'split' || saved === 'preview' ? saved : 'split'
}

export default function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [notes, setNotes] = useState<Note[]>([])
  const [folders, setFolders] = useState<Folder[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [filter, setFilter] = useState<Filter>({ kind: 'all' })
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<ViewMode>(initialMode)
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme)
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [storage, setStorage] = useState<'edgeone-blob' | 'local-fs'>('edgeone-blob')
  const [toast, setToast] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [editorScroller, setEditorScroller] = useState<HTMLElement | null>(null)

  const draftRef = useRef<Draft | null>(null)
  const notesRef = useRef<Note[]>([])
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const pendingRef = useRef(false)
  const saveTimerRef = useRef<number | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<EditorHandle>(null)
  const previewPaneRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    notesRef.current = notes
  }, [notes])

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600)
  }, [])

  const applyDraft = useCallback((next: Draft | null) => {
    draftRef.current = next
    setDraft(next)
  }, [])

  // -------------------------------------------------------------------------
  // Autosave
  // -------------------------------------------------------------------------

  const saveNow = useCallback(async (keepalive = false): Promise<void> => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const current = draftRef.current
    if (!current || !dirtyRef.current) return
    if (savingRef.current) {
      pendingRef.current = true
      return
    }
    savingRef.current = true
    dirtyRef.current = false
    const snapshot: Draft = { ...current }
    setSaveState('saving')
    try {
      const saved = await api.updateNote(snapshot.id, {
        title: snapshot.title,
        content: snapshot.content,
        folderId: snapshot.folderId,
        isPinned: snapshot.isPinned,
        isStarred: snapshot.isStarred,
        expectedRev: snapshot.rev,
      }, keepalive)
      setNotes((prev) => prev.map((note) => (note.id === saved.id ? saved : note)))
      const latest = draftRef.current
      if (latest && latest.id === saved.id) {
        const merged = { ...latest, rev: saved.rev }
        draftRef.current = merged
        setDraft(merged)
      }
      setSavedAt(saved.updatedAt)
      if (dirtyRef.current) {
        setSaveState('dirty')
        window.setTimeout(() => { void saveNow() }, 30)
      } else {
        setSaveState('saved')
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.note) {
        const server = error.note
        setNotes((prev) => prev.map((note) => (note.id === server.id ? server : note)))
        if (draftRef.current?.id === server.id) {
          const merged = toDraft(server)
          draftRef.current = merged
          setDraft(merged)
          dirtyRef.current = false
          setSaveState('saved')
          setSavedAt(server.updatedAt)
        }
        showToast('笔记已在别处更新，已载入最新版本')
      } else if (draftRef.current?.id === snapshot.id) {
        dirtyRef.current = true
        setSaveState('error')
        showToast(error instanceof Error ? error.message : '保存失败')
      }
    } finally {
      savingRef.current = false
      if (pendingRef.current) {
        pendingRef.current = false
        void saveNow()
      }
    }
  }, [showToast])

  const updateDraft = useCallback((patch: Partial<Draft>) => {
    const current = draftRef.current
    if (!current) return
    const next = { ...current, ...patch }
    draftRef.current = next
    setDraft(next)
    dirtyRef.current = true
    setSaveState('dirty')
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => { void saveNow() }, SAVE_DELAY)
  }, [saveNow])

  // -------------------------------------------------------------------------
  // Loading
  // -------------------------------------------------------------------------

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [loadedNotes, loadedFolders, health] = await Promise.all([
        api.listNotes(),
        api.listFolders(),
        api.health().catch(() => null),
      ])
      setNotes(loadedNotes)
      setFolders(loadedFolders)
      if (health?.storage === 'local-fs') setStorage('local-fs')
      else setStorage('edgeone-blob')
      setLoadError(null)
      // Sweep attachment blobs that no note references anymore (old orphans).
      void api.gcFiles().catch(() => {})
      if (!draftRef.current) {
        const first = sortNotes(loadedNotes.filter((note) => note.deletedAt === null))[0]
        if (first) {
          applyDraft(toDraft(first))
          setSavedAt(first.updatedAt)
          setSaveState('saved')
        }
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [applyDraft])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const status = await api.authStatus()
        if (cancelled) return
        setAuth(status)
        if (status.authenticated) await loadAll()
      } catch (error) {
        if (cancelled) return
        setAuth({ initialized: true, authenticated: false, user: null })
        setLoadError(error instanceof Error ? error.message : '无法连接服务')
      } finally {
        if (!cancelled) setAuthLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loadAll])

  useEffect(() => {
    setUnauthorizedHandler(() => {
      applyDraft(null)
      dirtyRef.current = false
      setNotes([])
      setFolders([])
      setAuth((prev) => (prev ? { ...prev, authenticated: false, user: null } : prev))
    })
    return () => setUnauthorizedHandler(null)
  }, [applyDraft])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('inkstone.theme', theme)
    } catch {
      // storage can be unavailable in private mode
    }
  }, [theme])

  useEffect(() => {
    try {
      localStorage.setItem('inkstone.mode', mode)
    } catch {
      // ignore
    }
  }, [mode])

  // Flush pending edits when the tab is hidden or closed.
  useEffect(() => {
    const flush = () => {
      if (dirtyRef.current) void saveNow(true)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [saveNow])

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  const selectNote = useCallback(async (id: string) => {
    setSidebarOpen(false)
    if (draftRef.current?.id === id) return
    await saveNow()
    const target = notesRef.current.find((note) => note.id === id)
    if (!target) return
    applyDraft(toDraft(target))
    dirtyRef.current = false
    setSaveState('saved')
    setSavedAt(target.updatedAt)
  }, [applyDraft, saveNow])

  const changeFilter = useCallback(async (next: Filter) => {
    setFilter(next)
    setSidebarOpen(false)
    await saveNow()
    const list = computeVisible(notesRef.current, next, query)
    const currentId = draftRef.current?.id
    if (list.some((note) => note.id === currentId)) return
    if (list.length) {
      const first = list[0]
      applyDraft(toDraft(first))
      dirtyRef.current = false
      setSaveState('saved')
      setSavedAt(first.updatedAt)
    } else {
      applyDraft(null)
      dirtyRef.current = false
    }
  }, [applyDraft, query, saveNow])

  const createNote = useCallback(async () => {
    await saveNow()
    try {
      const note = await api.createNote({ title: '', content: '' })
      setNotes((prev) => [note, ...prev])
      if (filter.kind === 'trash' || filter.kind === 'starred' || filter.kind === 'folder') setFilter({ kind: 'all' })
      setQuery('')
      applyDraft(toDraft(note))
      dirtyRef.current = false
      setSaveState('saved')
      setSavedAt(note.updatedAt)
      setSidebarOpen(false)
    } catch (error) {
      showToast(error instanceof Error ? error.message : '创建笔记失败')
    }
  }, [applyDraft, filter.kind, saveNow, showToast])

  const pickNextNote = useCallback((excludeId: string): Note | null => {
    const list = sortNotes(notesRef.current.filter((note) => note.deletedAt === null && note.id !== excludeId))
    return list[0] ?? null
  }, [])

  const trashActive = useCallback(async () => {
    const current = draftRef.current
    if (!current) return
    await saveNow()
    try {
      const trashed = await api.trashNote(current.id)
      setNotes((prev) => prev.map((note) => (note.id === trashed.id ? trashed : note)))
      showToast('已移到回收站')
      if (filter.kind === 'trash') {
        applyDraft(toDraft(trashed))
        dirtyRef.current = false
        setSavedAt(trashed.updatedAt)
        return
      }
      const next = pickNextNote(current.id)
      if (next) {
        applyDraft(toDraft(next))
        setSavedAt(next.updatedAt)
      } else {
        applyDraft(null)
      }
      dirtyRef.current = false
      setSaveState('saved')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除失败')
    }
  }, [applyDraft, filter.kind, pickNextNote, saveNow, showToast])

  const restoreActive = useCallback(async () => {
    const current = draftRef.current
    if (!current) return
    try {
      const restored = await api.restoreNote(current.id)
      setNotes((prev) => prev.map((note) => (note.id === restored.id ? restored : note)))
      applyDraft(toDraft(restored))
      setSavedAt(restored.updatedAt)
      dirtyRef.current = false
      setSaveState('saved')
      setFilter({ kind: 'all' })
      showToast('已从回收站恢复')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '恢复失败')
    }
  }, [applyDraft, showToast])

  const purgeActive = useCallback(async () => {
    const current = draftRef.current
    if (!current) return
    if (!window.confirm('彻底删除后无法恢复，确定继续吗？')) return
    try {
      await api.purgeNote(current.id)
      setNotes((prev) => prev.filter((note) => note.id !== current.id))
      const next = pickNextNote(current.id)
      if (next) {
        applyDraft(toDraft(next))
        setSavedAt(next.updatedAt)
      } else {
        applyDraft(null)
      }
      dirtyRef.current = false
      setSaveState('saved')
      showToast('已彻底删除')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除失败')
    }
  }, [applyDraft, pickNextNote, showToast])

  const togglePin = useCallback(() => {
    const current = draftRef.current
    if (!current) return
    updateDraft({ isPinned: !current.isPinned })
    void saveNow()
  }, [saveNow, updateDraft])

  const toggleStar = useCallback(() => {
    const current = draftRef.current
    if (!current) return
    updateDraft({ isStarred: !current.isStarred })
    void saveNow()
  }, [saveNow, updateDraft])

  const changeFolder = useCallback((folderId: string | null) => {
    updateDraft({ folderId })
    void saveNow()
  }, [saveNow, updateDraft])

  const uploadImage = useCallback(async (file: File) => {
    const target = draftRef.current
    if (!target) return
    if (file.size > MAX_IMAGE_BYTES) {
      showToast('图片不能超过 5 MB')
      return
    }
    setUploading(true)
    try {
      const uploaded = await api.uploadFile(file)
      const current = draftRef.current
      if (!current || current.id !== target.id) {
        // The user moved to another note while uploading; drop the orphan blob.
        void api.deleteFile(uploaded.id).catch(() => {})
        showToast('已切换笔记，图片未插入')
        return
      }
      const prefix = current.content && !current.content.endsWith('\n') ? '\n\n' : current.content ? '\n' : ''
      const alt = uploaded.filename.replace(/[[\]]/g, '')
      updateDraft({ content: `${current.content}${prefix}![${alt}](${uploaded.url})\n` })
      showToast('图片已上传到 EdgeOne Blob 存储')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '图片上传失败')
    } finally {
      setUploading(false)
    }
  }, [showToast, updateDraft])

  const createFolder = useCallback(async (name: string) => {
    try {
      const folder = await api.createFolder(name)
      setFolders((prev) => [...prev, folder])
      showToast(`已创建文件夹「${folder.name}」`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : '创建文件夹失败')
    }
  }, [showToast])

  const deleteFolder = useCallback(async (id: string) => {
    const folder = folders.find((item) => item.id === id)
    if (!folder) return
    if (!window.confirm(`删除文件夹「${folder.name}」？其中的笔记会移到未归档。`)) return
    try {
      await api.deleteFolder(id)
      const fresh = await api.listNotes()
      setFolders((prev) => prev.filter((item) => item.id !== id))
      setNotes(fresh)
      if (filter.kind === 'folder' && filter.folderId === id) setFilter({ kind: 'all' })
      const current = draftRef.current
      if (current && !dirtyRef.current) {
        const updated = fresh.find((note) => note.id === current.id)
        if (updated) applyDraft(toDraft(updated))
      }
      showToast('文件夹已删除')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除文件夹失败')
    }
  }, [applyDraft, filter, folders, showToast])

  const exportMarkdown = useCallback(() => {
    const current = draftRef.current
    if (!current) return
    const title = deriveTitle({ title: current.title, content: current.content })
    const blob = new Blob([current.content], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${title.replace(/[\\/:*?"<>|]/g, '_')}.md`
    anchor.click()
    URL.revokeObjectURL(url)
    showToast('已导出 Markdown 文件')
  }, [showToast])

  const handleAuthenticated = useCallback((user: AuthUser) => {
    setAuth({ initialized: true, authenticated: true, user })
    applyDraft(null)
    dirtyRef.current = false
    setNotes([])
    setFolders([])
    setLoadError(null)
    setLoading(true)
    void loadAll()
  }, [applyDraft, loadAll])

  const logout = useCallback(async () => {
    await saveNow()
    try {
      await api.logout()
    } catch {
      // The local UI signs out even when the network request fails.
    }
    applyDraft(null)
    dirtyRef.current = false
    setNotes([])
    setFolders([])
    setSaveState('saved')
    setSidebarOpen(false)
    setAuth((prev) => ({ initialized: prev?.initialized ?? true, authenticated: false, user: null }))
  }, [applyDraft, saveNow])

  // -------------------------------------------------------------------------
  // Derived data
  // -------------------------------------------------------------------------

  const activeId = draft?.id ?? null

  const listed = useMemo(() => notes.map((note) => (
    note.id === activeId && draft
      ? {
          ...note,
          title: draft.title,
          content: draft.content,
          folderId: draft.folderId,
          isPinned: draft.isPinned,
          isStarred: draft.isStarred,
        }
      : note
  )), [activeId, draft, notes])

  const visibleNotes = useMemo(() => computeVisible(listed, filter, query), [listed, filter, query])

  const counts = useMemo(() => {
    const active = listed.filter((note) => note.deletedAt === null)
    const folderCounts: Record<string, number> = {}
    for (const note of active) {
      if (note.folderId) folderCounts[note.folderId] = (folderCounts[note.folderId] ?? 0) + 1
    }
    return {
      all: active.length,
      starred: active.filter((note) => note.isStarred).length,
      trash: listed.filter((note) => note.deletedAt !== null).length,
      folders: folderCounts,
    }
  }, [listed])

  const stats = useMemo(() => countText(draft?.content ?? ''), [draft?.content])

  const activeNote = useMemo(() => notes.find((note) => note.id === activeId) ?? null, [activeId, notes])
  const trashed = Boolean(activeNote?.deletedAt)
  const storageLabel = storage === 'local-fs' ? '本地文件 · 开发模式' : 'EdgeOne Blob 存储'

  // Keep the editor and preview scrolled to the same relative position in split view.
  useEffect(() => {
    if (mode !== 'split' || activeId === null || trashed) return
    const previewPane = previewPaneRef.current
    if (!editorScroller || !previewPane) return

    editorScroller.scrollTop = 0
    previewPane.scrollTop = 0

    let expectedEditor: number | null = null
    let expectedPreview: number | null = null
    const maxScroll = (element: HTMLElement) => Math.max(0, element.scrollHeight - element.clientHeight)

    const onEditorScroll = () => {
      if (expectedEditor !== null) {
        const expected = expectedEditor
        expectedEditor = null
        if (Math.abs(editorScroller.scrollTop - expected) <= 1.5) return
      }
      const maxEditor = maxScroll(editorScroller)
      const maxPreview = maxScroll(previewPane)
      if (maxEditor <= 0 || maxPreview <= 0) return
      const target = (editorScroller.scrollTop / maxEditor) * maxPreview
      if (Math.abs(previewPane.scrollTop - target) < 0.5) return
      expectedPreview = target
      previewPane.scrollTop = target
    }

    const onPreviewScroll = () => {
      if (expectedPreview !== null) {
        const expected = expectedPreview
        expectedPreview = null
        if (Math.abs(previewPane.scrollTop - expected) <= 1.5) return
      }
      const maxEditor = maxScroll(editorScroller)
      const maxPreview = maxScroll(previewPane)
      if (maxEditor <= 0 || maxPreview <= 0) return
      const target = (previewPane.scrollTop / maxPreview) * maxEditor
      if (Math.abs(editorScroller.scrollTop - target) < 0.5) return
      expectedEditor = target
      editorScroller.scrollTop = target
    }

    editorScroller.addEventListener('scroll', onEditorScroll, { passive: true })
    previewPane.addEventListener('scroll', onPreviewScroll, { passive: true })
    return () => {
      editorScroller.removeEventListener('scroll', onEditorScroll)
      previewPane.removeEventListener('scroll', onPreviewScroll)
    }
  }, [mode, activeId, trashed, editorScroller])

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  if (authLoading) {
    return (
      <div className="auth-splash">
        <div className="brand-mark auth-mark" aria-hidden="true">
          <svg viewBox="0 0 32 32" width="24" height="24">
            <path d="M16 6.5c2.9 3.9 5.8 6.9 5.8 10.2a5.8 5.8 0 1 1-11.6 0c0-3.3 2.9-6.3 5.8-10.2z" fill="#E06A4F" />
          </svg>
        </div>
        <Loader2 size={18} className="spin" />
      </div>
    )
  }

  if (!auth?.authenticated) {
    return (
      <LoginPage
        status={auth ?? { initialized: true, authenticated: false, user: null }}
        onAuthenticated={handleAuthenticated}
      />
    )
  }

  return (
    <div className="app">
      <Sidebar
        notes={visibleNotes}
        folders={folders}
        counts={counts}
        filter={filter}
        onFilter={(next) => { void changeFilter(next) }}
        query={query}
        onQuery={setQuery}
        activeId={activeId}
        onSelect={(id) => { void selectNote(id) }}
        onCreate={() => { void createNote() }}
        onCreateFolder={(name) => { void createFolder(name) }}
        onDeleteFolder={(id) => { void deleteFolder(id) }}
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        storageLabel={storageLabel}
        username={auth.user?.username ?? ''}
        onLogout={() => { void logout() }}
        onChangePassword={() => setPasswordOpen(true)}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      <main className="workspace">
        <Topbar
          draft={draft}
          trashed={trashed}
          folders={folders}
          mode={mode}
          saveState={saveState}
          savedAt={savedAt}
          onOpenSidebar={() => setSidebarOpen(true)}
          onTitleChange={(title) => updateDraft({ title })}
          onFolderChange={changeFolder}
          onModeChange={setMode}
          onTogglePin={togglePin}
          onToggleStar={toggleStar}
          onPickImage={() => fileInputRef.current?.click()}
          onExport={exportMarkdown}
          onTrash={() => { void trashActive() }}
          onRestore={() => { void restoreActive() }}
          onPurge={() => { void purgeActive() }}
        />

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) void uploadImage(file)
            event.target.value = ''
          }}
        />

        <section className="stage">
          {loading ? (
            <div className="stage-center">
              <Loader2 size={22} className="spin" />
              <p>正在读取笔记…</p>
            </div>
          ) : loadError ? (
            <div className="stage-center error-panel">
              <AlertTriangle size={26} />
              <h2>无法加载笔记</h2>
              <p>{loadError}</p>
              <button className="primary-btn" onClick={() => { void loadAll() }}>
                <RefreshCw size={15} />
                重试
              </button>
            </div>
          ) : !draft ? (
            <div className="stage-center empty-state">
              <div className="empty-mark" aria-hidden="true">
                <svg viewBox="0 0 32 32" width="34" height="34">
                  <path d="M16 6.5c2.9 3.9 5.8 6.9 5.8 10.2a5.8 5.8 0 1 1-11.6 0c0-3.3 2.9-6.3 5.8-10.2z" fill="#E06A4F" />
                </svg>
              </div>
              <h2>落笔即保存</h2>
              <p>新建一条笔记开始书写，内容会自动保存到 EdgeOne 存储。</p>
              <button className="primary-btn" onClick={() => { void createNote() }}>
                <FilePlus2 size={16} />
                新建笔记
              </button>
            </div>
          ) : trashed ? (
            <div className="trashed-view">
              <div className="trash-banner">
                <AlertTriangle size={15} />
                <span>这条笔记在回收站中，恢复后才能继续编辑。</span>
                <button className="ghost-btn accent" onClick={() => { void restoreActive() }}>恢复</button>
              </div>
              <div className="preview-pane solo">
                <Preview content={draft.content} />
              </div>
            </div>
          ) : (
            <div className={`panes mode-${mode}`}>
              {(mode === 'edit' || mode === 'split') && (
                <div className="editor-pane">
                  <EditorToolbar
                    runCommand={(command, focus) => { editorRef.current?.run(command, focus) }}
                    onPickImage={() => fileInputRef.current?.click()}
                  />
                  <Editor
                    ref={editorRef}
                    key={draft.id}
                    value={draft.content}
                    placeholder="开始写点什么… 支持 Markdown，也可以直接粘贴图片"
                    onChange={(content) => updateDraft({ content })}
                    onSave={() => { void saveNow() }}
                    onPasteImage={(file) => { void uploadImage(file) }}
                    onScrollerReady={setEditorScroller}
                  />
                </div>
              )}
              {(mode === 'preview' || mode === 'split') && (
                <div className="preview-pane" ref={mode === 'split' ? previewPaneRef : undefined}>
                  <Preview content={draft.content} />
                </div>
              )}
            </div>
          )}
        </section>

        <StatusBar
          words={stats.words}
          chars={stats.chars}
          saveState={saveState}
          savedAt={savedAt}
          storageLabel={uploading ? '正在上传图片…' : storageLabel}
          trashed={trashed}
        />
      </main>

      {toast && <div className="toast" role="status">{toast}</div>}

      <PasswordDialog
        open={passwordOpen}
        onClose={() => setPasswordOpen(false)}
        onSuccess={() => {
          setPasswordOpen(false)
          showToast('密码已修改，其他设备需重新登录')
        }}
      />
    </div>
  )
}
