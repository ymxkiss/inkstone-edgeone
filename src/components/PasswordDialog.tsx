import { useEffect, useState, type FormEvent } from 'react'
import { AlertCircle, KeyRound, Loader2, X } from 'lucide-react'
import { api, ApiError } from '../api'

interface PasswordDialogProps {
  open: boolean
  onClose: () => void
  onSuccess: () => void
}

export function PasswordDialog({ open, onClose, onSuccess }: PasswordDialogProps) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    setCurrent('')
    setNext('')
    setConfirm('')
    setError(null)
    setSubmitting(false)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, submitting])

  if (!open) return null

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!current) {
      setError('请输入当前密码')
      return
    }
    if (next.length < 8) {
      setError('新密码至少需要 8 位')
      return
    }
    if (next !== confirm) {
      setError('两次输入的新密码不一致')
      return
    }
    if (next === current) {
      setError('新密码不能与当前密码相同')
      return
    }
    setSubmitting(true)
    try {
      await api.changePassword(current, next)
      onSuccess()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '修改失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="modal-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <div className="modal-card" role="dialog" aria-modal="true" aria-label="修改密码">
        <header className="modal-head">
          <div className="modal-title">
            <KeyRound size={17} />
            <strong>修改密码</strong>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={submitting} aria-label="关闭">
            <X size={17} />
          </button>
        </header>
        <p className="modal-sub">修改后，其他设备上的登录状态会全部失效。</p>
        <form className="auth-form" onSubmit={handleSubmit}>
          <label className="field">
            <span>当前密码</span>
            <input
              type="password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
              autoComplete="current-password"
              autoFocus
              maxLength={128}
            />
          </label>
          <label className="field">
            <span>新密码</span>
            <input
              type="password"
              value={next}
              onChange={(event) => setNext(event.target.value)}
              autoComplete="new-password"
              placeholder="至少 8 位"
              maxLength={128}
            />
          </label>
          <label className="field">
            <span>确认新密码</span>
            <input
              type="password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              autoComplete="new-password"
              maxLength={128}
            />
          </label>
          {error && (
            <div className="auth-error" role="alert">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="ghost-btn" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button type="submit" className="primary-btn modal-submit" disabled={submitting}>
              {submitting && <Loader2 size={15} className="spin" />}
              {submitting ? '保存中…' : '保存新密码'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
