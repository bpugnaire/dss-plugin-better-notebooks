/** Pointer-based cell movement and drag scrolling. */
export function createDragController({ cellsEl, state, getCell, escapeHTML, moveCellsToIndex }) {
  const dragScroll = { frame: 0, pointerY: null, container: null };
  const pointerDrag = { active: false, candidate: null, preview: null, dropIndex: null };
function scrollableDragContainer(start) {
  let node = start instanceof Element ? start : cellsEl;
  while (node && node !== document.body && node !== document.documentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (/(auto|scroll)/.test(overflowY) && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}
function stopDragAutoScroll() {
  if (dragScroll.frame) cancelAnimationFrame(dragScroll.frame);
  dragScroll.frame = 0; dragScroll.pointerY = null; dragScroll.container = null;
}
function runDragAutoScroll() {
  if (!state.dragIds.length || dragScroll.pointerY == null) { stopDragAutoScroll(); return; }
  const container = dragScroll.container || document.scrollingElement || document.documentElement;
  const isDocument = container === document.body || container === document.documentElement || container === document.scrollingElement;
  const bounds = isDocument ? { top: 0, bottom: window.innerHeight } : container.getBoundingClientRect();
  const edge = Math.min(120, Math.max(72, (bounds.bottom - bounds.top) * .12));
  const topDistance = dragScroll.pointerY - bounds.top;
  const bottomDistance = bounds.bottom - dragScroll.pointerY;
  let speed = 0;
  if (topDistance < edge) speed = -Math.ceil(4 + 24 * (1 - Math.max(0, topDistance) / edge));
  else if (bottomDistance < edge) speed = Math.ceil(4 + 24 * (1 - Math.max(0, bottomDistance) / edge));
  if (speed) {
    if (isDocument) window.scrollBy(0, speed);
    else container.scrollTop += speed;
  }
  dragScroll.frame = requestAnimationFrame(runDragAutoScroll);
}
function updateDragAutoScroll(event) {
  if (!state.dragIds.length) return;
  dragScroll.pointerY = event.clientY;
  dragScroll.container = scrollableDragContainer(event.target);
  if (!dragScroll.frame) dragScroll.frame = requestAnimationFrame(runDragAutoScroll);
}
function clearPointerDrag() {
  pointerDrag.preview?.remove(); pointerDrag.preview = null;
  pointerDrag.active = false; pointerDrag.candidate = null; pointerDrag.dropIndex = null;
  stopDragAutoScroll(); state.dragId = null; state.dragIds = [];
  document.querySelectorAll('.cell.dragging, .cell.drop-target, .cell-insert-gap.drop-target').forEach(node => node.classList.remove('dragging', 'drop-target', 'drop-after'));
}
function setPointerDropTarget(index) {
  pointerDrag.dropIndex = Number.isFinite(index) ? index : null;
  document.querySelectorAll('.cell.drop-target, .cell-insert-gap.drop-target').forEach(node => node.classList.remove('drop-target', 'drop-after'));
  if (pointerDrag.dropIndex == null) return;
  document.querySelector(`.cell-insert-gap[data-drop-index="${pointerDrag.dropIndex}"]`)?.classList.add('drop-target');
}
function beginPointerDrag(event) {
  const handle = event.target.closest('.drag-handle'); const cell = handle?.closest('.cell');
  if (!cell || event.button !== 0) return;
  event.preventDefault();
  const bounds = cell.getBoundingClientRect();
  pointerDrag.candidate = { id: cell.dataset.id, x: event.clientX, y: event.clientY, offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top, pointerId: event.pointerId, cell };
  handle.setPointerCapture?.(event.pointerId);
  activatePointerDrag(event);
  updatePointerDrag(event);
}
function activatePointerDrag(event) {
  const candidate = pointerDrag.candidate; if (!candidate || pointerDrag.active) return;
  pointerDrag.active = true;
  state.dragId = candidate.id; state.dragIds = state.selected.has(candidate.id) ? [...state.selected] : [candidate.id];
  state.dragIds.forEach(id => document.querySelector(`[data-id="${id}"]`)?.classList.add('dragging'));
  // Cloning a mounted CodeMirror tree makes the first drag frame expensive.
  // Keep the source cell visible and use a deliberately small, cheap preview.
  const source = getCell(candidate.id)?.source?.trim().split('\n')[0] || 'Empty cell';
  const preview = document.createElement('div'); preview.className = 'cell-drag-preview';
  preview.innerHTML = `<span>Moving ${state.dragIds.length > 1 ? `${state.dragIds.length} cells` : 'cell'}</span><strong>${escapeHTML(source.slice(0, 72))}</strong>`;
  preview.style.width = `${Math.min(candidate.cell.getBoundingClientRect().width, 360)}px`; document.body.appendChild(preview); pointerDrag.preview = preview;
  dragScroll.container = scrollableDragContainer(candidate.cell);
}
function updatePointerDrag(event) {
  const candidate = pointerDrag.candidate; if (!candidate || event.pointerId !== candidate.pointerId) return;
  activatePointerDrag(event); if (!pointerDrag.active) return;
  pointerDrag.preview.style.left = `${event.clientX - candidate.offsetX}px`; pointerDrag.preview.style.top = `${event.clientY - candidate.offsetY}px`;
  updateDragAutoScroll(event);
  const target = document.elementFromPoint(event.clientX, event.clientY);
  const gap = target?.closest?.('.cell-insert-gap[data-drop-index]');
  if (gap) { setPointerDropTarget(Number(gap.dataset.dropIndex)); return; }
  setPointerDropTarget(null);
}
function finishPointerDrag(event) {
  const candidate = pointerDrag.candidate; if (!candidate || event.pointerId !== candidate.pointerId) return;
  const dropIndex = pointerDrag.dropIndex; const ids = [...state.dragIds]; const active = pointerDrag.active;
  clearPointerDrag();
  if (active && dropIndex != null) moveCellsToIndex(ids, dropIndex);
}
function bindEvents() {
cellsEl.addEventListener('pointerdown', beginPointerDrag);
document.addEventListener('pointermove', updatePointerDrag);
document.addEventListener('pointerup', finishPointerDrag);
document.addEventListener('pointercancel', clearPointerDrag);

}
  return { bindEvents, clear: clearPointerDrag };
}
