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
    expect(client.channel).toHaveBeenCalledWith(expect.stringMatching(/^cart:contact-1:\d+$/))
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

  it('allocates distinct channel names for concurrent subscriptions to the same contact', () => {
    const channels: Array<{ on: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> }> = []
    const channelNames: string[] = []
    const client = {
      channel: vi.fn((name: string) => {
        channelNames.push(name)
        const ch = {
          on: vi.fn(() => ch),
          subscribe: vi.fn(() => ch),
        }
        channels.push(ch)
        return ch
      }),
      removeChannel: vi.fn(),
    }

    const cleanupA = subscribeToCartChanges(client as never, 'contact-dup', vi.fn())
    const cleanupB = subscribeToCartChanges(client as never, 'contact-dup', vi.fn())

    expect(channelNames).toHaveLength(2)
    expect(channelNames[0]).not.toBe(channelNames[1])

    cleanupA()
    cleanupB()
    expect(client.removeChannel).toHaveBeenCalledWith(channels[0])
    expect(client.removeChannel).toHaveBeenCalledWith(channels[1])
  })
})
