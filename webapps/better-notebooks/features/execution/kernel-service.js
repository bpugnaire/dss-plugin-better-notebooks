import { jupyterMessage as makeJupyterMessage, jupyterOutput as parseJupyterOutput } from '../../modules/kernel-protocol.js';

/** Owns one notebook kernel session and all pending Jupyter messages. */
export function createKernelService({ dss, projectContext, loadProjectContext, flushDssSave, setKernelStatus, jupyterClient, onInterrupted }) {
  const jupyterRequest = (...args) => jupyterClient.request(...args);
function notebookKernelName(notebook) {
  return dss.runtimes.find(runtime => runtime.id === notebook.runtimeId)?.kernelSpec?.name
    || notebook.dssContent?.metadata?.kernelspec?.name || 'python3';
}
function finishJupyterExecution(kernel, messageId) {
  const request = kernel.pending.get(messageId); if (!request) return;
  clearTimeout(request.timeout); kernel.pending.delete(messageId); setKernelStatus('Connected', 'connected');
  request.resolve({ outputs: request.outputs, executionCount: request.executionCount });
}
function handleJupyterMessage(event) {
  let message;
  try { message = JSON.parse(event.data); } catch { return; }
  const kernel = dss.kernel;
  if (!kernel) return;
  const request = kernel.pending.get(message.parent_header?.msg_id);
  if (!request) return;
  if (request.kind === 'inspect') {
    if (message.header?.msg_type === 'inspect_reply') {
      clearTimeout(request.timeout); kernel.pending.delete(message.parent_header?.msg_id);
      request.resolve(message.content?.found ? (message.content.data?.['text/plain'] || message.content.data?.['text/html'] || '') : '');
    }
    return;
  }
  if (request.kind === 'complete') {
    if (message.header?.msg_type === 'complete_reply') {
      clearTimeout(request.timeout); kernel.pending.delete(message.parent_header?.msg_id);
      request.resolve({ matches: message.content?.matches || [], cursorStart: message.content?.cursor_start });
    }
    return;
  }
  const output = parseJupyterOutput(message);
  if (output) { request.outputs.push(output); request.onOutput?.(request.outputs); }
  if (message.header?.msg_type === 'execute_reply') {
    request.executionCount = message.content?.execution_count;
    // DSS/Jupyter normally follows with an IOPub idle message. Guard against
    // proxies that omit it so a completed cell cannot remain "Running…".
    setTimeout(() => finishJupyterExecution(kernel, message.parent_header?.msg_id), 500);
  }
  if (message.header?.msg_type === 'status' && message.content?.execution_state === 'idle') {
    finishJupyterExecution(kernel, message.parent_header?.msg_id);
  }
}
async function connectDssKernel(notebook) {
  if (!projectContext.key) await loadProjectContext();
  if (!projectContext.key) throw new Error('The current DSS project is not available. Refresh the webapp and try again.');
  if (dss.kernel?.notebookId === notebook.id && dss.kernel.socket.readyState === WebSocket.OPEN) return dss.kernel;
  if (dss.kernel?.socket) dss.kernel.socket.close();
  await flushDssSave(notebook);
  setKernelStatus('Starting…', 'starting');
  const kernelName = notebookKernelName(notebook);
  let session;
  try {
    session = await jupyterRequest('api/sessions', {
      method: 'POST', body: JSON.stringify({
        path: `${projectContext.key}/${notebook.name}.ipynb`, type: 'notebook', name: '',
        kernel: { id: null, name: kernelName },
      }),
    });
  } catch (error) {
    throw new Error(`DSS could not start the \"${kernelName}\" kernel: ${error.message}`);
  }
  if (!session.kernel?.id) throw new Error('DSS started a session without a kernel.');
  const sessionId = crypto.randomUUID();
  const socket = new WebSocket(jupyterClient.socketUrl(session.kernel.id, sessionId));
  const kernel = { notebookId: notebook.id, sessionId, dssSessionId: session.id, kernelId: session.kernel.id, socket, pending: new Map() };
  dss.kernel = kernel;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out while connecting to the DSS kernel.')), 20000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Could not connect to the DSS kernel WebSocket.')); }, { once: true });
  });
  socket.addEventListener('message', handleJupyterMessage);
  socket.addEventListener('close', () => { if (dss.kernel === kernel) { dss.kernel = null; setKernelStatus('Disconnected', 'error'); } });
  await configureKernelDisplay(notebook, kernel);
  setKernelStatus('Connected', 'connected');
  return kernel;
}
async function configureKernelDisplay(notebook, kernel) {
  if (kernel.displayConfigured) return;
  kernel.displayConfigured = true;
  try {
    await executeInDssKernel(notebook, "try:\n    from IPython import get_ipython\n    get_ipython().run_line_magic('matplotlib', 'inline')\nexcept Exception:\n    pass", null, { silent: true, timeout: 8000 });
  } catch (error) {
    // The standard MIME renderer still supports Plotly, Vega, and images when
    // Matplotlib is unavailable in the selected code environment.
    console.warn('Could not configure Matplotlib inline output.', error);
  }
}
async function executeInDssKernel(notebook, source, onOutput, options = {}) {
  const kernel = await connectDssKernel(notebook);
  const message = makeJupyterMessage('execute_request', {
    code: source, silent: Boolean(options.silent), store_history: !options.silent, user_expressions: {}, allow_stdin: false, stop_on_error: true,
  }, kernel.sessionId);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      kernel.pending.delete(message.header.msg_id);
      reject(new Error(`Cell execution timed out after ${(options.timeout || 90000) / 1000} seconds.`));
    }, options.timeout || 90000);
    kernel.pending.set(message.header.msg_id, { outputs: [], executionCount: null, resolve, reject, timeout, onOutput });
    setKernelStatus('Running…', 'busy');
    kernel.socket.send(JSON.stringify({ ...message, channel: 'shell' }));
  });
}
async function inspectInDssKernel(notebook, code, cursorPos) {
  // Keep hover passive: only inspect an already-running notebook kernel.
  const kernel = dss.kernel;
  if (!kernel || kernel.notebookId !== notebook.id || kernel.socket.readyState !== WebSocket.OPEN) return '';
  const message = makeJupyterMessage('inspect_request', { code, cursor_pos: cursorPos, detail_level: 0 }, kernel.sessionId);
  return new Promise(resolve => {
    const timeout = setTimeout(() => { kernel.pending.delete(message.header.msg_id); resolve(''); }, 2500);
    kernel.pending.set(message.header.msg_id, { kind: 'inspect', resolve, timeout });
    kernel.socket.send(JSON.stringify({ ...message, channel: 'shell' }));
  });
}
async function completeInDssKernel(notebook, code, cursorPos) {
  const kernel = dss.kernel;
  if (!kernel || kernel.notebookId !== notebook.id || kernel.socket.readyState !== WebSocket.OPEN) return { matches: [] };
  const message = makeJupyterMessage('complete_request', { code, cursor_pos: cursorPos }, kernel.sessionId);
  return new Promise(resolve => {
    const timeout = setTimeout(() => { kernel.pending.delete(message.header.msg_id); resolve({ matches: [] }); }, 1400);
    kernel.pending.set(message.header.msg_id, { kind: 'complete', resolve, timeout });
    kernel.socket.send(JSON.stringify({ ...message, channel: 'shell' }));
  });
}
async function interruptDssExecution() {
  if (!dss.kernel?.kernelId) return;
  setKernelStatus('Interrupting…', 'busy');
  await jupyterRequest(`api/kernels/${encodeURIComponent(dss.kernel.kernelId)}/interrupt`, { method: 'POST', body: '{}' });
  onInterrupted();
}
  return { connect: connectDssKernel, execute: executeInDssKernel, inspect: inspectInDssKernel, complete: completeInDssKernel, interrupt: interruptDssExecution };
}
