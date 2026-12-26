import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RelayTemplateStatusCard } from './handoff-settings'

describe('RelayTemplateStatusCard', () => {
  it('shows Missing state with Create template button when template is absent', () => {
    const html = renderToStaticMarkup(
      <RelayTemplateStatusCard
        template={null}
        creating={false}
        onCreate={() => undefined}
      />,
    )
    expect(html).toContain('prima_agent_relay')
    expect(html).toContain('Missing')
    expect(html).toContain('Create template')
  })

  it('shows Approved status and honest MARKETING category if Meta re-categorized it', () => {
    const html = renderToStaticMarkup(
      <RelayTemplateStatusCard
        template={{
          name: 'prima_agent_relay',
          language: 'en',
          status: 'APPROVED',
          category: 'MARKETING',
          rejection_reason: null,
        }}
        creating={false}
        onCreate={() => undefined}
      />,
    )
    expect(html).toContain('Approved')
    expect(html).toContain('MARKETING')
    expect(html).toContain('Meta categorised this template as MARKETING')
    expect(html).not.toContain('Create template')
  })

  it('shows Pending status without Create template button while awaiting Meta review', () => {
    const html = renderToStaticMarkup(
      <RelayTemplateStatusCard
        template={{
          name: 'prima_agent_relay',
          language: 'en',
          status: 'PENDING',
          category: 'UTILITY',
          rejection_reason: null,
        }}
        creating={false}
        onCreate={() => undefined}
      />,
    )
    expect(html).toContain('Pending')
    expect(html).toContain('UTILITY')
    expect(html).not.toContain('Create template')
  })
})
