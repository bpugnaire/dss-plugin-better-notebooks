/** Debounce edits per notebook and serialize writes. A completed old write never clears a newer draft. */
export function createSaveCoordinator({ write, onSaved = () => {}, onError = () => {}, delay = 650 }) {
  const entries = new Map();
  function entryFor(notebook) {
    if (!entries.has(notebook.id)) entries.set(notebook.id, { revision: 0, saved: 0, timer: null, pending: Promise.resolve(), writing: false });
    return entries.get(notebook.id);
  }
  async function drain(notebook) {
    const entry = entryFor(notebook);
    clearTimeout(entry.timer); entry.timer = null;
    if (entry.writing) return entry.pending;
    entry.writing = true;
    entry.pending = entry.pending.catch(() => {}).then(async () => {
      try {
        while (entry.saved < entry.revision) {
          const revision = entry.revision;
          await write(notebook);
          entry.saved = revision;
          if (entry.saved === entry.revision) onSaved(notebook);
        }
      } catch (error) { onError(notebook, error); throw error; }
      finally { entry.writing = false; }
    });
    return entry.pending;
  }
  return {
    changed(notebook) {
      const entry = entryFor(notebook);
      entry.revision += 1;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => { drain(notebook).catch(() => {}); }, delay);
    },
    flush(notebook) {
      const entry = entryFor(notebook);
      if (entry.revision === entry.saved && !entry.writing) return entry.pending;
      return drain(notebook);
    },
    async saveNow(notebook) { this.changed(notebook); return this.flush(notebook); },
    async remove(notebook) {
      const entry = entries.get(notebook.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      await entry.pending.catch(() => {});
      entries.delete(notebook.id);
    },
  };
}
