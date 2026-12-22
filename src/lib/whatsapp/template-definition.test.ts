import { describe, expect, it } from 'vitest'

import { normalizeTemplateDefinition, validateTemplateSendReadiness } from './template-definition'
import type { MessageTemplate } from '@/types'

describe('normalizeTemplateDefinition', () => {
  it('normalizes ordered body variables, required media, and dynamic buttons', () => {
    const components = [
      { type: 'HEADER', format: 'IMAGE' },
      { type: 'BODY', text: 'Hi {{customer_name}}, offer {{offer_details}} ends {{expiry_date}}' },
      { type: 'FOOTER', text: 'Bellapierre' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'URL', text: 'Shop', url: 'https://example.com/{{1}}' },
          { type: 'QUICK_REPLY', text: 'Advisor', payload: 'BEAUTY_ADVISOR' },
        ],
      },
    ]

    const result = normalizeTemplateDefinition(components)

    expect(result.header).toEqual({ type: 'image', required: true })
    expect(result.required_media_type).toBe('image')
    expect(result.body_parameters).toEqual([
      { key: 'customer_name', position: 1, required: true },
      { key: 'offer_details', position: 2, required: true },
      { key: 'expiry_date', position: 3, required: true },
    ])
    expect(result.buttons).toEqual([
      {
        type: 'url',
        text: 'Shop',
        url: 'https://example.com/{{1}}',
        parameter_required: true,
      },
      {
        type: 'quick_reply',
        text: 'Advisor',
        payload: 'BEAUTY_ADVISOR',
        parameter_required: false,
      },
    ])
    expect(result.dynamic_url_requirements).toEqual([{ button_index: 0, position: 1 }])
    expect(result.raw_components).toEqual(components)
  })

  it('keeps numeric body placeholders in numeric order without duplicates', () => {
    const result = normalizeTemplateDefinition([
      { type: 'BODY', text: '{{10}} {{2}} {{10}} {{1}}' },
    ])

    expect(result.body_parameters).toEqual([
      { key: '1', position: 1, required: true },
      { key: '2', position: 2, required: true },
      { key: '10', position: 10, required: true },
    ])
  })

  it('describes a static header and buttons without send-time parameters', () => {
    const result = normalizeTemplateDefinition([
      { type: 'HEADER', format: 'TEXT', text: 'Welcome' },
      { type: 'BODY', text: 'Your order is ready' },
      {
        type: 'BUTTONS',
        buttons: [{ type: 'URL', text: 'Open', url: 'https://example.com/order' }],
      },
    ])

    expect(result.header).toEqual({ type: 'text', required: false, text: 'Welcome' })
    expect(result.required_media_type).toBeNull()
    expect(result.body_parameters).toEqual([])
    expect(result.buttons[0]).toMatchObject({ parameter_required: false })
    expect(result.dynamic_url_requirements).toEqual([])
  })
})


describe('validateTemplateSendReadiness', () => {
  const template: MessageTemplate = {
    id: 'local-1',
    user_id: 'user-1',
    name: 'bp_offer_image_buttons_en',
    category: 'Marketing',
    language: 'en_US',
    status: 'APPROVED',
    header_type: 'image',
    body_text: 'Hi {{customer_name}}, offer {{offer_details}}',
    buttons: [
      { type: 'URL', text: 'Shop', url: 'https://example.com/{{1}}' },
      { type: 'QUICK_REPLY', text: 'Advisor', payload: 'BEAUTY_ADVISOR' },
    ],
    created_at: '2026-12-21T00:00:00Z',
  }

  it('accepts an exact approved language with all required values', () => {
    expect(() => validateTemplateSendReadiness(template, 'en_US', {
      body: ['Nadia', '20% off'],
      headerMediaUrl: 'https://cdn.example.com/offer.jpg',
      buttonParams: { 0: 'summer-offer' },
    })).not.toThrow()
  })

  it('rejects a non-approved template', () => {
    expect(() => validateTemplateSendReadiness(
      { ...template, status: 'PENDING' },
      'en_US',
      { body: ['Nadia', '20% off'], headerMediaId: 'media-1', buttonParams: { 0: 'offer' } },
    )).toThrow('must be APPROVED')
  })

  it('rejects language fallback', () => {
    expect(() => validateTemplateSendReadiness(template, 'ar', {})).toThrow('language en_US')
  })

  it('requires media, ordered body values, and dynamic URL values', () => {
    expect(() => validateTemplateSendReadiness(template, 'en_US', {
      body: ['Nadia', ''],
    })).toThrow('image header requires')
    expect(() => validateTemplateSendReadiness(template, 'en_US', {
      body: ['Nadia', ''], headerMediaId: 'media-1', buttonParams: { 0: 'offer' },
    })).toThrow('body parameter 2')
    expect(() => validateTemplateSendReadiness(template, 'en_US', {
      body: ['Nadia', '20% off'], headerMediaId: 'media-1',
    })).toThrow('URL button 1')
  })
})
