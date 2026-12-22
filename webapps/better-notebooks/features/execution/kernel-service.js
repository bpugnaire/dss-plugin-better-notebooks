import { jupyterMessage as makeJupyterMessage, jupyterOutput as parseJupyterOutput } from '../../modules/kernel-protocol.js';

/** Owns one notebook kernel session and all pending Jupyter messages.
 * @param {object} options Session state, project access and transport callbacks.
 * @returns {object} Execution, inspection and interruption commands.
 */
export function createKernelService({ dss, projectContext, loadProjectContext, flushDssSave, setKernelStatus, jupyterClient }) {
  const jupyterRequest = (...args) => jupyterClient.request(...args);
function notebookKernelName(notebook) {
  return dss.runtimes.find(runtime => runtime.id === notebook.runtimeId)?.kernelSpec?.name
    || notebook.dssContent?.metadata?.kernelspec?.name || 'python3';
}
/** Wait for both channels before committing results.
 * @param {object} kernel Owning session. @param {string} messageId Parent request.
 * @returns {void} Settles a completed execution.
 */
function finishJupyterExecution(kernel, messageId) {
  const request = kernel.pending.get(messageId);
  if (!request?.reply || !request.idle) return;
  clearTimeout(request.timeout);
  kernel.pending.delete(messageId);
  const { reply, outputs } = request;
  if (reply.status !== 'ok' && !outputs.some(item => item.output_type === 'error')) {
    outputs.push({output_type:'error', ename:reply.ename || 'ExecutionError',
      evalue:reply.evalue || reply.status || 'Unknown kernel status', traceback:reply.traceback || []});
  }
  if (dss.kernel === kernel && ![...kernel.pending.values()].some(item => item.expire)) setKernelStatus('Connected', 'connected');
  request.resolve({outputs, executionCount: reply.execution_count, expressions: reply.user_expressions});
}
/** Route only messages from the owning socket.
 * @param {object} kernel Source session. @param {MessageEvent} event WebSocket event.
 * @returns {void} Updates a pending request.
 */
function handleJupyterMessage(kernel, event) {
  let message;
  try { message = JSON.parse(event.data); } catch { return; }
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
  const output = request.discardOutput && message.header?.msg_type !== 'error' ? null : parseJupyterOutput(message);
  if (output) { request.outputs.push(output); request.onOutput?.(request.outputs); }
  if (message.header?.msg_type === 'execute_reply') request.reply = message.content;
  if (message.header?.msg_type === 'status' && message.content?.execution_state === 'idle') request.idle = true;
  if ((request.idle || request.reply) && !request.timeout) {
    // A long-running cell can run indefinitely. Bound only the wait for the other channel.
    request.timeout = setTimeout(request.expire, 10000);
  }
  finishJupyterExecution(kernel, message.parent_header.msg_id);
}
/** Connect the requested notebook. @param {object} notebook Notebook model.
 * @returns {Promise<object>} Live kernel session.
 */
async function connectDssKernel(notebook) {
  if (!projectContext.key) await loadProjectContext();
  if (!projectContext.key) throw new Error('The current DSS project is not available. Refresh the webapp and try again.');
  if (dss.kernel?.notebookId === notebook.id && dss.kernel.socket.readyState === WebSocket.OPEN) return dss.kernel;
  await flushDssSave(notebook);
  if (dss.kernel?.socket) dss.kernel.socket.close();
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
  const kernel = await openSocket(notebook,session.kernel.id,session.id);
  await configureKernelDisplay(notebook, kernel);
  setKernelStatus('Connected', 'connected');
  return kernel;
}
/** Connect a WebSocket to a kernel. @param {object} notebook Notebook.
 * @param {string} kernelId Kernel ID. @param {string|null} dssSessionId Session ID.
 * @param {boolean} isolated Separate from the editor. @returns {Promise<object>} Connected kernel.
 */
async function openSocket(notebook,kernelId,dssSessionId,isolated = false) {
  const sessionId = crypto.randomUUID();
  const socket = new WebSocket(jupyterClient.socketUrl(kernelId, sessionId));
  const kernel = { notebookId: notebook.id, sessionId, dssSessionId, kernelId, isolated, socket, pending: new Map() };
  if (!isolated) dss.kernel = kernel;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('Timed out while connecting to the DSS kernel.'));
    }, 20000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Could not connect to the DSS kernel WebSocket.')); }, { once: true });
    socket.addEventListener('close', () => { clearTimeout(timeout); reject(new Error('Kernel closed before connecting.')); }, { once: true });
  }).catch(error => {
    socket.close();
    if (dss.kernel === kernel) { dss.kernel = null; setKernelStatus('Disconnected', 'error'); }
    throw error;
  });
  socket.addEventListener('message', event => handleJupyterMessage(kernel, event));
  socket.addEventListener('close', () => {
    for (const request of kernel.pending.values()) {
      clearTimeout(request.timeout);
      if (request.reject) request.reject(new Error('Kernel disconnected. Code may still be running.'));
      else request.resolve(request.kind === 'inspect' ? '' : { matches: [] });
    }
    kernel.pending.clear();
    if (dss.kernel === kernel) { dss.kernel = null; setKernelStatus('Disconnected', 'error'); }
  });
  return kernel;
}

/** Start a fresh kernel using the notebook's runtime.
 * @param {object} notebook Notebook. @returns {Promise<object>} Dedicated verification kernel.
 */
async function startVerification(notebook) {
  if (!projectContext.key) await loadProjectContext();
  if (!projectContext.key) throw new Error('DSS project context unavailable.');
  const result = await jupyterRequest('api/kernels',{
    method:'POST',body:JSON.stringify({name:notebookKernelName(notebook),path:projectContext.key}),
  });
  if (!result.id) throw new Error('Jupyter did not confirm a new kernel.');
  try {
    if (result.name && result.name !== notebookKernelName(notebook)) throw new Error('Jupyter selected a different kernel.');
    return await openSocket(notebook,result.id,null,true);
  } catch (error) {
    await jupyterRequest('api/kernels/' + encodeURIComponent(result.id),{method:'DELETE'}).catch(cleanup => {
      throw new Error(error.message + ' Kernel cleanup failed: ' + cleanup.message);
    });
    throw error;
  }
}

/** Stop and release a verification kernel. @param {object} kernel Verification session.
 * @returns {Promise<void>} Confirms shutdown through Jupyter.
 */
async function stopVerification(kernel) {
  kernel.shutdown ||= jupyterRequest('api/kernels/' + encodeURIComponent(kernel.kernelId),{method:'DELETE'})
    .finally(() => kernel.socket.close());
  await kernel.shutdown;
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
/** Submit code or a passive expression to the selected session.
 * @param {object} notebook Owning notebook. @param {string} source Python code.
 * @param {Function|null} onOutput Stream listener. @param {object} options Execution settings.
 * @returns {Promise<object>} Reply and correlated outputs.
 */
async function executeInDssKernel(notebook, source, onOutput, options = {}) {
  const kernel = options.session || await connectDssKernel(notebook);
  if ((!kernel.isolated && kernel !== dss.kernel) || kernel.notebookId !== notebook.id || kernel.socket.readyState !== WebSocket.OPEN)
    throw new Error('Kernel session changed.');
  const message = makeJupyterMessage('execute_request', {
    code: source, silent: Boolean(options.silent), store_history: !options.silent, user_expressions: options.expressions || {}, allow_stdin: false, stop_on_error: true,
  }, kernel.sessionId);
  return new Promise((resolve, reject) => {
    const expire = () => {
      kernel.pending.delete(message.header.msg_id);
      if (!options.silent && dss.kernel === kernel) setKernelStatus('Completion unknown', 'error');
      reject(new Error('No completion confirmation. Code may still be running.'));
    };
    const timeout = options.timeout ? setTimeout(expire, options.timeout) : null;
    kernel.pending.set(message.header.msg_id, { outputs: [], resolve, reject, timeout, expire, onOutput, discardOutput:options.discardOutput });
    if (!options.silent && !kernel.isolated) setKernelStatus('Running…', 'busy');
    try { kernel.socket.send(JSON.stringify({ ...message, channel: 'shell' })); }
    catch (error) { clearTimeout(timeout); kernel.pending.delete(message.header.msg_id); reject(error); }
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
/** Request interruption without assuming the kernel stopped.
 * @returns {Promise<void>} Resolves after the interrupt request.
 */
async function interruptDssExecution() {
  if (!dss.kernel?.kernelId) return;
  setKernelStatus('Interrupting…', 'busy');
  await jupyterRequest(`api/kernels/${encodeURIComponent(dss.kernel.kernelId)}/interrupt`, { method: 'POST', body: '{}' });

}
  return { startVerification, stopVerification, connect: connectDssKernel, execute: executeInDssKernel, inspect: inspectInDssKernel, complete: completeInDssKernel, interrupt: interruptDssExecution };
}
