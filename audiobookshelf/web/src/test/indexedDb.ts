export function createIndexedDb() {
  const values = new Map<string, unknown>();
  const db = {
    objectStoreNames: ['kv'],
    close() {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          put(value: unknown, key: string) {
            values.set(key, value);
            queueMicrotask(() => tx.oncomplete());
          },
          get(key: string) {
            const request = { result: values.get(key), onsuccess: () => {} };
            queueMicrotask(() => request.onsuccess());
            return request;
          },
        }),
      };
      return tx;
    },
  };
  return {
    open() {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
}
