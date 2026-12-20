import { describe, expect, it, vi } from 'vitest'
import { subscribeToCartChanges } from './cart-realtime'

describe('subscribeToCartChanges', () => {
  it('refetches on native cart writes and removes the channel on cleanup', () => {
    const onChange = vi.fn()
    let listener: (() => void) | undefined
    const channel = {
      on: vi.fn((_event, _config, callback) => {
        listener = callback
        return channel
      }),
      subscribe: vi.fn(() => channel),
    }
    const client = {
      channel: vi.fn(() => channel),
      removeChannel: vi.fn(),
    }

    const cleanup = subscribeToCartChanges(client as never, 'contact-1', onChange)
    expect(client.channel).toHaveBeenCalledWith('cart:contact-1')
    expect(channel.on).toHaveBeenCalledWith('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'whatsapp_carts',
      filter: 'contact_id=eq.contact-1',
    }, expect.any(Function))

    listener?.()
    expect(onChange).toHaveBeenCalledOnce()
    cleanup()
    expect(client.removeChannel).toHaveBeenCalledWith(channel)
  })
})
