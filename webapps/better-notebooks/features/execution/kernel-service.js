import { SessionRegistry } from '../../modules/session-registry.js';

const labels = {
  idle:'Connected', starting:'Starting…', busy:'Running…', unknown:'Result not confirmed',
  missing:'Kernel stopped · reconnecting…', disconnected:'Disconnected', interrupting:'Interrupting…',
};

/** Bridge the editor and clean runs to the DSS Jupyter session lifecycle.
 * @param {object} options Notebook state, transport and UI callbacks.
 * @returns {object} Session and execution commands.
 */
export function createKernelService({dss,projectContext,loadProjectContext,flushDssSave,setKernelStatus,
  jupyterClient,dssRequest,activeNotebook = () => null,onAutomaticRestart = () => {}}) {
  const request = (...args) => jupyterClient.request(...args);
  const registry = new SessionRegistry({
    request,socketFactory:url => new WebSocket(url),socketUrl:jupyterClient.socketUrl,
    onState(notebook,state) {
      if (notebook !== activeNotebook()) return;
      select(notebook);
      setKernelStatus(labels[state] || state,state === 'idle' ? 'connected' : state);
      globalThis.document?.querySelector('#reconnect-kernel')?.classList.toggle('hidden',!['unknown','disconnected'].includes(state));
    },
    onAutomaticRestart,
    onReconnectError(notebook,error) {
      if (notebook !== activeNotebook()) return;
      setKernelStatus(error.message,'error');
    },
  });
  const cleanRuns = new WeakMap();

  /** Select the session attached to a notebook. @param {object} notebook Notebook.
   * @returns {void} Updates the editor's live kernel reference.
   */
  function select(notebook) {
    const session = registry.sessions.get(notebook);
    if (session) session.notebookId = notebook.id;
    dss.kernel = session?.socket?.readyState === 1 ? session : null;
  }

  /** Connect through a native notebook session. @param {object} notebook Notebook.
   * @param {boolean} restart Replace the existing session. @returns {Promise<object>} Ready session.
   */
  async function connectDssKernel(notebook,restart = false) {
    if (!projectContext.key) await loadProjectContext();
    if (!projectContext.key) throw new Error('DSS project context unavailable.');
    await flushDssSave(notebook);
    const name = dss.runtimes.find(item => item.id === notebook.runtimeId)?.kernelSpec?.name ||
      notebook.dssContent?.metadata?.kernelspec?.name || 'python3';
    const path = projectContext.key + '/' + notebook.name + '.ipynb';
    const session = await (restart ? registry.replace(notebook,path,name) : registry.connect(notebook,path,name));
    session.notebookId = notebook.id;
    if (notebook === activeNotebook()) select(notebook);
    return session;
  }

  /** Start verification with disposable DSS launch context. @param {object} notebook Source notebook.
   * @returns {Promise<object>} Fresh session from a temporary notebook.
   */
  async function startVerification(notebook) {
    if (!projectContext.key) await loadProjectContext();
    const name = 'Verification ' + crypto.randomUUID();
    const temporary = {id:name,name,runtimeId:notebook.runtimeId || 'dss_builtin'};
    const path = projectContext.key + '/' + name + '.ipynb';
    const kernelspec = dss.runtimes.find(item => item.id === temporary.runtimeId)?.kernelSpec?.name || 'python3';
    await dssRequest('notebooks',{method:'POST',body:JSON.stringify({name,runtimeId:temporary.runtimeId})});
    try {
      const session = await registry.replace(temporary,path,kernelspec);
      cleanRuns.set(session,{temporary,notebook});
      return session;
    } catch (error) {
      try { await dssRequest('notebooks/' + encodeURIComponent(name),{method:'DELETE'}); }
      catch (cleanup) { error.message += ' Temporary notebook cleanup failed: ' + cleanup.message; }
      throw error;
    }
  }

  /** Remove a verification session and its notebook. @param {object} session Verification session.
   * @returns {Promise<void>} Confirms cleanup.
   */
  async function stopVerification(session) {
    const run = cleanRuns.get(session);
    if (!run) throw new Error('Unknown verification session.');
    run.shutdown ||= (async () => {
      registry.invalidate(run.temporary);
      try { await request('api/sessions/' + encodeURIComponent(session.dssSessionId),{method:'DELETE'}); }
      finally { await dssRequest('notebooks/' + encodeURIComponent(run.temporary.name),{method:'DELETE'}); }
    })();
    await run.shutdown;
  }

  /** Execute source or a silent user expression. @param {object} notebook Notebook.
   * @param {string} source Python code. @param {Function|null} onOutput Output listener.
   * @param {object} options Execution options. @returns {Promise<object>} Correlated result.
   */
  async function executeInDssKernel(notebook,source,onOutput,options = {}) {
    const session = options.session || await connectDssKernel(notebook);
    if (session.notebook !== notebook && cleanRuns.get(session)?.notebook !== notebook) throw new Error('Kernel session changed.');
    return registry.execute(session,source,onOutput,options);
  }

  /** Issue a passive kernel request. @param {object} notebook Notebook. @param {string} kind Request kind.
   * @param {string} code Python source. @param {number} pos Cursor. @returns {Promise<object|string>} Kernel response.
   */
  async function passive(notebook,kind,code,pos) {
    const session = registry.sessions.get(notebook);
    if (session?.state !== 'idle') return kind === 'complete' ? {matches:[]} : '';
    return registry.send(session,kind + '_request',{code,cursor_pos:pos,detail_level:0},kind,2500);
  }

  return {
    connect:connectDssKernel, execute:executeInDssKernel, select,startVerification,stopVerification,
    restart:notebook => connectDssKernel(notebook,true),
    reconnect:notebook => {
      const session = registry.sessions.get(notebook);
      return session ? registry.reconnect(session,true) : connectDssKernel(notebook);
    },
    invalidate:notebook => { registry.invalidate(notebook); if (notebook === activeNotebook()) select(notebook); },
    inspect:(notebook,code,pos) => passive(notebook,'inspect',code,pos),
    complete:(notebook,code,pos) => passive(notebook,'complete',code,pos),
    interrupt:() => registry.interrupt(activeNotebook()),
  };
}
