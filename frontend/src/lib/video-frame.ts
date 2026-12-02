








/**
 * Step 5: Generate viewport-based CSS that adapts without JS.
 * Use on elements that should scale with the viewport immediately.
 */
export function viewportFrameCss(opts: {
  /** Design width cap (px or string like '200px'). */
  maxWidth: number | string
  /** Minimum height floor. */
  minHeight?: number | string
  /** Aspect ratio width/height (e.g. 5/3). */
  aspect: number
  /** Breathing room on left+right (e.g. '2rem'). */
  gutter?: string
}): React.CSSProperties {
  const gutter = opts.gutter ?? '1rem'
  const maxW = typeof opts.maxWidth === 'number' ? `${opts.maxWidth}px` : opts.maxWidth
  const minH = opts.minHeight ? `min-height: ${typeof opts.minHeight === 'number' ? `${opts.minHeight}px` : opts.minHeight};` : ''
  return {
    width: `min(${maxW}, calc(100vw - ${gutter}))`,
    aspectRatio: `${opts.aspect}`,
    height: 'auto',
    maxWidth: '100%',
    ...(minH ? { style: { minHeight: opts.minHeight } as React.CSSProperties } : {}),
  } as React.CSSProperties
}

