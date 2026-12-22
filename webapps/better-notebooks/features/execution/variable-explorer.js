import { previewFramePython } from './frame-python.js';
import { inspectionExpression, inspectionResult } from './inspection.js';

/** Bind the right panel to the current notebook's live Python session.
 * @param {object} options DSS state, active notebook accessor and kernel service.
 * @returns {object} Refresh and session lifecycle hooks.
 */
export function createVariableExplorer({ dss, activeNotebook, kernelService, insertPython, openValidation }) {
  /** Look up a control. @param {string} id DOM identifier. @returns {HTMLElement} Control. */
  const byId = id => document.getElementById(id);
  const panel = byId('variable-pane');
  const status = byId('variable-status');
  const list = byId('variable-list');
  const dialog = byId('live-frame');
  const table = byId('frame-table');
  const query = byId('frame-query');
  const profile = byId('frame-profile');
  const full = byId('frame-full'), copy = byId('frame-copy');
  let positions = [], pageInfo = '';
  const info = byId('frame-info');
  let generation = 0, owner, session, variables = [], page, name, sort = -1, direction = 1;

  /** Forget snapshots on disconnect or notebook change. @returns {void} Clears views. */
  function reset() {
    generation++;
    session = null;
    variables = [];
    page = null;
    list.replaceChildren();
    table.replaceChildren();
    byId('view-python').close();
    dialog.close();
    status.textContent = 'Run a Python cell to inspect this notebook’s variables.';
  }

  /** Render only text from the kernel. @returns {void} Updates the filtered list. */
  function renderList() {
    const term = byId('variable-search').value.toLowerCase();
    list.replaceChildren();
    for (const item of variables) {
      if (!(item.name + ' ' + item.type).toLowerCase().includes(term)) continue;
      const row = document.createElement(item.frame ? 'button' : 'div');
      row.append(document.createElement('code'), document.createElement('span'));
      row.firstChild.textContent = item.name;
      row.lastChild.textContent = item.type + (item.frame ? ' ›' : '');
      const detail = document.createElement('small');
      detail.textContent = [item.detail, item.bytes != null ? item.bytes.toLocaleString() + ' B' : ''].filter(Boolean).join(' · ');
      if (detail.textContent) row.append(detail);
      if (item.frame) row.onclick = () => {
        name = item.name;
        byId('frame-name').textContent = name;
        profile.setAttribute('aria-pressed', 'false');
        dialog.showModal();
        inspect(name);
      };
      list.append(row);
    }
    if (!list.childElementCount && term) list.textContent = 'No matching variables.';
  }

  /** Sort and filter only the returned preview. @returns {void} Rebuilds the table. */
  function renderPage() {
    table.replaceChildren();
    copy.disabled = true;
    if (!page) return;
    const profiling = profile.getAttribute('aria-pressed') === 'true';
    query.disabled = profiling;
    const header = table.createTHead().insertRow();
    const body = table.createTBody();
    const titles = profiling ? ['Column', 'Type', 'Missing on page', 'Present on page'] : ['Index', ...page.columns];
    titles.forEach((title, index) => {
      const th = document.createElement('th');
      header.append(th);
      if (profiling) { th.textContent = title; return; }
      const button = document.createElement('button');
      button.textContent = (title ?? 'null') + (sort === index ? direction === 1 ? ' ↑' : ' ↓' : '');
      button.onclick = () => { direction = sort === index ? -direction : 1; sort = index; renderPage(); };
      th.append(button);
      if (index) {
        const type = document.createElement('small');
        type.textContent = page.types[index - 1];
        th.append(type);
      }
    });
    const term = query.value.toLowerCase();
    let rows = page.rows.filter(row => row.some(value => String(value).toLowerCase().includes(term)));
    if (profiling) rows = page.columns.map((column,i) => {
      const missing = page.rows.filter(row => row[i+1] == null).length;
      return [column, page.types[i], missing, page.rows.length - missing];
    });
    else if (sort >= 0) rows.sort((a,b) => {
      const first = a[sort], second = b[sort];
      if (first == null || second == null) return Number(first == null) - Number(second == null);
      const dtype = page.types[sort - 1] || '';
      if (/^u?int/i.test(dtype) && /^-?\d+$/.test(first) && /^-?\d+$/.test(second)) return direction * (BigInt(first) < BigInt(second) ? -1 : BigInt(first) > BigInt(second) ? 1 : 0);
      if (/^float/i.test(dtype)) return direction * (Number(first) - Number(second));
      return direction * String(first).localeCompare(String(second), undefined, { numeric:true });
    });
    positions = profiling ? [] : rows.map(row => page.start + page.rows.indexOf(row));
    copy.disabled = profiling || !page.columns.length;
    for (const values of rows) {
      const tr = body.insertRow();
      for (const value of values) {
        const td = tr.insertCell();
        td.textContent = value ?? 'null';
        if (value == null) td.className = 'missing';
      }
    }
    if (!rows.length) body.insertRow().insertCell().textContent = 'No matching rows';
  }

  /** Toggle the page controls while the kernel scans whole columns.
   * @param {boolean} active Full profile is visible. @returns {void} Updates dialog controls.
   */
  function showFull(active) {
    dialog.classList.toggle('full-profile', active);
    full.setAttribute('aria-pressed',String(active));
    full.textContent = active ? 'Back to data' : 'Full profile';
    query.hidden = profile.hidden = copy.hidden = active;
  }

  /** Scan all rows in small column batches. Closing the profile stops subsequent batches.
   * @returns {Promise<void>} Displays summaries without transferring raw columns.
   */
  async function fullProfile() {
    const ticket = ++generation;
    if (dialog.classList.contains('full-profile')) {
      showFull(false);
      info.textContent = pageInfo;
      renderPage();
      return;
    }
    const notebook = activeNotebook(), kernel = dss.kernel;
    if (!page || !kernel || kernel !== session || notebook !== owner) return;
    showFull(true);
    table.replaceChildren();
    const header = table.createTHead().insertRow(), body = table.createTBody();
    for (const title of ['#','Column','Type','Present','Missing','Missing %','Distinct','Min','Max','Mean','Median']) {
      const th = document.createElement('th');
      th.textContent = title;
      header.append(th);
    }
    const [rows,cols] = page.size;
    let identity = page.identity;
    try {
      for (let left = 0; left < cols; left += 16) {
        info.textContent = 'Scanning ' + rows.toLocaleString() + ' rows · ' + left + ' of ' + cols + ' columns done';
        const reply = await kernelService.execute(notebook,'',null,{
          silent:true, session:kernel, timeout:120000,
          expressions:{inspector:inspectionExpression(name,0,left,true)},
        });
        if (generation !== ticket || session !== dss.kernel || notebook !== activeNotebook() || !dialog.open) return;
        const batch = inspectionResult(reply);
        identity ??= batch.identity;
        if (batch.identity !== identity || rows !== batch.size[0] || cols !== batch.size[1] ||
            batch.profile?.length !== Math.min(cols-left,16)) throw new Error('DataFrame changed. Reopen the inspector.');
        for (const record of batch.profile) {
          const tr = body.insertRow();
          for (const value of record) tr.insertCell().textContent = value ?? 'N/A';
        }
      }
      info.textContent = 'All ' + rows.toLocaleString() + ' rows · ' + cols + ' columns · N/A means unavailable';
    } catch (error) {
      if (ticket === generation) {
        body.replaceChildren();
        info.textContent = 'Profile incomplete. ' + error.message;
      }
    }
  }

  /** Request a read-only snapshot without starting a kernel or recording history.
   * @param {string|null} target Selected frame, or null for variables.
   * @param {number} start First row. @param {number} left First column.
   * @returns {Promise<void>} Commits only the latest matching reply.
   */
  async function inspect(target = null, start = 0, left = 0) {
    const notebook = activeNotebook();
    const kernel = dss.kernel;
    if (!kernel || kernel.notebookId !== notebook?.id || kernel.socket.readyState !== WebSocket.OPEN) return reset();
    session = kernel;
    const ticket = ++generation;
    const label = target === null ? status : info;
    label.textContent = 'Inspecting…';
    if (target !== null) {
      showFull(false);
      copy.disabled = full.disabled = true;
      byId('row-range').textContent = '';
      byId('column-range').textContent = '';
      page = null;
      table.replaceChildren();
      for (const btn of dialog.querySelectorAll('footer button')) btn.disabled = true;
    }
    try {
      const result = await kernelService.execute(notebook, '', null, {
        silent: true, session: kernel, timeout: 15000,
        expressions: { inspector: inspectionExpression(target,start,left) },
      });
      if (ticket !== generation || kernel !== dss.kernel || notebook !== activeNotebook()) return;
      const data = inspectionResult(result);
      if (target === null) {
        variables = data.variables;
        status.textContent = data.more ? 'Showing the first 300 variables' : variables.length ? variables.length + ' in memory · Select a DataFrame to inspect' : 'No public variables yet.';
        renderList();
        return;
      }
      page = data;
      full.disabled = false;
      query.value = '';
      sort = -1;
      const [rows, cols] = page.size;
      info.textContent = rows.toLocaleString() + ' rows × ' + cols + ' columns' +
        (page.bytes == null ? '' : ' · ' + page.bytes.toLocaleString() + ' bytes (shallow, excluding index)');
      pageInfo = info.textContent;
      byId('row-range').textContent = rows ? 'Rows ' + (page.start+1) + '–' + (page.start+page.rows.length) : '0 rows';
      byId('column-range').textContent = cols ? 'Columns ' + (page.left+1) + '–' + (page.left+page.columns.length) : '0 columns';
      byId('prior-rows').disabled = !page.start;
      byId('next-rows').disabled = page.start + 25 >= rows;
      byId('prior-columns').disabled = !page.left;
      byId('next-columns').disabled = page.left + 12 >= cols;
      byId('frame-scroll').scrollTo(0,0);
      renderPage();
    } catch (error) {
      if (ticket !== generation) return;
      if (target === null) { variables = []; list.replaceChildren(); }
      label.textContent = error.message;
    }
  }

  /** Update the open view after execution. @returns {void} Starts a snapshot when visible. */
  function refresh() {
    if (panel.classList.contains('hidden') || !panel.getClientRects().length) return;
    if (dialog.open) inspect(name, page?.start, page?.left);
    else inspect();
  }

  /** Clear data whenever its session changes. @returns {void} Synchronizes the sidebar. */
  function sync() {
    if (owner !== activeNotebook() || session !== dss.kernel) {
      owner = activeNotebook();
      reset();
      refresh();
    }
  }

  /** Select a right-panel view. @param {boolean} live Show kernel variables.
   * @returns {void} Updates tab visibility.
   */
  function select(live) {
    panel.classList.toggle('hidden', !live);
    byId('dataset-pane').classList.toggle('hidden', live);
    byId('show-variables').setAttribute('aria-pressed', String(live));
    byId('show-datasets').setAttribute('aria-pressed', String(!live));
    if (live) refresh();
    else reset();
  }

  byId('show-variables').onclick = () => select(true);
  byId('show-datasets').onclick = () => select(false);
  byId('close-compact').onclick = () => byId('compact-variables').click();
  byId('compact-variables').onclick = event => {
    const open = panel.parentElement.classList.toggle('compact-open');
    event.currentTarget.setAttribute('aria-expanded', String(open));
    select(open);
  };
  byId('data-panel-toggle').addEventListener('click', () => {
    if (panel.closest('.app-shell').classList.contains('data-panel-collapsed')) reset();
    else refresh();
  });
  byId('refresh-variables').onclick = refresh;
  byId('variable-search').oninput = renderList;
  byId('close-frame').onclick = () => dialog.close();
  dialog.onclose = () => { generation++; page = null; table.replaceChildren(); refresh(); };
  full.onclick = fullProfile;
  byId('frame-checks').onclick = () => { if (page) openValidation(name); };
  copy.onclick = () => {
    if (!page || activeNotebook() !== owner) return;
    previewFramePython({name,page,term:query.value,sort,direction,positions}, source => {
      dialog.close();
      if (activeNotebook() === owner) insertPython(source);
    });
  };
  query.oninput = renderPage;
  profile.onclick = () => {
    profile.setAttribute('aria-pressed', String(profile.getAttribute('aria-pressed') !== 'true'));
    renderPage();
  };
  byId('prior-rows').onclick = () => inspect(name,page.start-25,page.left);
  byId('next-rows').onclick = () => inspect(name,page.start+25,page.left);
  byId('prior-columns').onclick = () => inspect(name,page.start,page.left-12);
  byId('next-columns').onclick = () => inspect(name,page.start,page.left+12);
  return { refresh, reset, sync };
}
