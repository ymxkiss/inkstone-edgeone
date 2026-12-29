import { useMemo } from 'react'
import { renderMarkdown } from '../lib/markdown'

export function Preview({ content }: { content: string }) {
  const html = useMemo(() => renderMarkdown(content), [content])
  if (!content.trim()) {
    return (
      <div className="preview markdown-body">
        <p className="preview-empty">这里会实时显示排版后的效果。</p>
      </div>
    )
  }
  return <div className="preview markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
}
