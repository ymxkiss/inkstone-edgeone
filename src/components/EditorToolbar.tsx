import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Blocks,
  Bold,
  Braces,
  ChevronDown,
  Code,
  FileText,
  Heading,
  Highlighter,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Quote,
  Search,
  Sigma,
  Strikethrough,
  Table,
} from 'lucide-react'
import type { EditorView } from '@codemirror/view'
import { openSearchPanel } from '@codemirror/search'
import {
  insertCallout,
  insertCodeBlock,
  insertFootnote,
  insertHorizontalRule,
  insertImage,
  insertLink,
  insertMathBlock,
  insertTable,
  setHeading,
  toggleBold,
  toggleBulletList,
  toggleHighlight,
  toggleInlineCode,
  toggleInlineMath,
  toggleItalic,
  toggleOrderedList,
  toggleQuote,
  toggleStrikethrough,
  toggleTaskList,
} from '../lib/editorCommands'

type Command = (view: EditorView) => boolean

interface MenuItem {
  label: string
  separatorBefore?: boolean
  onSelect: () => void
}

interface OpenMenu {
  id: string
  top: number
  left: number
}

interface EditorToolbarProps {
  runCommand: (command: Command, focus?: boolean) => void
  onPickImage: () => void
}

function ToolButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="tb-btn" aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  )
}

export function EditorToolbar({ runCommand, onPickImage }: EditorToolbarProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null)

  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.tb-menu') || target?.closest('.tb-caret-btn')) return
      setOpenMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenu(null)
    }
    const onResize = () => setOpenMenu(null)
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [openMenu])

  const run = useCallback((command: Command) => () => {
    setOpenMenu(null)
    runCommand(command)
  }, [runCommand])

  const pickImage = useCallback(() => {
    setOpenMenu(null)
    onPickImage()
  }, [onPickImage])

  const toggleMenu = (id: string, event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setOpenMenu((current) => {
      if (current?.id === id) return null
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 216))
      return { id, top: rect.bottom + 5, left }
    })
  }

  const menus: Record<string, MenuItem[]> = {
    heading: [
      { label: '正文', onSelect: run(setHeading(0)) },
      { label: '标题 1', onSelect: run(setHeading(1)) },
      { label: '标题 2', onSelect: run(setHeading(2)) },
      { label: '标题 3', onSelect: run(setHeading(3)) },
      { label: '标题 4', onSelect: run(setHeading(4)) },
      { label: '标题 5', onSelect: run(setHeading(5)) },
      { label: '标题 6', onSelect: run(setHeading(6)) },
    ],
    link: [
      { label: '插入链接', onSelect: run(insertLink) },
      { label: '脚注', onSelect: run(insertFootnote), separatorBefore: true },
    ],
    image: [
      { label: '上传图片', onSelect: pickImage },
      { label: '网络图片', onSelect: run(insertImage) },
    ],
    doc: [
      { label: '脚注', onSelect: run(insertFootnote) },
      { label: '引用块', onSelect: run(toggleQuote) },
      { label: '任务列表', onSelect: run(toggleTaskList) },
      { label: '分隔线', onSelect: run(insertHorizontalRule), separatorBefore: true },
    ],
    code: [
      { label: '代码块', onSelect: run(insertCodeBlock('')) },
      { label: 'TypeScript', onSelect: run(insertCodeBlock('ts')), separatorBefore: true },
      { label: 'JavaScript', onSelect: run(insertCodeBlock('js')) },
      { label: 'Python', onSelect: run(insertCodeBlock('python')) },
      { label: 'SQL', onSelect: run(insertCodeBlock('sql')) },
      { label: 'JSON', onSelect: run(insertCodeBlock('json')) },
      { label: 'Bash', onSelect: run(insertCodeBlock('bash')) },
      { label: 'HTML', onSelect: run(insertCodeBlock('html')) },
      { label: 'CSS', onSelect: run(insertCodeBlock('css')) },
    ],
    math: [
      { label: '行内公式', onSelect: run(toggleInlineMath) },
      { label: '块级公式', onSelect: run(insertMathBlock) },
    ],
    block: [
      { label: '提示块（NOTE）', onSelect: run(insertCallout('NOTE')) },
      { label: '技巧块（TIP）', onSelect: run(insertCallout('TIP')) },
      { label: '重要块（IMPORTANT）', onSelect: run(insertCallout('IMPORTANT')) },
      { label: '警告块（WARNING）', onSelect: run(insertCallout('WARNING')) },
      { label: '危险块（CAUTION）', onSelect: run(insertCallout('CAUTION')) },
      { label: '折叠提示块', onSelect: run(insertCallout('TIP', '', '-')), separatorBefore: true },
    ],
  }

  const menuButton = (id: string, label: string, icon: ReactNode) => (
    <button
      type="button"
      className={`tb-btn tb-caret-btn${openMenu?.id === id ? ' active' : ''}`}
      aria-label={label}
      title={label}
      aria-haspopup="menu"
      aria-expanded={openMenu?.id === id}
      onClick={(event) => toggleMenu(id, event)}
    >
      {icon}
      <ChevronDown size={10} />
    </button>
  )

  const splitButton = (
    id: string,
    label: string,
    icon: ReactNode,
    primaryLabel: string,
    onPrimary: () => void,
  ) => (
    <span className="tb-split">
      <ToolButton label={primaryLabel} onClick={onPrimary}>{icon}</ToolButton>
      <button
        type="button"
        className={`tb-btn tb-caret-btn tb-caret-only${openMenu?.id === id ? ' active' : ''}`}
        aria-label={`${label}菜单`}
        title={label}
        aria-haspopup="menu"
        aria-expanded={openMenu?.id === id}
        onClick={(event) => toggleMenu(id, event)}
      >
        <ChevronDown size={10} />
      </button>
    </span>
  )

  const activeItems = openMenu ? menus[openMenu.id] ?? [] : []

  return (
    <div className="editor-toolbar" role="toolbar" aria-label="格式工具栏">
      <ToolButton label="在笔记中查找" onClick={() => runCommand(openSearchPanel, false)}>
        <Search size={15} />
      </ToolButton>
      <span className="tb-sep" />
      {menuButton('heading', '标题级别', <Heading size={15} />)}
      <ToolButton label="加粗" onClick={run(toggleBold)}><Bold size={15} /></ToolButton>
      <ToolButton label="斜体" onClick={run(toggleItalic)}><Italic size={15} /></ToolButton>
      <ToolButton label="删除线" onClick={run(toggleStrikethrough)}><Strikethrough size={15} /></ToolButton>
      <ToolButton label="高亮" onClick={run(toggleHighlight)}><Highlighter size={15} /></ToolButton>
      <ToolButton label="行内代码" onClick={run(toggleInlineCode)}><Code size={15} /></ToolButton>
      <span className="tb-sep" />
      <ToolButton label="无序列表" onClick={run(toggleBulletList)}><List size={15} /></ToolButton>
      <ToolButton label="有序列表" onClick={run(toggleOrderedList)}><ListOrdered size={15} /></ToolButton>
      <ToolButton label="任务列表" onClick={run(toggleTaskList)}><ListTodo size={15} /></ToolButton>
      <ToolButton label="引用" onClick={run(toggleQuote)}><Quote size={15} /></ToolButton>
      <span className="tb-sep" />
      {splitButton('link', '链接', <Link2 size={15} />, '插入链接', run(insertLink))}
      {splitButton('image', '图片', <ImageIcon size={15} />, '上传图片', pickImage)}
      {menuButton('doc', '插入', <FileText size={15} />)}
      {splitButton('code', '代码', <Braces size={15} />, '代码块', run(insertCodeBlock('')))}
      <ToolButton label="插入表格" onClick={run(insertTable)}><Table size={15} /></ToolButton>
      {menuButton('math', '数学公式', <Sigma size={15} />)}
      {menuButton('block', '内容块', <Blocks size={15} />)}

      {openMenu && (
        <div className="tb-menu" role="menu" style={{ top: openMenu.top, left: openMenu.left }}>
          {activeItems.map((item, index) => (
            <Fragment key={`${item.label}-${index}`}>
              {item.separatorBefore && index > 0 && <div className="tb-menu-sep" role="separator" />}
              <button type="button" role="menuitem" className="tb-menu-item" onClick={item.onSelect}>
                {item.label}
              </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}
