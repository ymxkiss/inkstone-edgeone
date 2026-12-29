export interface Note {
  id: string
  title: string
  content: string
  folderId: string | null
  isPinned: boolean
  isStarred: boolean
  deletedAt: number | null
  rev: number
  createdAt: number
  updatedAt: number
}

export interface Folder {
  id: string
  name: string
  createdAt: number
}

export interface UploadedFile {
  id: string
  filename: string
  mime: string
  size: number
  url: string
  createdAt: number
}

export type ViewMode = 'edit' | 'split' | 'preview'

export type Filter =
  | { kind: 'all' }
  | { kind: 'starred' }
  | { kind: 'trash' }
  | { kind: 'folder'; folderId: string }

export interface Draft {
  id: string
  title: string
  content: string
  folderId: string | null
  isPinned: boolean
  isStarred: boolean
  rev: number
}

export type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

export interface AuthUser {
  username: string
  createdAt: number
}

export interface AuthStatus {
  initialized: boolean
  authenticated: boolean
  user: AuthUser | null
}
