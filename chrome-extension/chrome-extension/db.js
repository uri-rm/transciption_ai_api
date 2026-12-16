// IndexedDB helpers for sharing saved recordings between the offscreen page and popup.
const DB = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('call-recorder', 2);
      r.onupgradeneeded = (event) => {
        const db = r.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('recordings')) {
          const recordings = db.createObjectStore('recordings', { keyPath: 'recordingId' });
          if (event.oldVersion > 0) {
            const previous = r.transaction.objectStore('kv').get('audio');
            previous.onsuccess = () => {
              if (previous.result) {
                recordings.put({
                  ...previous.result,
                  transcriptionStatus: previous.result.transcriptionStatus === 'done' ? 'done' : 'queued'
                });
              }
            };
          }
        }
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async run(storeName, mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction(storeName, mode);
      const req = fn(t.objectStore(storeName));
      t.oncomplete = () => {
        db.close();
        res(req.result);
      };
      t.onerror = () => {
        db.close();
        rej(t.error);
      };
      t.onabort = () => {
        db.close();
        rej(t.error || new Error('IndexedDB transaction aborted'));
      };
    });
  },
  get(k) { return this.run('kv', 'readonly', s => s.get(k)); },
  put(k, v) { return this.run('kv', 'readwrite', s => s.put(v, k)); },
  del(k) { return this.run('kv', 'readwrite', s => s.delete(k)); },
  getRecordings() { return this.run('recordings', 'readonly', s => s.getAll()); },
  putRecording(recording) { return this.run('recordings', 'readwrite', s => s.put(recording)); },
  deleteRecording(recordingId) { return this.run('recordings', 'readwrite', s => s.delete(recordingId)); }
};
