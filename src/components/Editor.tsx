import { useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, drawSelection, dropCursor, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { search, searchKeymap } from '@codemirror/search'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'

export interface EditorHandle {
  run: (command: (view: EditorView) => boolean, focus?: boolean) => boolean
  focus: () => void
  getScroller: () => HTMLElement | null
}

interface EditorProps {
  value: string
  placeholder?: string
  onChange: (value: string) => void
  onSave: () => void
  onPasteImage: (file: File) => void
  onScrollerReady?: (scroller: HTMLElement | null) => void
  ref?: Ref<EditorHandle>
}

const highlightStyle = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.45em', fontWeight: '700', lineHeight: '1.4' },
  { tag: [t.heading2, t.heading3, t.heading4], fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--accent)', textDecoration: 'underline' },
  { tag: t.monospace, color: 'var(--accent-strong)', fontFamily: 'var(--font-mono)' },
  { tag: t.quote, color: 'var(--muted)' },
  { tag: [t.list, t.meta, t.processingInstruction], color: 'var(--accent)' },
  { tag: t.comment, color: 'var(--faint)' },
])

const phrases = EditorState.phrases.of({
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  'by word': '全词匹配',
  regexp: '正则',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'current match': '当前匹配',
  'on line': '所在行',
  'Go to line': '跳转到行',
  go: '跳转',
})

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--ink)',
    fontSize: '15px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-ui)',
    lineHeight: '1.8',
    padding: '30px 28px 120px',
    overflow: 'auto',
  },
  '.cm-content': {
    maxWidth: '760px',
    margin: '0 auto',
    caretColor: 'var(--accent)',
    padding: '0',
  },
  '.cm-line': { padding: '1px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection)',
  },
  '.cm-placeholder': { color: 'var(--faint)' },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--ink)' },
})

export function Editor({ value, placeholder: placeholderText, onChange, onSave, onPasteImage, onScrollerReady, ref }: EditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const handlersRef = useRef({ onChange, onSave, onPasteImage, onScrollerReady })
  handlersRef.current = { onChange, onSave, onPasteImage, onScrollerReady }

  useImperativeHandle(ref, () => ({
    run: (command, focus = true) => {
      const view = viewRef.current
      if (!view) return false
      const result = command(view)
      if (focus) view.focus()
      return result
    },
    focus: () => viewRef.current?.focus(),
    getScroller: () => viewRef.current?.scrollDOM ?? null,
  }), [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          drawSelection(),
          dropCursor(),
          EditorView.lineWrapping,
          phrases,
          search({ top: true }),
          markdown(),
          syntaxHighlighting(highlightStyle),
          editorTheme,
          placeholder(placeholderText ?? '开始写点什么…'),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                handlersRef.current.onSave()
                return true
              },
            },
            ...searchKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          EditorView.domEventHandlers({
            paste(event) {
              const items = event.clipboardData?.items
              if (!items) return false
              for (const item of items) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                  const file = item.getAsFile()
                  if (file) {
                    event.preventDefault()
                    handlersRef.current.onPasteImage(file)
                    return true
                  }
                }
              }
              return false
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) handlersRef.current.onChange(update.state.doc.toString())
          }),
        ],
      }),
    })
    viewRef.current = view
    handlersRef.current.onScrollerReady?.(view.scrollDOM)
    return () => {
      handlersRef.current.onScrollerReady?.(null)
      view.destroy()
      viewRef.current = null
    }
    // The editor is recreated per note (keyed by note id); value/placeholder are initial only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
  }, [value])

  return <div ref={hostRef} className="editor-host" />
}
