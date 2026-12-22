/** Extract IPython and Python file frames while retaining the original traceback elsewhere.
 * @param {string[]} traceback Jupyter traceback blocks. @returns {object[]} Ordered frames.
 */
export function tracebackFrames(traceback = []) {
  const clean = traceback.join('\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  const frames = [];
  for (const line of clean.split('\n')) {
    const cell = /^\s*Cell In\[(\d+)\], line (\d+)(.*)$/.exec(line);
    const old = /^\s*File [<"]?<?ipython-input-(\d+)[^,>"]*[>"]*, line (\d+)(.*)$/.exec(line);
    const match = cell || old;
    if (match) {
      frames.push({order:Number(match[1]),line:Number(match[2]),label:'Cell In['+match[1]+']'+match[3]});
      continue;
    }
    const file = /^\s*File (.+?), line (\d+)(.*)$/.exec(line) || /^\s*File (.+?):(\d+)(.*)$/.exec(line);
    if (file) frames.push({line:Number(file[2]),label:file[1]+file[3]});
  }
  return frames;
}

const guidance = {
  KeyError:'Check the key or column spelling and inspect the object’s current schema.',
  NameError:'Check the name’s definition and whether its cell ran in this kernel.',
  ModuleNotFoundError:'Check the selected Python environment and its installed packages.',
  ImportError:'Check the package version and import path in the selected Python environment.',
  MemoryError:'Reduce the row or column count, or process the dataset in chunks.',
  SyntaxError:'Check the reported line and the preceding line for incomplete syntax.',
};

/** Present traceback frames and explicit source links.
 * @param {object} error Jupyter error output. @param {Function} locate Resolve a notebook frame.
 * @param {Function} jump Navigate to a source position. @returns {void} Opens the debugger.
 */
export function showDebug(error, locate, jump) {
  const dialog = document.querySelector('#debug-dialog');
  dialog.querySelector('h2').textContent = error.ename || 'Execution error';
  dialog.querySelector('.debug-message').textContent = error.evalue || '';
  dialog.querySelector('.debug-hint').textContent = guidance[error.ename] || '';
  const list = dialog.querySelector('ol');
  list.replaceChildren();
  for (const frame of tracebackFrames(error.traceback)) {
    const li = document.createElement('li');
    const target = locate(frame);
    const label = frame.label + ' · line ' + frame.line;
    if (target) {
      const button = document.createElement('button');
      button.className = 'button';
      button.textContent = label;
      button.onclick = () => { dialog.close(); jump(target,frame.line,1); };
      li.append(button);
    } else li.textContent = label;
    list.append(li);
  }
  dialog.querySelector('.debug-empty').hidden = Boolean(list.children.length);
  dialog.querySelector('pre').textContent = (error.traceback || []).join('\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  dialog.showModal();
}
