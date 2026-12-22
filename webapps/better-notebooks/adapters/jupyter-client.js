import { jupyterRequestError } from '../modules/jupyter-errors.js';
/** Same-origin Jupyter transport and DSS XSRF compatibility. */
export function createJupyterClient({ documentRef = document, locationRef = window.location, fetchImpl = fetch }) {
  let bootstrap = null;
  function xsrfToken() {
    const match = documentRef.cookie.match(/(?:^|; )_xsrf=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }
  async function ensureToken() {
    if (xsrfToken()) return xsrfToken();
    if (!bootstrap) bootstrap = fetchImpl('/jupyter/tree', { credentials: 'same-origin', redirect: 'follow' })
      .finally(() => { bootstrap = null; });
    await bootstrap;
    return xsrfToken();
  }
  return {
    async request(path, options = {}) {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      const method = String(options.method || 'GET').toUpperCase();
      const changing = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
      const token = changing ? await ensureToken() : xsrfToken();
      if (changing && !token) throw new Error('DSS is still initializing its Jupyter session. Please retry in a moment.');
      if (token) headers['X-XSRFToken'] = token;
      const separator = path.includes('?') ? '&' : '?';
      const argument = token ? `${separator}_xsrf=${encodeURIComponent(token)}` : '';
      const response = await fetchImpl(`/jupyter/${path.replace(/^\//, '')}${argument}`, { credentials: 'same-origin', headers, ...options });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw jupyterRequestError(payload,response.status,method,path);
      return payload;
    },
    socketUrl(kernelId, sessionId) {
      const protocol = locationRef.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${locationRef.host}/jupyter/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${encodeURIComponent(sessionId)}`;
    },
  };
}
