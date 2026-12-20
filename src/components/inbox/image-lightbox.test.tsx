import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ImageLightbox } from './image-lightbox'

describe('ImageLightbox', () => {
  it('makes a received image explicitly openable', () => {
    const html = renderToStaticMarkup(
      <ImageLightbox src="blob:image-1" alt="Shared image" />,
    )
    expect(html).toContain('aria-label="Open image"')
    expect(html).toContain('src="blob:image-1"')
  })
})
