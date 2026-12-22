/** DSS backend transport, independent of notebook and UI state. */
export function createDssClient(getBackendUrl, fetchImpl = fetch) {
  const urlFor = path => {
    const bridge = getBackendUrl();
    if (!bridge) throw new Error('DSS webapp bridge is unavailable.');
    return bridge(`/${String(path).replace(/^\/+/, '')}`);
  };
  return {
    available: () => Boolean(getBackendUrl()),
    async request(path, options = {}) {
      const response = await fetchImpl(urlFor(path), { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(payload.error || `DSS request failed (${response.status})`), {status:response.status,code:payload.code,revision:payload.revision});
      return payload;
    },
    async stream(path, body, onEvent) {
      const response = await fetchImpl(urlFor(path), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body) });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `DSS request failed (${response.status})`);
      }
      if (!response.body) throw new Error('The browser does not support streamed LLM responses.');
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      const consume = raw => {
        const lines = raw.split('\n'); const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message';
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (data) onEvent(event, JSON.parse(data));
      };
      while (true) {
        const { value, done } = await reader.read(); buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) { consume(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2); boundary = buffer.indexOf('\n\n'); }
        if (done) break;
      }
      if (buffer.trim()) consume(buffer);
    },
  };
}
