import { useState, type FormEvent } from 'react'
import { AlertCircle, Loader2, LockKeyhole, ShieldCheck } from 'lucide-react'
import { api, ApiError } from '../api'
import type { AuthStatus, AuthUser } from '../types'

interface LoginPageProps {
  status: AuthStatus
  onAuthenticated: (user: AuthUser) => void
}

export function LoginPage({ status, onAuthenticated }: LoginPageProps) {
  const setupMode = !status.initialized
  const [username, setUsername] = useState(setupMode ? 'admin' : '')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    const name = username.trim()
    if (!name) {
      setError('请输入用户名')
      return
    }
    if (setupMode) {
      if (!/^[A-Za-z0-9_.-]{2,32}$/.test(name)) {
        setError('用户名需为 2–32 位字母、数字、下划线、点或短横线')
        return
      }
      if (password.length < 8) {
        setError('密码至少需要 8 位')
        return
      }
      if (password !== confirm) {
        setError('两次输入的密码不一致')
        return
      }
    } else if (!password) {
      setError('请输入密码')
      return
    }

    setSubmitting(true)
    try {
      const result = setupMode
        ? await api.setup(name, password)
        : await api.login(name, password)
      onAuthenticated(result.user)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-mark auth-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="24" height="24">
              <path d="M16 6.5c2.9 3.9 5.8 6.9 5.8 10.2a5.8 5.8 0 1 1-11.6 0c0-3.3 2.9-6.3 5.8-10.2z" fill="#E06A4F" />
            </svg>
          </div>
          <div className="brand-text">
            <strong>Inkstone</strong>
            <span>EdgeOne Makers</span>
          </div>
        </div>

        <h1>{setupMode ? '创建管理员账号' : '登录'}</h1>
        <p className="auth-sub">
          {setupMode
            ? '首次使用，请设置用于保护笔记的用户名和密码。账号信息保存在 EdgeOne Blob 存储中。'
            : '纸墨之间，落笔生辉。登录后即可继续书写你的笔记。'}
        </p>

        <form className="auth-form" onSubmit={handleSubmit}>
          <label className="field">
            <span>用户名</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              autoFocus={!setupMode}
              placeholder="请输入用户名"
              maxLength={32}
              spellCheck={false}
            />
          </label>

          <label className="field">
            <span>密码</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={setupMode ? 'new-password' : 'current-password'}
              autoFocus={setupMode}
              placeholder={setupMode ? '至少 8 位' : '请输入密码'}
              maxLength={128}
            />
          </label>

          {setupMode && (
            <label className="field">
              <span>确认密码</span>
              <input
                type="password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                autoComplete="new-password"
                placeholder="再次输入密码"
                maxLength={128}
              />
            </label>
          )}

          {error && (
            <div className="auth-error" role="alert">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}

          <button className="primary-btn auth-submit" type="submit" disabled={submitting}>
            {submitting ? <Loader2 size={16} className="spin" /> : setupMode ? <ShieldCheck size={16} /> : <LockKeyhole size={16} />}
            {submitting ? '请稍候…' : setupMode ? '创建并进入' : '登录'}
          </button>
        </form>

        <p className="auth-foot">
          密码使用 scrypt 加盐哈希保存，登录状态由 HttpOnly Cookie 维持。
        </p>
      </div>
    </div>
  )
}
