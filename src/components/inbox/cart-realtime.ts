export interface CartRealtimeChannel {
  on: (event: string, config: Record<string, unknown>, callback: () => void) => CartRealtimeChannel
  subscribe: () => CartRealtimeChannel
}

export interface CartRealtimeClient {
  channel: (name: string) => CartRealtimeChannel
  removeChannel: (channel: CartRealtimeChannel) => unknown
}

let channelSeq = 0

/** Refresh the visible cart after the webhook atomically replaces its snapshot. */
export function subscribeToCartChanges(
  client: CartRealtimeClient,
  contactId: string,
  onChange: () => void,
): () => void {
  const channel = client
    .channel(`cart:${contactId}:${++channelSeq}`)
    .on('postgres_changes', {
      event: '*',
      schema: 'public',
      table: 'whatsapp_carts',
      filter: `contact_id=eq.${contactId}`,
    }, onChange)
    .subscribe()

  return () => {
    void client.removeChannel(channel)
  }
}
