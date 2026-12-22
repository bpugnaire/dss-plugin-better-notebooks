import {compareRuns,historyFor} from '../../domain/reproducibility.js';
import {inspectionResult} from './inspection.js';
import {validationExpression,validationLabel} from './validation.js';
import {sqlSource} from '../../modules/notebook-export.js';

/** Build a compact identity for a source revision. @param {string} source Source.
 * @returns {Promise<string>} Source fingerprint.
 */
async function sourceKey(source) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(source));
  return [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2,'0')).join('');
}

/** Evaluate configured data checks. @param {object} options Notebook, kernel and service.
 * @param {object[]} checks Selected rules. @param {Function} stopped Cancellation check.
 * @returns {Promise<object[]>} Check status and aggregate values.
 */
export async function evaluateChecks({notebook,kernel,service},checks,stopped = () => false) {
  const rows = [];
  for (const check of checks) {
    if (stopped()) break;
    const step = {id:'check:' + check.id,label:validationLabel(check),
      sourceKey:await sourceKey(JSON.stringify(check)),status:'error'};
    if (stopped()) break;
    const started = performance.now();
    try {
      const reply = await service.execute(notebook,'',null,{
        silent:true,session:kernel,timeout:60000,
        expressions:{inspector:validationExpression(check)},
      });
      const result = inspectionResult(reply);
      step.status = result.passed ? 'passed' : 'failed';
      step.observed = result.observed;
    } catch (error) { step.error = String(error.message).slice(0,320); }
    step.ms = Math.round(performance.now()-started);
    rows.push(step);
  }
  return rows;
}

/** Bind clean-kernel runs and report comparison. @param {object} options Notebook execution and save callbacks.
 * @returns {object} Dialog commands and busy state.
 */
export function createVerification({activeNotebook,connection,service,persist,isBusy}) {
  const dialog = document.querySelector('#verification-dialog');
  const status = dialog.querySelector('[role=status]');
  const start = dialog.querySelector('#verify-start'), stop = dialog.querySelector('#verify-stop');
  const close = dialog.querySelector('#verify-close');
  dialog.addEventListener('cancel',event => { if (task) event.preventDefault(); });
  const baseline = dialog.querySelector('#verify-baseline'), recent = dialog.querySelector('#verify-recent');
  let owner, task;

  /** Display the selected report or side-by-side comparison. @returns {void} Updates report table. */
  function report() {
    const runs = historyFor(owner).runs;
    const before = runs.find(run => run.id === baseline.value);
    const after = runs.find(run => run.id === recent.value);
    const summary = dialog.querySelector('#verify-summary');
    const body = dialog.querySelector('tbody');
    body.replaceChildren();
    const describe = run => run.status + ' · ' + (run.ms / 1000).toFixed(2) + ' s · ' + run.runtime + (run.connection ? ' · SQL ' + run.connection : '') +
      (run.error ? ' · ' + run.error : '');
    summary.textContent = after ? [before && 'Baseline ' + describe(before),'Selected ' + describe(after)].filter(Boolean).join('\n') : 'No verification runs yet.';
    if (!after) return;
    for (const row of compareRuns(before || {steps:[]},after)) {
      const tr = body.insertRow();
      const label = row.current?.label || row.old.label;
      const describeStep = step => step ? [step.status,step.ms + ' ms',
        step.observed == null ? '' : 'observed ' + step.observed,step.error].filter(Boolean).join(' · ') : '—';
      const delta = row.old && row.current
        ? [((row.current.ms-row.old.ms)>=0?'+':'')+(row.current.ms-row.old.ms)+' ms',
          row.old.observed != null && row.current.observed != null && !row.changed
            ? 'observed Δ ' + (row.current.observed-row.old.observed) : '',
          row.changed ? 'Source changed' : ''].filter(Boolean).join(' · ') : '—';
      for (const value of [label,describeStep(row.old),describeStep(row.current),delta]) tr.insertCell().textContent = value;
    }
  }

  /** Refresh selectors after a run. @returns {void} Defaults to the two latest runs. */
  function populate() {
    const runs = historyFor(owner).runs;
    const option = run => new Option(new Date(run.date).toLocaleString() + ' · ' + run.status,run.id);
    baseline.replaceChildren(new Option('No baseline',''),...runs.map(option));
    recent.replaceChildren(...runs.map(option));
    baseline.value = runs[1]?.id || '';
    report();
  }

  start.onclick = async () => {
    if (task || owner !== activeNotebook()) return;
    if (isBusy()) { status.textContent = 'Wait for interactive execution to finish.'; return; }
    const notebook = owner;
    const selectedConnection = connection();
    const cells = notebook.cells.flatMap((cell,index) => ['python','sql'].includes(cell.type) && cell.source.trim()
      ? [{id:'cell:'+cell.id,label:'Cell ' + (index+1) + ' · ' + cell.type,source:cell.source,type:cell.type}] : []);
    if (!cells.length) { status.textContent = 'Add a Python or SQL cell to verify.'; return; }
    if (cells.some(cell => cell.type === 'sql') && !selectedConnection) {
      status.textContent = 'Select a SQL connection before verifying.';
      return;
    }
    if (!window.confirm('Run ' + cells.length + ' cells in a separate kernel? Python and SQL can still write to external systems.')) return;
    const checks = historyFor(notebook).checks;
    const current = task = {cancelled:false,kernel:null};
    const result = {id:crypto.randomUUID(),date:Date.now(),runtime:notebook.runtimeId || 'DSS built-in',
      connection:cells.some(cell => cell.type === 'sql') ? selectedConnection : '',status:'passed',steps:[]};
    const began = performance.now();
    start.disabled = close.disabled = true;
    stop.disabled = false;
    status.textContent = 'Starting a fresh kernel…';
    try {
      current.kernel = await service.startVerification(notebook);
      for (const cell of cells) {
        if (current.cancelled) break;
        status.textContent = 'Running ' + cell.label;
        const code = cell.type === 'sql' ? sqlSource(cell.source,selectedConnection) : cell.source;
        const step = {id:cell.id,label:cell.label,sourceKey:await sourceKey(code),status:'passed'};
        if (current.cancelled) break;
        const time = performance.now();
        try {
          const reply = await service.execute(notebook,code,null,{session:current.kernel,discardOutput:true});
          const error = reply.outputs.find(output => output.output_type === 'error');
          if (error) {
            step.status = 'failed';
            step.error = String(error.ename + ' · ' + error.evalue).slice(0,320);
          }
        } catch (error) { step.status = 'error'; step.error = String(error.message).slice(0,320); }
        step.ms = Math.round(performance.now()-time);
        result.steps.push(step);
        if (step.status !== 'passed') { result.status = step.status; break; }
      }
      if (!current.cancelled && result.status === 'passed' && checks.length) {
        status.textContent = 'Running data validation checks…';
        result.steps.push(...await evaluateChecks({notebook,kernel:current.kernel,service},checks,() => current.cancelled));
        if (result.steps.some(step => step.status !== 'passed')) result.status = 'failed';
      }
    } catch (error) {
      result.status = 'error';
      result.error = String(error.message).slice(0,320);
    } finally {
      result.ms = Math.round(performance.now()-began);
      if (current.cancelled) result.status = 'cancelled';
      stop.disabled = true;
      if (current.kernel) {
        try { await service.stopVerification(current.kernel); }
        catch (error) {
          result.status = 'error';
          result.error = 'Could not confirm kernel shutdown. ' + String(error.message).slice(0,240);
        }
      }
      status.textContent = 'Saving verification report…';
      const history = historyFor(notebook);
      history.runs = [result,...history.runs].slice(0,10);
      while (history.runs.length > 1 && JSON.stringify(history.runs).length > 1000000) history.runs.pop();
      try {
        await persist(notebook,history);
        status.textContent = 'Verification ' + result.status + '. Report saved to DSS.';
      } catch (error) { status.textContent = 'Report kept in this tab. ' + error.message; }
      task = null;
      start.disabled = close.disabled = false;
      if (owner === notebook) populate();
    }
  };
  stop.onclick = () => {
    if (!task) return;
    task.cancelled = true;
    stop.disabled = true;
    status.textContent = 'Stopping verification…';
    if (task.kernel) service.stopVerification(task.kernel).catch(() => {});
  };
  baseline.onchange = recent.onchange = report;
  return {
    open() {
      if (dialog.open || !activeNotebook()) return;
      if (!task) { owner = activeNotebook(); status.textContent = ''; populate(); }
      dialog.showModal();
    },
  };
}
