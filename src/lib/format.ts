export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  const date = new Date(timestamp)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return sameYear
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

export function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function deriveTitle(note: { title: string; content: string }): string {
  const explicit = note.title.trim()
  if (explicit) return explicit
  const firstLine = note.content.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
  if (!firstLine) return '未命名笔记'
  const plain = stripMarkdown(firstLine.replace(/^#{1,6}\s+/, '')).replace(/^#\s*/, '')
  return plain ? plain.slice(0, 48) : '未命名笔记'
}

export function deriveExcerpt(content: string, length = 72): string {
  const plain = stripMarkdown(content.replace(/^#{1,6}\s+.*$/m, ''))
  if (!plain) return '空白笔记'
  return plain.length > length ? `${plain.slice(0, length)}…` : plain
}

export function countText(content: string): { words: number; chars: number } {
  const cjk = content.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0
  const latin = content.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_'-]+/g)?.length ?? 0
  return { words: cjk + latin, chars: [...content.replace(/\s/g, '')].length }
}
