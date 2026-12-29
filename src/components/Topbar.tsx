import { useEffect, useRef } from 'react'
import {
  Columns2,
  Download,
  Eye,
  ImagePlus,
  Menu,
  PenLine,
  Pin,
  RotateCcw,
  Star,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { Draft, Folder, SaveState, ViewMode } from '../types'
import { formatRelativeTime } from '../lib/format'

interface TopbarProps {
  draft: Draft | null
  trashed: boolean
  folders: Folder[]
  mode: ViewMode
  saveState: SaveState
  savedAt: number | null
  onOpenSidebar: () => void
  onTitleChange: (title: string) => void
  onFolderChange: (folderId: string | null) => void
  onModeChange: (mode: ViewMode) => void
  onTogglePin: () => void
  onToggleStar: () => void
  onPickImage: () => void
  onExport: () => void
  onTrash: () => void
  onRestore: () => void
  onPurge: () => void
}

export function Topbar({
  draft,
  trashed,
  folders,
  mode,
  saveState,
  savedAt,
  onOpenSidebar,
  onTitleChange,
  onFolderChange,
  onModeChange,
  onTogglePin,
  onToggleStar,
  onPickImage,
  onExport,
  onTrash,
  onRestore,
  onPurge,
}: TopbarProps) {
  const titleRef = useRef<HTMLInputElement>(null)
  const draftId = draft?.id

  // Focus the title when a brand-new empty note is opened.
  useEffect(() => {
    if (draft && !trashed && draft.title === '' && draft.content === '') {
      titleRef.current?.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId])

  return (
    <header className="topbar">
      <button className="icon-btn menu-btn" onClick={onOpenSidebar} aria-label="打开侧栏">
        <Menu size={19} />
      </button>

      {draft ? (
        <>
          <div className="title-block">
            <input
              ref={titleRef}
              className="title-input"
              value={draft.title}
              onChange={(event) => onTitleChange(event.target.value)}
              placeholder="无标题"
              maxLength={200}
              aria-label="笔记标题"
              disabled={trashed}
            />
            <div className="title-meta">
              {trashed ? (
                <span>位于回收站</span>
              ) : (
                <span>
                  {saveState === 'saving' ? '正在保存…' : saveState === 'dirty' ? '有未保存更改' : saveState === 'error' ? '保存失败' : savedAt ? `已保存 · ${formatRelativeTime(savedAt)}` : '自动保存已开启'}
                </span>
              )}
            </div>
          </div>

          <div className="topbar-actions">
            {trashed ? (
              <>
                <button className="ghost-btn accent" onClick={onRestore}>
                  <RotateCcw size={15} />
                  <span>恢复</span>
                </button>
                <button className="ghost-btn danger" onClick={onPurge}>
                  <XCircle size={15} />
                  <span>彻底删除</span>
                </button>
              </>
            ) : (
              <>
                <select
                  className="folder-select"
                  value={draft.folderId ?? ''}
                  onChange={(event) => onFolderChange(event.target.value || null)}
                  aria-label="移动到文件夹"
                >
                  <option value="">未归档</option>
                  {folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>{folder.name}</option>
                  ))}
                </select>

                <div className="mode-switch" role="group" aria-label="视图模式">
                  <button className={mode === 'edit' ? 'active' : ''} onClick={() => onModeChange('edit')} title="编辑">
                    <PenLine size={15} />
                    <span>编辑</span>
                  </button>
                  <button className={mode === 'split' ? 'active' : ''} onClick={() => onModeChange('split')} title="分栏">
                    <Columns2 size={15} />
                    <span>分栏</span>
                  </button>
                  <button className={mode === 'preview' ? 'active' : ''} onClick={() => onModeChange('preview')} title="预览">
                    <Eye size={15} />
                    <span>预览</span>
                  </button>
                </div>

                <button className="icon-btn" onClick={onPickImage} title="插入图片" aria-label="插入图片">
                  <ImagePlus size={17} />
                </button>
                <button
                  className={`icon-btn${draft.isPinned ? ' is-on' : ''}`}
                  onClick={onTogglePin}
                  title={draft.isPinned ? '取消置顶' : '置顶'}
                  aria-label="置顶"
                >
                  <Pin size={17} />
                </button>
                <button
                  className={`icon-btn${draft.isStarred ? ' is-star' : ''}`}
                  onClick={onToggleStar}
                  title={draft.isStarred ? '取消收藏' : '收藏'}
                  aria-label="收藏"
                >
                  <Star size={17} />
                </button>
                <button className="icon-btn" onClick={onExport} title="导出 Markdown" aria-label="导出 Markdown">
                  <Download size={17} />
                </button>
                <button className="icon-btn danger-hover" onClick={onTrash} title="移到回收站" aria-label="移到回收站">
                  <Trash2 size={17} />
                </button>
              </>
            )}
          </div>
        </>
      ) : (
        <div className="title-block">
          <span className="title-placeholder">Inkstone</span>
        </div>
      )}
    </header>
  )
}
