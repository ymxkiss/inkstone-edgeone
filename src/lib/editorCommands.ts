// Formatting commands used by the editor toolbar. Each command is a
// CodeMirror StateCommand: it edits the document through a transaction so the
// existing autosave listener picks the change up.
import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type SelectionRange,
  type StateCommand,
} from '@codemirror/state'

function selectedLineBounds(state: EditorState, range: SelectionRange): { startLine: number; endLine: number } {
  const startLine = state.doc.lineAt(range.from).number
  let endLine = state.doc.lineAt(range.to).number
  if (range.to > range.from && state.doc.lineAt(range.to).from === range.to && endLine > startLine) {
    endLine -= 1
  }
  return { startLine, endLine }
}

export function toggleWrap(open: string, close = open, placeholder = ''): StateCommand {
  return ({ state, dispatch }) => {
    const changes = state.changeByRange((range) => {
      const before = range.from >= open.length ? state.sliceDoc(range.from - open.length, range.from) : ''
      const after = range.to + close.length <= state.doc.length ? state.sliceDoc(range.to, range.to + close.length) : ''
      if (before === open && after === close) {
        return {
          changes: [
            { from: range.from - open.length, to: range.from },
            { from: range.to, to: range.to + close.length },
          ],
          range: EditorSelection.range(range.from - open.length, range.to - open.length),
        }
      }

      let { from, to } = range
      if (from === to) {
        const line = state.doc.lineAt(from)
        const offset = from - line.from
        const wordStart = /[\p{L}\p{N}_]+$/u.exec(line.text.slice(0, offset))
        const wordEnd = /^[\p{L}\p{N}_]+/u.exec(line.text.slice(offset))
        if (wordStart || wordEnd) {
          from = line.from + offset - (wordStart?.[0].length ?? 0)
          to = line.from + offset + (wordEnd?.[0].length ?? 0)
        }
      }
      const text = state.sliceDoc(from, to)
      const inner = text || placeholder
      const insert = `${open}${inner}${close}`
      const selection = text
        ? EditorSelection.range(from + open.length, to + open.length)
        : inner
          ? EditorSelection.range(from + open.length, from + open.length + inner.length)
          : EditorSelection.cursor(from + open.length)
      return { changes: { from, to, insert }, range: selection }
    })
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input.format' }))
    return true
  }
}

export function toggleLinePrefix(
  prefix: string | ((index: number) => string),
  pattern: RegExp,
  replacementPattern?: RegExp,
): StateCommand {
  return ({ state, dispatch }) => {
    const changes: ChangeSpec[] = []
    const seen = new Set<number>()
    let index = 0
    for (const range of state.selection.ranges) {
      const { startLine, endLine } = selectedLineBounds(state, range)
      let allPrefixed = true
      for (let n = startLine; n <= endLine; n += 1) {
        const rest = state.doc.line(n).text.replace(/^\s+/, '')
        if (!pattern.test(rest)) {
          allPrefixed = false
          break
        }
      }
      for (let n = startLine; n <= endLine; n += 1) {
        if (seen.has(n)) continue
        seen.add(n)
        const line = state.doc.line(n)
        const indent = /^\s*/.exec(line.text)?.[0] ?? ''
        const rest = line.text.slice(indent.length)
        const match = pattern.exec(rest)
        const replacement = replacementPattern ? replacementPattern.exec(rest) : null
        if (allPrefixed && match) {
          changes.push({ from: line.from + indent.length, to: line.from + indent.length + match[0].length })
        } else if (!match) {
          const value = typeof prefix === 'function' ? prefix(index) : prefix
          changes.push({
            from: line.from + indent.length,
            to: line.from + indent.length + (replacement ? replacement[0].length : 0),
            insert: value,
          })
        }
        index += 1
      }
    }
    if (!changes.length) return false
    const changeSet = state.changes(changes)
    dispatch(state.update({
      changes: changeSet,
      selection: state.selection.map(changeSet, 1),
      scrollIntoView: true,
      userEvent: 'input.format',
    }))
    return true
  }
}

export const toggleBold = toggleWrap('**', '**', '加粗文本')
export const toggleItalic = toggleWrap('*', '*', '斜体文本')
export const toggleStrikethrough = toggleWrap('~~', '~~', '删除文本')
export const toggleHighlight = toggleWrap('==', '==', '高亮文本')
export const toggleInlineCode = toggleWrap('`', '`', 'code')
export const toggleInlineMath = toggleWrap('$', '$', 'E = mc^2')

export const toggleQuote = toggleLinePrefix('> ', /^>\s?/)

const ANY_LIST_PREFIX = /^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/

export const toggleBulletList = toggleLinePrefix(
  '- ',
  /^[-*+][ \t]+(?!\[[ xX]\][ \t]+)/,
  ANY_LIST_PREFIX,
)

export const toggleTaskList = toggleLinePrefix(
  '- [ ] ',
  /^(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]+/,
  ANY_LIST_PREFIX,
)

export const toggleOrderedList = toggleLinePrefix(
  (index) => `${index + 1}. `,
  /^\d+[.)][ \t]+(?!\[[ xX]\][ \t]+)/,
  ANY_LIST_PREFIX,
)

export function setHeading(level: number): StateCommand {
  return ({ state, dispatch }) => {
    const changes: ChangeSpec[] = []
    const seen = new Set<number>()
    for (const range of state.selection.ranges) {
      const { startLine, endLine } = selectedLineBounds(state, range)
      for (let n = startLine; n <= endLine; n += 1) {
        if (seen.has(n)) continue
        seen.add(n)
        const line = state.doc.line(n)
        const match = /^(#{1,6})\s+/.exec(line.text)
        const marker = '#'.repeat(level)
        if (level === 0) {
          if (match) changes.push({ from: line.from, to: line.from + match[0].length })
        } else if (match && match[1]?.length === level) {
          changes.push({ from: line.from, to: line.from + match[0].length })
        } else if (match) {
          changes.push({ from: line.from, to: line.from + match[0].length, insert: `${marker} ` })
        } else {
          changes.push({ from: line.from, insert: `${marker} ` })
        }
      }
    }
    if (!changes.length) return false
    const changeSet = state.changes(changes)
    dispatch(state.update({
      changes: changeSet,
      selection: state.selection.map(changeSet, 1),
      scrollIntoView: true,
      userEvent: 'input.format',
    }))
    return true
  }
}

export const insertLink: StateCommand = ({ state, dispatch }) => {
  const changes = state.changeByRange((range) => {
    const selected = state.sliceDoc(range.from, range.to).replace(/[\[\]]/g, '\\$&')
    const label = selected || '链接文本'
    const url = 'https://'
    const insert = `[${label}](${url})`
    const urlStart = range.from + 1 + label.length + 2
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(urlStart, urlStart + url.length),
    }
  })
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input.insert' }))
  return true
}

export const insertImage: StateCommand = ({ state, dispatch }) => {
  const changes = state.changeByRange((range) => {
    const selected = state.sliceDoc(range.from, range.to).replace(/[\[\]]/g, '\\$&')
    const alt = selected || '图片描述'
    const url = 'https://'
    const insert = `![${alt}](${url})`
    const urlStart = range.from + 2 + alt.length + 2
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(urlStart, urlStart + url.length),
    }
  })
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input.insert' }))
  return true
}

export const insertFootnote: StateCommand = ({ state, dispatch }) => {
  const source = state.doc.toString()
  let number = 1
  while (source.includes(`[^${number}]`)) number += 1
  const reference = `[^${number}]`
  const separator = source.length === 0 ? '\n\n' : source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n'
  const definition = `${separator}[^${number}]: `
  const position = state.selection.main.to
  const changes: ChangeSpec[] = [
    { from: position, insert: reference },
    { from: state.doc.length, insert: definition },
  ]
  const definitionEnd = state.doc.length + reference.length + definition.length
  dispatch(state.update({
    changes,
    selection: EditorSelection.cursor(definitionEnd),
    scrollIntoView: true,
    userEvent: 'input.insert',
  }))
  return true
}

export const insertMathBlock: StateCommand = ({ state, dispatch }) => {
  const changes = state.changeByRange((range) => {
    const selected = state.sliceDoc(range.from, range.to)
    const before = state.sliceDoc(0, range.from)
    const after = state.sliceDoc(range.to)
    const prefix = before.length === 0 || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const suffix = after.length === 0 || after.startsWith('\n') ? '\n' : '\n\n'
    const insert = `${prefix}$$\n${selected}\n$$${suffix}`
    const contentStart = range.from + prefix.length + 3
    return {
      changes: { from: range.from, to: range.to, insert },
      range: selected
        ? EditorSelection.range(contentStart, contentStart + selected.length)
        : EditorSelection.cursor(contentStart),
    }
  })
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input.insert' }))
  return true
}

export function insertCallout(type = 'NOTE', title = '', fold = ''): StateCommand {
  return ({ state, dispatch }) => {
    const range = state.selection.main
    const selected = state.sliceDoc(range.from, range.to)
    const before = state.sliceDoc(0, range.from)
    const prefix = before.length === 0 || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const header = `> [!${type}]${fold}${title ? ` ${title}` : ''}`
    const body = selected ? selected.split('\n').map((line) => `> ${line}`).join('\n') : '> '
    const insert = `${prefix}${header}\n${body}`
    dispatch(state.update({
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.cursor(range.from + insert.length),
      scrollIntoView: true,
      userEvent: 'input.insert',
    }))
    return true
  }
}

const TABLE_TEMPLATE = [
  '| 列 1 | 列 2 | 列 3 |',
  '| --- | --- | --- |',
  '|  |  |  |',
  '|  |  |  |',
  '',
].join('\n')

export const insertTable: StateCommand = ({ state, dispatch }) => {
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  const prefix = line.text.trim().length > 0 ? '\n' : ''
  const insert = prefix + TABLE_TEMPLATE
  const cursor = range.from + prefix.length + 2
  dispatch(state.update({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.range(cursor, cursor + 3),
    scrollIntoView: true,
    userEvent: 'input.insert',
  }))
  return true
}

export function insertCodeBlock(language = ''): StateCommand {
  return ({ state, dispatch }) => {
    const range = state.selection.main
    const selected = state.sliceDoc(range.from, range.to)
    const line = state.doc.lineAt(range.from)
    const prefix = line.text.trim().length > 0 ? '\n\n' : ''
    const fence = '```'
    const insert = `${prefix}${fence}${language}\n${selected}\n${fence}\n`
    const contentStart = range.from + prefix.length + fence.length + language.length + 1
    dispatch(state.update({
      changes: { from: range.from, to: range.to, insert },
      selection: selected
        ? EditorSelection.range(contentStart, contentStart + selected.length)
        : EditorSelection.cursor(contentStart),
      scrollIntoView: true,
      userEvent: 'input.insert',
    }))
    return true
  }
}

export const insertHorizontalRule: StateCommand = ({ state, dispatch }) => {
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  const prefix = line.text.trim().length > 0 ? '\n\n' : ''
  const insert = `${prefix}---\n\n`
  dispatch(state.update({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + prefix.length + 5),
    scrollIntoView: true,
    userEvent: 'input.insert',
  }))
  return true
}
