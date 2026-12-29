import MarkdownIt from 'markdown-it'
import type StateBlock from 'markdown-it/lib/rules_block/state_block.mjs'
import type StateCore from 'markdown-it/lib/rules_core/state_core.mjs'
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs'
import taskLists from 'markdown-it-task-lists'
import footnote from 'markdown-it-footnote'
import anchor from 'markdown-it-anchor'
import mark from 'markdown-it-mark'
import sub from 'markdown-it-sub'
import sup from 'markdown-it-sup'
import ins from 'markdown-it-ins'
import { full as emoji } from 'markdown-it-emoji'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import hljs from 'highlight.js/lib/common'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import nginx from 'highlight.js/lib/languages/nginx'
import powershell from 'highlight.js/lib/languages/powershell'
import dart from 'highlight.js/lib/languages/dart'
import scala from 'highlight.js/lib/languages/scala'
import elixir from 'highlight.js/lib/languages/elixir'
import haskell from 'highlight.js/lib/languages/haskell'
import graphql from 'highlight.js/lib/languages/graphql'
import http from 'highlight.js/lib/languages/http'
import protobuf from 'highlight.js/lib/languages/protobuf'
import nix from 'highlight.js/lib/languages/nix'
import julia from 'highlight.js/lib/languages/julia'
import matlab from 'highlight.js/lib/languages/matlab'
import groovy from 'highlight.js/lib/languages/groovy'
import cmake from 'highlight.js/lib/languages/cmake'
import latex from 'highlight.js/lib/languages/latex'
import DOMPurify from 'dompurify'

type RenderRule = NonNullable<MarkdownIt['renderer']['rules']['link_open']>
type RenderEnv = { math: Map<string, string> }

// highlight.js/lib/common already ships ~37 languages; add a few more that are
// common in technical notes without pulling in the full bundle.
hljs.registerLanguage('dockerfile', dockerfile)
hljs.registerLanguage('nginx', nginx)
hljs.registerLanguage('powershell', powershell)
hljs.registerLanguage('dart', dart)
hljs.registerLanguage('scala', scala)
hljs.registerLanguage('elixir', elixir)
hljs.registerLanguage('haskell', haskell)
hljs.registerLanguage('graphql', graphql)
hljs.registerLanguage('http', http)
hljs.registerLanguage('protobuf', protobuf)
hljs.registerLanguage('nix', nix)
hljs.registerLanguage('julia', julia)
hljs.registerLanguage('matlab', matlab)
hljs.registerLanguage('groovy', groovy)
hljs.registerLanguage('cmake', cmake)
hljs.registerLanguage('latex', latex)

const md: MarkdownIt = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
})

// ---------------------------------------------------------------------------
// Math (KaTeX)
// ---------------------------------------------------------------------------

function renderMath(content: string, displayMode: boolean): string {
  try {
    return katex.renderToString(content, {
      displayMode,
      throwOnError: false,
      strict: false,
      output: 'html',
      errorColor: 'var(--danger)',
    })
  } catch {
    return `<code class="math-error">${md.utils.escapeHtml(content)}</code>`
  }
}

// KaTeX emits spans with inline styles; keep its HTML out of DOMPurify by
// swapping it for a text placeholder that is restored after sanitizing.
function stashMath(env: unknown, html: string): string {
  const store = env && typeof env === 'object' ? (env as RenderEnv).math : undefined
  if (!store) return html
  const key = `@@KATEX_${store.size}@@`
  store.set(key, html)
  return key
}

function mathInlineRule(state: StateInline, silent: boolean): boolean {
  const src = state.src
  const start = state.pos
  const max = state.posMax
  if (src.charCodeAt(start) !== 0x24 /* $ */) return false

  // Inline display math: $$...$$
  if (src.charCodeAt(start + 1) === 0x24) {
    let pos = start + 2
    let found = -1
    while (pos < max) {
      const ch = src.charCodeAt(pos)
      if (ch === 0x5c /* \ */) {
        pos += 2
        continue
      }
      if (ch === 0x24 && src.charCodeAt(pos + 1) === 0x24) {
        found = pos
        break
      }
      pos += 1
    }
    if (found < 0) return false
    const content = src.slice(start + 2, found).trim()
    if (!content) return false
    if (!silent) {
      const token = state.push('math_inline_display', 'math', 0)
      token.markup = '$$'
      token.content = content
    }
    state.pos = found + 2
    return true
  }

  // Inline math: $...$ (no space right after the opening $, no space before
  // the closing $ and no digit right after it, so "$5 and $10" stays text).
  if (start + 1 >= max) return false
  const first = src.charCodeAt(start + 1)
  if (first === 0x20 || first === 0x0a || first === 0x09) return false
  let pos = start + 1
  let found = -1
  while (pos < max) {
    const ch = src.charCodeAt(pos)
    if (ch === 0x5c) {
      pos += 2
      continue
    }
    if (ch === 0x24) {
      const prev = src.charCodeAt(pos - 1)
      const next = src.charCodeAt(pos + 1)
      if (prev !== 0x20 && prev !== 0x0a && prev !== 0x09 && !(next >= 0x30 && next <= 0x39)) {
        found = pos
        break
      }
    }
    pos += 1
  }
  if (found < 0) return false
  const content = src.slice(start + 1, found)
  if (!content.trim()) return false
  if (!silent) {
    const token = state.push('math_inline', 'math', 0)
    token.markup = '$'
    token.content = content
  }
  state.pos = found + 1
  return true
}

function mathBlockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false
  const lineStart = state.bMarks[startLine] + state.tShift[startLine]
  const lineEnd = state.eMarks[startLine]
  if (state.src.slice(lineStart, lineStart + 2) !== '$$') return false

  const firstLine = state.src.slice(lineStart + 2, lineEnd)
  const trimmedFirst = firstLine.trim()
  let content = ''
  let lastLine = startLine

  if (trimmedFirst.endsWith('$$') && trimmedFirst.length >= 2) {
    // Single-line block: $$E = mc^2$$
    content = trimmedFirst.slice(0, -2)
  } else {
    const lines = [firstLine]
    let closed = false
    for (let line = startLine + 1; line < endLine; line += 1) {
      const from = state.bMarks[line] + state.tShift[line]
      const to = state.eMarks[line]
      const text = state.src.slice(from, to)
      const trimmed = text.trim()
      if (trimmed.endsWith('$$')) {
        lines.push(trimmed.slice(0, -2))
        lastLine = line
        closed = true
        break
      }
      lines.push(text)
    }
    if (!closed) return false
    content = lines.join('\n')
  }

  content = content.trim()
  if (!content) return false
  if (silent) return true
  state.line = lastLine + 1
  const token = state.push('math_block', 'math', 0)
  token.block = true
  token.content = content
  token.markup = '$$'
  token.map = [startLine, state.line]
  return true
}

md.inline.ruler.before('escape', 'math_inline', mathInlineRule)
md.block.ruler.before('fence', 'math_block', mathBlockRule, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })

md.renderer.rules.math_inline = (tokens, idx, _options, env) =>
  `<span class="math-inline">${stashMath(env, renderMath(tokens[idx].content, false))}</span>`

md.renderer.rules.math_inline_display = (tokens, idx, _options, env) =>
  `<span class="math-display">${stashMath(env, renderMath(tokens[idx].content, true))}</span>`

md.renderer.rules.math_block = (tokens, idx, _options, env) =>
  `<div class="math-block">${stashMath(env, renderMath(tokens[idx].content, true))}</div>\n`

// ---------------------------------------------------------------------------
// GFM / extended syntax plugins
// ---------------------------------------------------------------------------

md.use(taskLists, { enabled: true, label: true })
md.use(footnote)
md.use(mark)
md.use(sub)
md.use(sup)
md.use(ins)
md.use(emoji)

function slugifyHeading(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return slug || 'section'
}

md.use(anchor, { level: [1, 2, 3, 4, 5, 6], slugify: slugifyHeading })

// ---------------------------------------------------------------------------
// GitHub / Obsidian style callouts: > [!NOTE] 标题
// ---------------------------------------------------------------------------

const CALLOUT_TITLES: Record<string, string> = {
  note: '提示',
  tip: '技巧',
  important: '重要',
  warning: '警告',
  caution: '危险',
}

function normalizeCalloutType(raw: string): string {
  const type = raw.toLowerCase()
  if (type === 'info' || type === 'question' || type === 'example' || type === 'quote') return 'note'
  if (type === 'hint' || type === 'success') return 'tip'
  if (type === 'danger' || type === 'error') return 'caution'
  if (type === 'warn') return 'warning'
  return /^[a-z][a-z0-9-]{0,23}$/.test(type) ? type : 'note'
}

function calloutsRule(state: StateCore): boolean {
  const tokens = state.tokens
  for (let index = 0; index < tokens.length; index += 1) {
    const open = tokens[index]
    if (open.type !== 'blockquote_open') continue
    const paragraphOpen = tokens[index + 1]
    const inline = tokens[index + 2]
    if (paragraphOpen?.type !== 'paragraph_open' || inline?.type !== 'inline') continue

    const firstBreak = inline.content.indexOf('\n')
    const firstLine = firstBreak >= 0 ? inline.content.slice(0, firstBreak) : inline.content
    const marker = /^\[!([A-Za-z][A-Za-z0-9_-]{0,31})\]([+-])?(?:[ \t]+(.+?))?[ \t]*$/.exec(firstLine)
    if (!marker) continue

    let depth = 0
    let closeIndex = -1
    for (let cursor = index; cursor < tokens.length; cursor += 1) {
      if (tokens[cursor].type === 'blockquote_open') depth += 1
      else if (tokens[cursor].type === 'blockquote_close') {
        depth -= 1
        if (depth === 0) {
          closeIndex = cursor
          break
        }
      }
    }
    if (closeIndex < 0) continue

    const rawType = marker[1]
    const fold = marker[2] ?? ''
    const type = normalizeCalloutType(rawType)
    const title = (marker[3] && marker[3].trim()) || CALLOUT_TITLES[type] || rawType
    open.type = 'callout_open'
    open.tag = fold ? 'details' : 'aside'
    open.meta = { type, title, fold }
    const close = tokens[closeIndex]
    close.type = 'callout_close'
    close.tag = open.tag
    close.meta = { type, fold }

    const remaining = firstBreak >= 0 ? inline.content.slice(firstBreak + 1) : ''
    if (remaining.trim()) {
      inline.content = remaining
    } else {
      tokens.splice(index + 1, 3)
    }
  }
  return true
}

md.core.ruler.before('inline', 'callouts', calloutsRule)

md.renderer.rules.callout_open = (tokens, idx) => {
  const { type, title, fold } = tokens[idx].meta as { type: string; title: string; fold: string }
  const attrs = `class="callout callout-${type}" data-callout="${type}"`
  const safeTitle = md.utils.escapeHtml(title)
  if (fold) {
    return `<details ${attrs}${fold === '+' ? ' open' : ''}><summary class="callout-title">${safeTitle}</summary><div class="callout-content">`
  }
  return `<aside ${attrs}><div class="callout-title">${safeTitle}</div><div class="callout-content">`
}

md.renderer.rules.callout_close = (tokens, idx) => {
  const meta = tokens[idx].meta as { fold?: string } | undefined
  return `</div>${meta?.fold ? '</details>' : '</aside>'}`
}

// ---------------------------------------------------------------------------
// Table alignment: markdown-it emits inline style="text-align:..." which
// DOMPurify strips, so turn it into an align-* class instead.
// ---------------------------------------------------------------------------

function tableAlignRule(state: StateCore): void {
  for (const token of state.tokens) {
    if (token.type !== 'th_open' && token.type !== 'td_open') continue
    const style = token.attrGet('style')
    if (!style) continue
    const align = /text-align\s*:\s*(left|center|right)/i.exec(style)
    if (token.attrs) token.attrs = token.attrs.filter(([name]) => name !== 'style')
    if (align) token.attrJoin('class', `align-${align[1].toLowerCase()}`)
  }
}

md.core.ruler.after('inline', 'table_align', tableAlignRule)

md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n'
md.renderer.rules.table_close = () => '</table></div>\n'

// ---------------------------------------------------------------------------
// Fenced code blocks: language label + copy button + highlight.js
// ---------------------------------------------------------------------------

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx]
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : ''
  const language = (info.split(/\s+/)[0] || '').toLowerCase()
  let highlighted: string
  if (language && hljs.getLanguage(language)) {
    try {
      highlighted = hljs.highlight(token.content, { language, ignoreIllegals: true }).value
    } catch {
      highlighted = md.utils.escapeHtml(token.content)
    }
  } else {
    highlighted = md.utils.escapeHtml(token.content)
  }
  const label = language || 'text'
  const langClass = language ? ` language-${md.utils.escapeHtml(language)}` : ''
  return [
    `<div class="code-block" data-lang="${md.utils.escapeHtml(language)}">`,
    `<div class="code-head"><span class="code-lang">${md.utils.escapeHtml(label)}</span>`,
    '<button class="code-copy" type="button" data-copy="1" aria-label="复制代码">复制</button></div>',
    `<pre class="hljs"><code class="hljs-code${langClass}">${highlighted}</code></pre>`,
    '</div>\n',
  ].join('')
}

// ---------------------------------------------------------------------------
// Images & links
// ---------------------------------------------------------------------------

const defaultImage: RenderRule = md.renderer.rules.image
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  token.attrSet('loading', 'lazy')
  token.attrSet('decoding', 'async')
  const title = token.attrGet('title')
  const rendered = defaultImage(tokens, idx, options, env, self)
  return title ? `<figure>${rendered}<figcaption>${md.utils.escapeHtml(title)}</figcaption></figure>` : rendered
}

const defaultLinkOpen: RenderRule = md.renderer.rules.link_open
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href') ?? ''
  if (/^https?:/i.test(href)) {
    tokens[idx].attrSet('target', '_blank')
    tokens[idx].attrSet('rel', 'noopener noreferrer')
  }
  return defaultLinkOpen(tokens, idx, options, env, self)
}

// ---------------------------------------------------------------------------
// Sanitizing + math restore + small render cache
// ---------------------------------------------------------------------------

const PURIFY_CONFIG = {
  ADD_ATTR: ['target', 'rel', 'loading', 'decoding', 'open'],
  ADD_TAGS: ['details', 'summary', 'figure', 'figcaption', 'button', 'aside'],
}

const renderCache = new Map<string, string>()
const RENDER_CACHE_LIMIT = 40

export function renderMarkdown(source: string): string {
  const text = source || ''
  const cached = renderCache.get(text)
  if (cached !== undefined) return cached

  const env: RenderEnv = { math: new Map() }
  const raw = md.render(text, env)
  let html = DOMPurify.sanitize(raw, PURIFY_CONFIG)
  if (env.math.size) {
    html = html.replace(/@@KATEX_\d+@@/g, (placeholder) => env.math.get(placeholder) ?? placeholder)
  }

  if (renderCache.size >= RENDER_CACHE_LIMIT) {
    const oldest = renderCache.keys().next().value
    if (oldest !== undefined) renderCache.delete(oldest)
  }
  renderCache.set(text, html)
  return html
}
