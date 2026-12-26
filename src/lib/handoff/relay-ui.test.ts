import { describe, expect, it } from 'vitest'
import {
  computeQueuePositions,
  formatOrdinal,
  formatRelayComposerNotice,
  formatRelayHeaderChip,
  formatSidebarRelayProblem,
} from './relay-ui'

describe('relay-ui helpers', () => {
  it('formats ordinals including teens', () => {
    expect(formatOrdinal(1)).toBe('1st')
    expect(formatOrdinal(2)).toBe('2nd')
    expect(formatOrdinal(3)).toBe('3rd')
    expect(formatOrdinal(4)).toBe('4th')
    expect(formatOrdinal(11)).toBe('11th')
    expect(formatOrdinal(12)).toBe('12th')
    expect(formatOrdinal(22)).toBe('22nd')
  })

  it('computes FIFO queue positions offset by active/awaiting_start occupancy', () => {
    const positions = computeQueuePositions([
      { id: 's-active', agent_user_id: 'a1', status: 'active', queued_at: '2026-12-26T10:00:00Z' },
      { id: 's-q2', agent_user_id: 'a1', status: 'queued', queued_at: '2026-12-26T10:02:00Z' },
      { id: 's-q1', agent_user_id: 'a1', status: 'queued', queued_at: '2026-12-26T10:01:00Z' },
      { id: 's-other', agent_user_id: 'a2', status: 'queued', queued_at: '2026-12-26T10:03:00Z' },
    ])
    expect(positions.get('s-q1')).toBe(2)
    expect(positions.get('s-q2')).toBe(3)
    expect(positions.get('s-other')).toBe(1)
  })

  it('formats uncluttered header chip, composer notice, and sidebar problem lines', () => {
    expect(formatRelayHeaderChip({ status: 'active' }, 'Sara')).toBe('With Sara on WhatsApp')
    expect(formatRelayHeaderChip({ status: 'awaiting_start' }, 'Sara')).toBe('With Sara on WhatsApp')
    expect(formatRelayHeaderChip({ status: 'queued' }, 'Sara', 2)).toBe('Queued for Sara · 2nd')
    expect(formatRelayHeaderChip({ status: 'ended' }, 'Sara')).toBeNull()

    expect(formatRelayComposerNotice({ status: 'active' }, 'Sara')).toBe('Sara is replying from WhatsApp')
    expect(formatRelayComposerNotice({ status: 'queued' }, 'Sara')).toBe('Queued for Sara')
    expect(formatRelayComposerNotice({ status: 'ended' }, 'Sara')).toBeNull()

    expect(
      formatSidebarRelayProblem({ status: 'active', end_reason: null, summary_error: null }, 'Sara'),
    ).toBeNull()
    expect(
      formatSidebarRelayProblem({ status: 'awaiting_start', end_reason: null, summary_error: null }, 'Sara'),
    ).toBe('Waiting for Sara to tap Start chat')
    expect(
      formatSidebarRelayProblem({ status: 'ended', end_reason: 'summary_failed', summary_error: '131026' }, 'Sara'),
    ).toBe("Couldn't reach Sara on WhatsApp: 131026")
  })
})
