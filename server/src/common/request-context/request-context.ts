import { AsyncLocalStorage } from 'async_hooks';

export type RequestContextStore = { requestId?: string };

const storage = new AsyncLocalStorage<RequestContextStore>();

export function runWithRequestContext<T>(
  store: RequestContextStore,
  callback: () => T,
): T {
  return storage.run(store, callback);
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
