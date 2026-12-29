import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { renderMarkdown } from '../lib/markdown'

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the legacy path (non-secure contexts)
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function Preview({ content }: { content: string }) {
  const html = useMemo(() => renderMarkdown(content), [content])
  const hostRef = useRef<HTMLDivElement>(null)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)

  useEffect(() => {
    if (!lightbox) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightbox(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox])

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement

    const copyButton = target.closest<HTMLButtonElement>('[data-copy]')
    if (copyButton) {
      const block = copyButton.closest('.code-block')
      const code = block?.querySelector('pre code')?.textContent ?? ''
      void copyText(code).then((ok) => {
        copyButton.textContent = ok ? '已复制' : '复制失败'
        copyButton.classList.toggle('copied', ok)
        window.setTimeout(() => {
          copyButton.textContent = '复制'
          copyButton.classList.remove('copied')
        }, 1600)
      })
      return
    }

    if (target instanceof HTMLImageElement) {
      if (target.closest('a')) event.preventDefault()
      setLightbox({ src: target.currentSrc || target.src, alt: target.alt })
    }
  }

  if (!content.trim()) {
    return (
      <div className="preview markdown-body">
        <p className="preview-empty">这里会实时显示排版后的效果。</p>
      </div>
    )
  }

  return (
    <>
      <div
        ref={hostRef}
        className="preview markdown-body"
        onClick={handleClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {lightbox && (
        <div
          className="lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            className="lightbox-close"
            aria-label="关闭图片预览"
            onClick={() => setLightbox(null)}
          >
            <X size={18} />
          </button>
          <img
            src={lightbox.src}
            alt={lightbox.alt}
            onClick={(event) => event.stopPropagation()}
          />
          {lightbox.alt && <span className="lightbox-caption">{lightbox.alt}</span>}
        </div>
      )}
    </>
  )
}
