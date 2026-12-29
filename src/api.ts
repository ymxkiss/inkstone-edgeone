import type { AuthStatus, AuthUser, Folder, Note, UploadedFile } from './types'

export class ApiError extends Error {
  status: number
  code: string
  note?: Note

  constructor(status: number, code: string, message: string, note?: Note) {
    super(message)
    this.status = status
    this.code = code
    this.note = note
  }
}

let unauthorizedHandler: (() => void) | null = null

/** Registers a callback fired when any authenticated endpoint answers 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, init)
  } catch {
    throw new ApiError(0, 'network_error', '无法连接到服务，请检查网络后重试')
  }
  const contentType = response.headers.get('content-type') || ''
  const payload = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      unauthorizedHandler?.()
    }
    const error = payload?.error
    throw new ApiError(
      response.status,
      error?.code || 'request_failed',
      error?.message || `请求失败（${response.status}）`,
      payload?.note,
    )
  }
  return payload as T
}

const jsonInit = (method: string, body: unknown, keepalive = false): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  keepalive,
})

export const api = {
  health: () => request<{ ok: boolean; storage: string }>('/api/health'),

  authStatus: () => request<AuthStatus>('/api/auth/status'),

  setup: (username: string, password: string) =>
    request<{ user: AuthUser }>('/api/auth/setup', jsonInit('POST', { username, password })),

  login: (username: string, password: string) =>
    request<{ user: AuthUser }>('/api/auth/login', jsonInit('POST', { username, password })),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', jsonInit('POST', {})),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean }>('/api/auth/password', jsonInit('POST', { currentPassword, newPassword })),

  listNotes: () => request<{ notes: Note[] }>('/api/notes').then((data) => data.notes),

  createNote: (input: { title?: string; content?: string; folderId?: string | null }) =>
    request<Note>('/api/notes', jsonInit('POST', input)),

  updateNote: (
    id: string,
    patch: Partial<Pick<Note, 'title' | 'content' | 'folderId' | 'isPinned' | 'isStarred'>> & { expectedRev?: number },
    keepalive = false,
  ) => request<Note>(`/api/notes/${id}`, jsonInit('PUT', patch, keepalive)),

  trashNote: (id: string) => request<Note>(`/api/notes/${id}`, { method: 'DELETE' }),

  purgeNote: (id: string) => request<{ ok: boolean }>(`/api/notes/${id}?permanent=1`, { method: 'DELETE' }),

  restoreNote: (id: string) => request<Note>(`/api/notes/${id}/restore`, { method: 'POST' }),

  listFolders: () => request<{ folders: Folder[] }>('/api/folders').then((data) => data.folders),

  createFolder: (name: string) => request<Folder>('/api/folders', jsonInit('POST', { name })),

  deleteFolder: (id: string) => request<{ ok: boolean }>(`/api/folders/${id}`, { method: 'DELETE' }),

  uploadFile: (file: File) => {
    const form = new FormData()
    form.append('file', file, file.name || 'image')
    return request<UploadedFile>('/api/files', { method: 'POST', body: form })
  },

  deleteFile: (id: string) => request<{ ok: boolean }>(`/api/files/${id}`, { method: 'DELETE' }),

  /** Removes Blob objects for attachments no note references anymore. */
  gcFiles: () => request<{ ok: boolean; removed: number }>('/api/files/gc', jsonInit('POST', {})),
}
