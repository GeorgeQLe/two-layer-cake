import type { OrchestratorEvents, StructuredEvent, Subtask } from '../types/index.js';

type EventName = keyof OrchestratorEvents;
type EventHandler = (...args: unknown[]) => void;

const TERMINAL_EVENTS = new Set<string>(['plan:completed', 'plan:failed', 'plan:cancelled']);

/** The subtask and agent an event is about, taken from its arguments. */
function eventSubject(type: string, args: unknown[]): { subtaskId?: string; agentId?: string } {
  if (type.startsWith('subtask:')) return { subtaskId: (args[0] as Subtask).id };
  if (type === 'agent:progress') return { agentId: args[0] as string };
  if (type.startsWith('agent:')) {
    return { agentId: args[0] as string, subtaskId: args[1] as string };
  }
  return {};
}

export class EventBus {
  private listeners = new Map<string, Set<EventHandler>>();
  private structuredListeners = new Set<(event: StructuredEvent) => void>();
  private planId = '';

  setPlanId(planId: string): void {
    this.planId = planId;
  }

  emit<K extends EventName>(type: K, ...args: Parameters<OrchestratorEvents[K]>): void {
    const handlers = this.listeners.get(type);
    if (handlers) {
      for (const handler of handlers) {
        handler(...args);
      }
    }

    // Also emit as structured event
    const structured: StructuredEvent = {
      timestamp: new Date(),
      type,
      planId: this.planId,
      ...eventSubject(type, args),
      data: args.length === 1 ? args[0] : args,
    };

    for (const listener of this.structuredListeners) {
      listener(structured);
    }
  }

  on<K extends EventName>(type: K, handler: OrchestratorEvents[K]): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(handler as EventHandler);
  }

  off<K extends EventName>(type: K, handler: OrchestratorEvents[K]): void {
    this.listeners.get(type)?.delete(handler as EventHandler);
  }

  onStructured(handler: (event: StructuredEvent) => void): void {
    this.structuredListeners.add(handler);
  }

  offStructured(handler: (event: StructuredEvent) => void): void {
    this.structuredListeners.delete(handler);
  }

  /**
   * Yields every event up to and including the one that ends the plan
   * (`plan:completed`, `plan:failed` or `plan:cancelled`), then finishes.
   */
  toAsyncIterable(options?: { maxQueueSize?: number }): AsyncIterable<StructuredEvent> {
    const maxQueueSize = options?.maxQueueSize ?? Infinity;
    const queue: StructuredEvent[] = [];
    let resolve: ((value: IteratorResult<StructuredEvent>) => void) | null = null;
    let done = false;

    const handler = (event: StructuredEvent) => {
      if (resolve) {
        const r = resolve;
        resolve = null;
        r({ value: event, done: false });
      } else {
        if (queue.length >= maxQueueSize) {
          queue.shift(); // drop oldest
        }
        queue.push(event);
      }
      if (TERMINAL_EVENTS.has(event.type)) cleanup();
    };

    this.onStructured(handler);

    const cleanup = () => {
      done = true;
      this.offStructured(handler);
      if (resolve) {
        const r = resolve;
        resolve = null;
        r({ value: undefined as unknown as StructuredEvent, done: true });
      }
    };

    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<StructuredEvent>> {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (done) {
              return Promise.resolve({
                value: undefined as unknown as StructuredEvent,
                done: true,
              });
            }
            return new Promise((r) => {
              resolve = r;
            });
          },
          return(): Promise<IteratorResult<StructuredEvent>> {
            cleanup();
            return Promise.resolve({
              value: undefined as unknown as StructuredEvent,
              done: true,
            });
          },
        };
      },
    };
  }

  removeAllListeners(): void {
    this.listeners.clear();
    this.structuredListeners.clear();
  }
}
