import { AlertCircle, Check, CloudUpload, Loader2, PencilLine } from 'lucide-react'
import type { SaveState } from '../types'
import { formatClock } from '../lib/format'

interface StatusBarProps {
  words: number
  chars: number
  saveState: SaveState
  savedAt: number | null
  storageLabel: string
  trashed: boolean
}

export function StatusBar({ words, chars, saveState, savedAt, storageLabel, trashed }: StatusBarProps) {
  return (
    <footer className="statusbar">
      <div className="status-left">
        <span>{words} 字</span>
        <i />
        <span>{chars} 字符</span>
        {trashed && (
          <>
            <i />
            <span>只读</span>
          </>
        )}
      </div>
      <div className="status-right">
        {trashed ? null : saveState === 'saving' ? (
          <span className="save-pill saving"><Loader2 size={13} className="spin" />保存中…</span>
        ) : saveState === 'dirty' ? (
          <span className="save-pill dirty"><PencilLine size={13} />等待自动保存</span>
        ) : saveState === 'error' ? (
          <span className="save-pill error"><AlertCircle size={13} />保存失败，将在下次输入时重试</span>
        ) : (
          <span className="save-pill saved"><Check size={13} />已保存{savedAt ? ` ${formatClock(savedAt)}` : ''}</span>
        )}
        <i />
        <span className="status-storage"><CloudUpload size={13} />{storageLabel}</span>
      </div>
    </footer>
  )
}
