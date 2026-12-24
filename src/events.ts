import type { ServerResponse } from 'node:http';

export interface SseEvent {
  type: string;
  data: Record<string, unknown>;
}

interface Client {
  raw: ServerResponse;
  close: () => void;
}

/** Minimal per-document SSE fan-out. */
export class EventHub {
  private readonly clients = new Map<string, Set<Client>>();

  addClient(documentId: string, raw: ServerResponse): () => void {
    const set = this.clients.get(documentId) ?? new Set<Client>();
    this.clients.set(documentId, set);
    const ping = setInterval(() => {
      try {
        raw.write(': ping\n\n');
      } catch {
        /* socket closed */
      }
    }, 15_000);
    const close = () => {
      clearInterval(ping);
      set.delete(client);
      if (set.size === 0) this.clients.delete(documentId);
    };
    const client: Client = { raw, close };
    set.add(client);
    raw.on('close', close);
    return close;
  }

  emit(documentId: string, event: SseEvent): void {
    const set = this.clients.get(documentId);
    if (!set || set.size === 0) return;
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
    for (const client of set) {
      try {
        client.raw.write(frame);
      } catch {
        /* the close handler removes dead clients */
      }
    }
  }
}
