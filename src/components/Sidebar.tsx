import { useState, type FormEvent } from 'react'
import {
  Database,
  Files,
  FilePlus2,
  Folder,
  FolderPlus,
  KeyRound,
  LogOut,
  Moon,
  Pin,
  Search,
  Star,
  Sun,
  Trash2,
  X,
} from 'lucide-react'
import type { Filter, Folder as FolderType, Note } from '../types'
import { deriveExcerpt, deriveTitle, formatRelativeTime } from '../lib/format'

interface SidebarProps {
  notes: Note[]
  folders: FolderType[]
  counts: { all: number; starred: number; trash: number; folders: Record<string, number> }
  filter: Filter
  onFilter: (filter: Filter) => void
  query: string
  onQuery: (query: string) => void
  activeId: string | null
  onSelect: (id: string) => void
  onCreate: () => void
  onCreateFolder: (name: string) => void
  onDeleteFolder: (id: string) => void
  theme: 'light' | 'dark'
  onToggleTheme: () => void
  storageLabel: string
  username: string
  onLogout: () => void
  onChangePassword: () => void
  open: boolean
  onClose: () => void
}

export function Sidebar({
  notes,
  folders,
  counts,
  filter,
  onFilter,
  query,
  onQuery,
  activeId,
  onSelect,
  onCreate,
  onCreateFolder,
  onDeleteFolder,
  theme,
  onToggleTheme,
  storageLabel,
  username,
  onLogout,
  onChangePassword,
  open,
  onClose,
}: SidebarProps) {
  const [addingFolder, setAddingFolder] = useState(false)
  const [folderName, setFolderName] = useState('')

  const submitFolder = (event?: FormEvent) => {
    event?.preventDefault()
    const name = folderName.trim()
    if (name) onCreateFolder(name)
    setFolderName('')
    setAddingFolder(false)
  }

  const isActive = (target: Filter) => {
    if (target.kind !== filter.kind) return false
    return target.kind !== 'folder' || target.folderId === (filter.kind === 'folder' ? filter.folderId : '')
  }

  return (
    <>
      <div className={`sidebar-scrim${open ? ' show' : ''}`} onClick={onClose} />
      <aside className={`sidebar${open ? ' open' : ''}`}>
        <header className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="20" height="20">
              <path d="M16 6.5c2.9 3.9 5.8 6.9 5.8 10.2a5.8 5.8 0 1 1-11.6 0c0-3.3 2.9-6.3 5.8-10.2z" fill="#E06A4F" />
            </svg>
          </div>
          <div className="brand-text">
            <strong>Inkstone</strong>
            <span>EdgeOne Makers</span>
          </div>
          <button className="icon-btn sidebar-close" onClick={onClose} aria-label="关闭侧栏">
            <X size={18} />
          </button>
        </header>

        <button className="new-note-btn" onClick={onCreate}>
          <FilePlus2 size={16} />
          新建笔记
        </button>

        <label className="search-box">
          <Search size={15} />
          <input
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder="搜索笔记…"
            aria-label="搜索笔记"
          />
          {query && (
            <button className="search-clear" onClick={() => onQuery('')} aria-label="清除搜索">
              <X size={13} />
            </button>
          )}
        </label>

        <nav className="nav-group">
          <button className={`nav-item${isActive({ kind: 'all' }) ? ' active' : ''}`} onClick={() => onFilter({ kind: 'all' })}>
            <Files size={16} />
            <span>全部笔记</span>
            <em>{counts.all}</em>
          </button>
          <button className={`nav-item${isActive({ kind: 'starred' }) ? ' active' : ''}`} onClick={() => onFilter({ kind: 'starred' })}>
            <Star size={16} />
            <span>收藏</span>
            <em>{counts.starred}</em>
          </button>
          <button className={`nav-item${isActive({ kind: 'trash' }) ? ' active' : ''}`} onClick={() => onFilter({ kind: 'trash' })}>
            <Trash2 size={16} />
            <span>回收站</span>
            <em>{counts.trash}</em>
          </button>
        </nav>

        <div className="section-head">
          <span>文件夹</span>
          <button className="mini-btn" onClick={() => setAddingFolder(true)} aria-label="新建文件夹">
            <FolderPlus size={15} />
          </button>
        </div>

        <div className="folder-list">
          {folders.map((folder) => (
            <div
              key={folder.id}
              className={`folder-item${filter.kind === 'folder' && filter.folderId === folder.id ? ' active' : ''}`}
            >
              <button className="folder-main" onClick={() => onFilter({ kind: 'folder', folderId: folder.id })}>
                <Folder size={15} />
                <span>{folder.name}</span>
                <em>{counts.folders[folder.id] ?? 0}</em>
              </button>
              <button
                className="folder-delete"
                aria-label={`删除文件夹 ${folder.name}`}
                title="删除文件夹"
                onClick={() => onDeleteFolder(folder.id)}
              >
                <X size={13} />
              </button>
            </div>
          ))}
          {addingFolder && (
            <form className="folder-form" onSubmit={submitFolder}>
              <Folder size={15} />
              <input
                autoFocus
                value={folderName}
                onChange={(event) => setFolderName(event.target.value)}
                onBlur={() => submitFolder()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setFolderName('')
                    setAddingFolder(false)
                  }
                }}
                placeholder="文件夹名称"
                maxLength={40}
              />
            </form>
          )}
          {!folders.length && !addingFolder && <p className="folder-empty">还没有文件夹</p>}
        </div>

        <div className="section-head notes-head">
          <span>{filter.kind === 'trash' ? '回收站' : filter.kind === 'starred' ? '收藏' : '笔记'}</span>
          <em>{notes.length}</em>
        </div>

        <div className="note-list">
          {notes.map((note) => (
            <button
              key={note.id}
              className={`note-item${note.id === activeId ? ' active' : ''}`}
              onClick={() => onSelect(note.id)}
            >
              <div className="note-item-top">
                <strong>{deriveTitle(note)}</strong>
                {note.isPinned && !note.deletedAt && <Pin size={12} className="note-pin" />}
                {note.isStarred && !note.deletedAt && <Star size={12} className="note-star" />}
              </div>
              <p>{deriveExcerpt(note.content)}</p>
              <span className="note-time">
                {note.deletedAt ? `删除于 ${formatRelativeTime(note.deletedAt)}` : formatRelativeTime(note.updatedAt)}
              </span>
            </button>
          ))}
          {!notes.length && (
            <p className="note-empty">
              {query.trim() ? '没有匹配的笔记' : filter.kind === 'trash' ? '回收站是空的' : '还没有笔记'}
            </p>
          )}
        </div>

        <footer className="sidebar-foot">
          <div className="storage-badge" title={`已登录：${username} · 数据实时保存到 EdgeOne 提供的存储服务`}>
            <Database size={14} />
            <span>{storageLabel}</span>
          </div>
          <div className="foot-actions">
            <button className="icon-btn" onClick={onChangePassword} aria-label="修改密码" title="修改密码">
              <KeyRound size={16} />
            </button>
            <button className="icon-btn" onClick={onToggleTheme} aria-label="切换主题" title="切换浅色 / 深色主题">
              {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button className="icon-btn danger-hover" onClick={onLogout} aria-label="退出登录" title={`退出登录（${username}）`}>
              <LogOut size={16} />
            </button>
          </div>
        </footer>
      </aside>
    </>
  )
}
