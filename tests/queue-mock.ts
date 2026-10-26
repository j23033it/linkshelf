import { vi } from 'vitest';
import type { Job } from '../src/server/types';

export function mockQueue() {
  const response = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
  return {
    send: vi.fn<Queue<Job>['send']>().mockResolvedValue(response),
    sendBatch: vi.fn<Queue<Job>['sendBatch']>().mockResolvedValue(response),
    metrics: vi.fn<Queue<Job>['metrics']>().mockResolvedValue(response.metadata.metrics),
  } satisfies Queue<Job>;
}

export function delivery(body: Job, attempts = 1) {
  const message = { id: crypto.randomUUID(), timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() } satisfies Message<Job>;
  const batch = { queue: 'linkshelf-jobs', messages: [message], ackAll: vi.fn(), retryAll: vi.fn(),
    metadata: { metrics: { backlogCount: 1, backlogBytes: 100 } } } satisfies MessageBatch<Job>;
  return { message, batch };
}
