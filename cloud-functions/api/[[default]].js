// EdgeOne Makers Cloud Function (Node.js runtime) — catch-all API for /api/*.
// Notes, folders and attachments are stored in EdgeOne Blob storage with strong
// consistency. When INKSTONE_LOCAL_DATA_DIR is provided in context.env (used by
// scripts/dev-api.mjs for offline development) the same API runs against a local
// directory instead, so `npm run dev` works without an EdgeOne account.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)

const STORE_NAME = 'inkstone-notebook'
const LIMITS = {
  title: 200,
  contentBytes: 1024 * 1024,
  fileBytes: 5 * 1024 * 1024,
  folderName: 40,
}

const AUTH = {
  cookieName: 'inkstone_session',
  accountKey: 'auth/account.json',
  throttleKey: 'auth/throttle.json',
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
  usernamePattern: /^[A-Za-z0-9_.-]{2,32}$/,
  passwordMin: 8,
  passwordMax: 128,
  scrypt: { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 },
  maxFailedLogins: 10,
  failureWindowMs: 15 * 60 * 1000,
}

const encoder = new TextEncoder()

// ---------------------------------------------------------------------------
// Storage adapters
// ---------------------------------------------------------------------------

function createBlobKv(getStore) {
  const store = getStore({ name: STORE_NAME, consistency: 'strong' })
  return {
    async getJSON(key) {
      const value = await store.get(key, { type: 'json' })
      return value === null || value === undefined ? null : value
    },
    async putJSON(key, value) {
      await store.setJSON(key, value)
    },
    async getBytes(key) {
      const value = await store.get(key, { type: 'arrayBuffer' })
      return value ? new Uint8Array(value) : null
    },
    async putBytes(key, bytes) {
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      await store.set(key, buffer)
    },
    async remove(key) {
      await store.delete(key)
    },
    async list(prefix) {
      const { blobs } = await store.list({ prefix })
      return blobs.map((blob) => blob.key)
    },
  }
}

function createLocalKv(rootDir) {
  const resolve = (key) => path.join(rootDir, ...key.split('/').filter(Boolean))

  async function walk(dir, base) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
    const keys = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const key = base ? `${base}/${entry.name}` : entry.name
      if (entry.isDirectory()) keys.push(...(await walk(full, key)))
      else keys.push(key)
    }
    return keys
  }

  return {
    async getJSON(key) {
      try {
        return JSON.parse(await fs.readFile(resolve(key), 'utf8'))
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },
    async putJSON(key, value) {
      const file = resolve(key)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, JSON.stringify(value))
    },
    async getBytes(key) {
      try {
        return new Uint8Array(await fs.readFile(resolve(key)))
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },
    async putBytes(key, bytes) {
      const file = resolve(key)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, bytes)
    },
    async remove(key) {
      await fs.rm(resolve(key), { force: true })
    },
    async list(prefix) {
      const normalized = prefix.replace(/\/+$/, '')
      const keys = await walk(path.join(rootDir, ...normalized.split('/').filter(Boolean)), normalized)
      return keys.filter((key) => key.startsWith(prefix))
    },
  }
}

let blobKvPromise = null

async function getKv(env) {
  const localDir = env && env.INKSTONE_LOCAL_DATA_DIR
  if (localDir) return createLocalKv(localDir)
  if (!blobKvPromise) {
    blobKvPromise = import('@edgeone/pages-blob').then(({ getStore }) => createBlobKv(getStore))
  }
  return blobKvPromise
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })

const fail = (status, code, message) => json({ error: { code, message } }, status)

// ---------------------------------------------------------------------------
// Authentication helpers (single admin account stored in EdgeOne Blob)
// ---------------------------------------------------------------------------

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')

async function hashPassword(password, saltHex, params) {
  const salt = Buffer.from(saltHex, 'hex')
  const derived = await scrypt(password, salt, params.keylen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: AUTH.scrypt.maxmem,
  })
  return derived.toString('hex')
}

function safeEqualHex(leftHex, rightHex) {
  const left = Buffer.from(leftHex, 'hex')
  const right = Buffer.from(rightHex, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function publicUser(account) {
  return { username: account.username, createdAt: account.createdAt }
}

function parseCookies(header) {
  const cookies = {}
  if (!header) return cookies
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name) cookies[name] = decodeURIComponent(value)
  }
  return cookies
}

function isSecureRequest(request) {
  return request.headers.get('x-forwarded-proto') === 'https' || new URL(request.url).protocol === 'https:'
}

function sessionCookie(request, token, maxAgeSeconds) {
  const secure = isSecureRequest(request) ? '; Secure' : ''
  return `${AUTH.cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
}

function clearSessionCookie(request) {
  const secure = isSecureRequest(request) ? '; Secure' : ''
  return `${AUTH.cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
}

async function createSession(kv, username) {
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  const id = sha256Hex(token)
  await kv.putJSON(`sessions/${id}.json`, {
    id,
    username,
    createdAt: now,
    expiresAt: now + AUTH.sessionTtlMs,
  })
  return token
}

async function authenticate(kv, request) {
  const token = parseCookies(request.headers.get('cookie'))[AUTH.cookieName]
  if (!token) return null
  const id = sha256Hex(token)
  const session = await kv.getJSON(`sessions/${id}.json`)
  if (!session) return null
  if (typeof session.expiresAt !== 'number' || session.expiresAt <= Date.now()) {
    await kv.remove(`sessions/${id}.json`)
    return null
  }
  return { id, ...session }
}

async function purgeExpiredSessions(kv) {
  const keys = await kv.list('sessions/')
  const now = Date.now()
  await Promise.all(keys.map(async (key) => {
    const session = await kv.getJSON(key)
    if (!session || typeof session.expiresAt !== 'number' || session.expiresAt <= now) {
      await kv.remove(key)
    }
  }))
}

function clientKey(context) {
  const request = context.request
  const ip = context.clientIp
    || request.headers.get('eo-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown'
  return sha256Hex(ip).slice(0, 24)
}

async function isThrottled(kv, key) {
  const throttle = await kv.getJSON(AUTH.throttleKey)
  const entry = throttle && throttle[key]
  if (!entry) return false
  if (entry.resetAt <= Date.now()) return false
  return entry.count >= AUTH.maxFailedLogins
}

async function recordFailure(kv, key) {
  const throttle = (await kv.getJSON(AUTH.throttleKey)) || {}
  const now = Date.now()
  const current = throttle[key]
  const entry = current && current.resetAt > now
    ? { count: current.count + 1, resetAt: current.resetAt }
    : { count: 1, resetAt: now + AUTH.failureWindowMs }
  throttle[key] = entry
  // Drop stale entries so the document stays small.
  for (const [entryKey, value] of Object.entries(throttle)) {
    if (!value || value.resetAt <= now) delete throttle[entryKey]
  }
  await kv.putJSON(AUTH.throttleKey, throttle)
}

async function clearFailures(kv, key) {
  const throttle = await kv.getJSON(AUTH.throttleKey)
  if (!throttle || !(key in throttle)) return
  delete throttle[key]
  await kv.putJSON(AUTH.throttleKey, throttle)
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < AUTH.passwordMin) {
    return `密码至少需要 ${AUTH.passwordMin} 位`
  }
  if (password.length > AUTH.passwordMax) return `密码不能超过 ${AUTH.passwordMax} 位`
  return null
}

async function readJson(request) {
  const text = await request.text()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

const newId = () => globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20)

const byteLength = (text) => encoder.encode(text).byteLength

function cleanTitle(value) {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').slice(0, LIMITS.title) : ''
}

function noteKey(id) {
  return `notes/${id}.json`
}

function folderKey(id) {
  return `folders/${id}.json`
}

// Attachment ids referenced from note markdown: ![alt](/api/files/<id>)
function collectFileIds(content) {
  const ids = new Set()
  if (typeof content !== 'string' || !content) return ids
  for (const match of content.matchAll(/\/api\/files\/([A-Za-z0-9_-]+)/g)) {
    ids.add(match[1])
  }
  return ids
}

// Deletes the given attachments unless some other note still references them.
// Notes in the trash still count as references so they can be restored intact.
async function removeUnreferencedFiles(kv, candidateIds) {
  const candidates = [...new Set(candidateIds)].filter(Boolean)
  if (!candidates.length) return 0
  const notes = await listNotes(kv)
  const referenced = new Set()
  for (const note of notes) {
    for (const id of collectFileIds(note.content)) referenced.add(id)
  }
  let removed = 0
  for (const id of candidates) {
    if (referenced.has(id)) continue
    await kv.remove(`files/${id}`)
    await kv.remove(`file-meta/${id}.json`)
    removed += 1
  }
  return removed
}

// Sweeps attachments that no note references. Recently uploaded files get a
// grace period so an image pasted right before a page reload is not lost
// while its note autosave is still in flight.
async function collectGarbageFiles(kv, graceMs = 60 * 60 * 1000) {
  const notes = await listNotes(kv)
  const referenced = new Set()
  for (const note of notes) {
    for (const id of collectFileIds(note.content)) referenced.add(id)
  }
  const now = Date.now()
  const metaKeys = await kv.list('file-meta/')
  const metaIds = new Set()
  let removed = 0
  for (const key of metaKeys) {
    const id = key.slice('file-meta/'.length).replace(/\.json$/, '')
    metaIds.add(id)
    if (referenced.has(id)) continue
    const meta = await kv.getJSON(key)
    if (meta && typeof meta.createdAt === 'number' && now - meta.createdAt < graceMs) continue
    await kv.remove(`files/${id}`)
    await kv.remove(key)
    removed += 1
  }
  const fileKeys = await kv.list('files/')
  for (const key of fileKeys) {
    const id = key.slice('files/'.length)
    if (referenced.has(id) || metaIds.has(id)) continue
    await kv.remove(key)
    removed += 1
  }
  return removed
}

const WELCOME_CONTENT = `# 欢迎使用 Inkstone

这是一个运行在 **EdgeOne Makers** 上的 Markdown 笔记本。所有内容都存放在 EdgeOne Blob 存储里，输入时自动保存，不需要手动点「保存」。

> 写下来的东西，才算真正想过。

## 可以试试这些

- 在左侧新建笔记、收藏或置顶
- 顶部切换 **编辑 / 分栏 / 预览** 三种视图
- 直接粘贴图片，会自动上传到 Blob 存储并插入正文
- 把笔记拖进回收站，之后还能恢复
- 右上角切换浅色 / 深色主题

## Markdown 速览

| 写法 | 效果 |
| --- | --- |
| \`**加粗**\` | **加粗** |
| \`*斜体*\` | *斜体* |
| \`~~删除线~~\` | ~~删除线~~ |
| \`==高亮==\` | ==高亮== |
| \`$E = mc^2$\` | $E = mc^2$ |
| \`\`\`代码\`\`\` | \`代码\` |

> [!TIP] 提示块
> 支持提示块、脚注[^1]、数学公式与代码高亮。

[^1]: 脚注会自动收在笔记末尾。

\`\`\`ts
// 自动保存：停止输入约 0.8 秒后写入存储
const save = debounce(() => api.updateNote(note), 800)
\`\`\`

- [x] 创建第一条笔记
- [ ] 写下一段此刻的想法
- [ ] 按 Ctrl / Cmd + S 立即保存

---

内容始终是纯文本 Markdown，导出后可以用任何编辑器打开。`

// ---------------------------------------------------------------------------
// Domain operations
// ---------------------------------------------------------------------------

async function seedIfNeeded(kv) {
  const seeded = await kv.getJSON('meta/seed.json')
  if (seeded) return
  const now = Date.now()
  const note = {
    id: newId(),
    title: '欢迎使用 Inkstone',
    content: WELCOME_CONTENT,
    folderId: null,
    isPinned: true,
    isStarred: true,
    deletedAt: null,
    rev: 1,
    createdAt: now,
    updatedAt: now,
  }
  await kv.putJSON(noteKey(note.id), note)
  await kv.putJSON('meta/seed.json', { seededAt: now })
}

async function listNotes(kv) {
  const keys = await kv.list('notes/')
  const items = await Promise.all(keys.map((key) => kv.getJSON(key)))
  return items.filter(Boolean)
}

async function listFolders(kv) {
  const keys = await kv.list('folders/')
  const items = await Promise.all(keys.map((key) => kv.getJSON(key)))
  return items.filter(Boolean).sort((a, b) => a.createdAt - b.createdAt)
}

async function createNote(kv, body) {
  const content = typeof body.content === 'string' ? body.content : ''
  if (byteLength(content) > LIMITS.contentBytes) return { error: [413, 'payload_too_large', '笔记内容超过 1 MB 限制'] }
  const now = Date.now()
  const note = {
    id: newId(),
    title: cleanTitle(body.title),
    content,
    folderId: typeof body.folderId === 'string' ? body.folderId : null,
    isPinned: body.isPinned === true,
    isStarred: body.isStarred === true,
    deletedAt: null,
    rev: 1,
    createdAt: now,
    updatedAt: now,
  }
  await kv.putJSON(noteKey(note.id), note)
  return { note }
}

async function updateNote(kv, id, body) {
  const existing = await kv.getJSON(noteKey(id))
  if (!existing) return { error: [404, 'not_found', '笔记不存在'] }
  if (body.expectedRev !== undefined && body.expectedRev !== existing.rev) {
    return { conflict: existing }
  }
  const nextContent = typeof body.content === 'string' ? body.content : existing.content
  if (byteLength(nextContent) > LIMITS.contentBytes) {
    return { error: [413, 'payload_too_large', '笔记内容超过 1 MB 限制'] }
  }
  const next = {
    ...existing,
    title: body.title === undefined ? existing.title : cleanTitle(body.title),
    content: nextContent,
    folderId: body.folderId === null
      ? null
      : typeof body.folderId === 'string'
        ? body.folderId
        : existing.folderId,
    isPinned: typeof body.isPinned === 'boolean' ? body.isPinned : existing.isPinned,
    isStarred: typeof body.isStarred === 'boolean' ? body.isStarred : existing.isStarred,
    rev: existing.rev + 1,
    updatedAt: Date.now(),
  }
  await kv.putJSON(noteKey(id), next)
  // Removing an image from the markdown releases its Blob objects right away.
  const previousIds = collectFileIds(existing.content)
  const nextIds = collectFileIds(nextContent)
  const detached = [...previousIds].filter((fileId) => !nextIds.has(fileId))
  let removedFiles = 0
  if (detached.length) {
    try {
      removedFiles = await removeUnreferencedFiles(kv, detached)
    } catch (error) {
      // The note itself is saved; orphaned blobs are swept by the next GC run.
      console.warn('[inkstone] attachment cleanup failed:', error)
    }
  }
  return { note: next, removedFiles }
}

// ---------------------------------------------------------------------------
// Request handler
// ---------------------------------------------------------------------------

export async function onRequest(context) {
  const { request, env } = context

  try {
    const url = new URL(request.url)
    let pathname = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/'
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1)
    const method = request.method.toUpperCase()

    const kv = await getKv(env)

    if (method === 'GET' && pathname === '/health') {
      return json({
        ok: true,
        storage: env && env.INKSTONE_LOCAL_DATA_DIR ? 'local-fs' : 'edgeone-blob',
        time: Date.now(),
      })
    }

    // ---------------------------------------------------------- public auth

    if (method === 'GET' && pathname === '/auth/status') {
      const account = await kv.getJSON(AUTH.accountKey)
      const session = await authenticate(kv, request)
      const authenticated = Boolean(account && session && session.username === account.username)
      return json({
        initialized: Boolean(account),
        authenticated,
        user: authenticated ? publicUser(account) : null,
      })
    }

    if (method === 'POST' && pathname === '/auth/setup') {
      const existing = await kv.getJSON(AUTH.accountKey)
      if (existing) return fail(409, 'already_initialized', '管理员账号已存在，请直接登录')
      const body = await readJson(request)
      const username = normalizeUsername(body.username)
      const password = typeof body.password === 'string' ? body.password : ''
      if (!AUTH.usernamePattern.test(username)) {
        return fail(400, 'invalid_username', '用户名需为 2–32 位字母、数字、下划线、点或短横线')
      }
      const passwordError = validatePassword(password)
      if (passwordError) return fail(400, 'weak_password', passwordError)
      const salt = randomBytes(16).toString('hex')
      const hash = await hashPassword(password, salt, AUTH.scrypt)
      const now = Date.now()
      const account = {
        username,
        salt,
        hash,
        params: { N: AUTH.scrypt.N, r: AUTH.scrypt.r, p: AUTH.scrypt.p, keylen: AUTH.scrypt.keylen },
        createdAt: now,
        updatedAt: now,
      }
      await kv.putJSON(AUTH.accountKey, account)
      const token = await createSession(kv, username)
      return json({ user: publicUser(account) }, 201, {
        'Set-Cookie': sessionCookie(request, token, AUTH.sessionTtlMs / 1000),
      })
    }

    if (method === 'POST' && pathname === '/auth/login') {
      const account = await kv.getJSON(AUTH.accountKey)
      if (!account) return fail(409, 'not_initialized', '尚未创建管理员账号')
      const key = clientKey(context)
      if (await isThrottled(kv, key)) {
        return fail(429, 'too_many_attempts', '登录失败次数过多，请 15 分钟后再试')
      }
      const body = await readJson(request)
      const username = normalizeUsername(body.username)
      const password = typeof body.password === 'string' ? body.password : ''
      const candidate = await hashPassword(password, account.salt, account.params)
      const passwordOk = safeEqualHex(candidate, account.hash)
      const usernameOk = username === account.username
      if (!usernameOk || !passwordOk) {
        await recordFailure(kv, key)
        return fail(401, 'invalid_credentials', '用户名或密码不正确')
      }
      await clearFailures(kv, key)
      await purgeExpiredSessions(kv)
      const token = await createSession(kv, account.username)
      return json({ user: publicUser(account) }, 200, {
        'Set-Cookie': sessionCookie(request, token, AUTH.sessionTtlMs / 1000),
      })
    }

    if (method === 'POST' && pathname === '/auth/logout') {
      const token = parseCookies(request.headers.get('cookie'))[AUTH.cookieName]
      if (token) await kv.remove(`sessions/${sha256Hex(token)}.json`)
      return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(request) })
    }

    // ------------------------------------------- everything below needs login

    const session = await authenticate(kv, request)
    if (!session) return fail(401, 'unauthenticated', '请先登录')

    if (method === 'POST' && pathname === '/auth/password') {
      const account = await kv.getJSON(AUTH.accountKey)
      if (!account || session.username !== account.username) return fail(401, 'unauthenticated', '请先登录')
      const body = await readJson(request)
      const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : ''
      const newPassword = typeof body.newPassword === 'string' ? body.newPassword : ''
      const candidate = await hashPassword(currentPassword, account.salt, account.params)
      if (!safeEqualHex(candidate, account.hash)) return fail(400, 'wrong_password', '当前密码不正确')
      const passwordError = validatePassword(newPassword)
      if (passwordError) return fail(400, 'weak_password', passwordError)
      const salt = randomBytes(16).toString('hex')
      const hash = await hashPassword(newPassword, salt, account.params)
      await kv.putJSON(AUTH.accountKey, { ...account, salt, hash, updatedAt: Date.now() })
      // Sign out every other session but keep the current one.
      const keys = await kv.list('sessions/')
      await Promise.all(keys.map(async (key) => {
        if (key === `sessions/${session.id}.json`) return
        const item = await kv.getJSON(key)
        if (item && item.username === account.username) await kv.remove(key)
      }))
      return json({ ok: true })
    }

    if (method === 'GET' && pathname === '/notes') {
      await seedIfNeeded(kv)
      return json({ notes: await listNotes(kv) })
    }

    if (method === 'POST' && pathname === '/notes') {
      const result = await createNote(kv, await readJson(request))
      if (result.error) return fail(...result.error)
      return json(result.note, 201)
    }

    let match = /^\/notes\/([A-Za-z0-9_-]+)$/.exec(pathname)
    if (match) {
      const id = match[1]
      if (method === 'GET') {
        const note = await kv.getJSON(noteKey(id))
        return note ? json(note) : fail(404, 'not_found', '笔记不存在')
      }
      if (method === 'PUT') {
        const result = await updateNote(kv, id, await readJson(request))
        if (result.error) return fail(...result.error)
        if (result.conflict) return json({ error: { code: 'conflict', message: '笔记已在别处更新' }, note: result.conflict }, 409)
        return json(result.note)
      }
      if (method === 'DELETE') {
        const existing = await kv.getJSON(noteKey(id))
        if (!existing) return fail(404, 'not_found', '笔记不存在')
        if (url.searchParams.get('permanent') === '1') {
          await kv.remove(noteKey(id))
          // The note is gone for good, so release every image it still owned.
          let removedFiles = 0
          try {
            removedFiles = await removeUnreferencedFiles(kv, collectFileIds(existing.content))
          } catch (error) {
            console.warn('[inkstone] attachment cleanup failed:', error)
          }
          return json({ ok: true, purged: true, removedFiles })
        }
        const trashed = {
          ...existing,
          deletedAt: Date.now(),
          rev: existing.rev + 1,
          updatedAt: Date.now(),
        }
        await kv.putJSON(noteKey(id), trashed)
        return json(trashed)
      }
    }

    match = /^\/notes\/([A-Za-z0-9_-]+)\/restore$/.exec(pathname)
    if (match && method === 'POST') {
      const existing = await kv.getJSON(noteKey(match[1]))
      if (!existing) return fail(404, 'not_found', '笔记不存在')
      const restored = {
        ...existing,
        deletedAt: null,
        rev: existing.rev + 1,
        updatedAt: Date.now(),
      }
      await kv.putJSON(noteKey(match[1]), restored)
      return json(restored)
    }

    if (method === 'GET' && pathname === '/folders') {
      return json({ folders: await listFolders(kv) })
    }

    if (method === 'POST' && pathname === '/folders') {
      const body = await readJson(request)
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, LIMITS.folderName) : ''
      if (!name) return fail(400, 'bad_request', '请输入文件夹名称')
      const folders = await listFolders(kv)
      if (folders.some((folder) => folder.name.toLowerCase() === name.toLowerCase())) {
        return fail(409, 'duplicate', '已存在同名文件夹')
      }
      const folder = { id: newId(), name, createdAt: Date.now() }
      await kv.putJSON(folderKey(folder.id), folder)
      return json(folder, 201)
    }

    match = /^\/folders\/([A-Za-z0-9_-]+)$/.exec(pathname)
    if (match && method === 'DELETE') {
      const id = match[1]
      const folder = await kv.getJSON(folderKey(id))
      if (!folder) return fail(404, 'not_found', '文件夹不存在')
      const notes = await listNotes(kv)
      const affected = notes.filter((note) => note.folderId === id)
      await Promise.all(affected.map((note) => kv.putJSON(noteKey(note.id), {
        ...note,
        folderId: null,
        rev: note.rev + 1,
        updatedAt: Date.now(),
      })))
      await kv.remove(folderKey(id))
      return json({ ok: true })
    }

    if (method === 'POST' && pathname === '/files/gc') {
      const removed = await collectGarbageFiles(kv)
      return json({ ok: true, removed })
    }

    if (method === 'POST' && pathname === '/files') {
      let form
      try {
        form = await request.formData()
      } catch {
        return fail(400, 'bad_request', '请使用 multipart/form-data 上传文件')
      }
      const file = form.get('file')
      if (!(file instanceof File)) return fail(400, 'bad_request', '缺少文件字段 file')
      if (file.size > LIMITS.fileBytes) return fail(413, 'payload_too_large', '附件不能超过 5 MB')
      const id = newId()
      const bytes = new Uint8Array(await file.arrayBuffer())
      const meta = {
        id,
        filename: String(file.name || 'image').slice(0, 120),
        mime: file.type || 'application/octet-stream',
        size: file.size,
        createdAt: Date.now(),
      }
      await kv.putBytes(`files/${id}`, bytes)
      await kv.putJSON(`file-meta/${id}.json`, meta)
      return json({ ...meta, url: `/api/files/${id}` }, 201)
    }

    match = /^\/files\/([A-Za-z0-9_-]+)$/.exec(pathname)
    if (match && method === 'DELETE') {
      const id = match[1]
      await kv.remove(`files/${id}`)
      await kv.remove(`file-meta/${id}.json`)
      return json({ ok: true })
    }
    if (match && method === 'GET') {
      const id = match[1]
      const meta = await kv.getJSON(`file-meta/${id}.json`)
      const bytes = await kv.getBytes(`files/${id}`)
      if (!meta || !bytes) return fail(404, 'not_found', '附件不存在')
      return new Response(bytes, {
        headers: {
          'Content-Type': meta.mime,
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    return fail(404, 'not_found', '接口不存在')
  } catch (error) {
    console.error('[inkstone] API error:', error)
    return fail(500, 'internal_error', error instanceof Error ? error.message : '服务器内部错误')
  }
}
