/** Sidebar and dataset panel controls with persisted widths. */
export function bindPanelLayout({ storageKey }) {
document.querySelector('#data-panel-toggle')?.addEventListener('click', event => {
  const shell = document.querySelector('.app-shell'); const collapsed = shell.classList.toggle('data-panel-collapsed');
  event.currentTarget.setAttribute('aria-pressed', String(collapsed));
  event.currentTarget.setAttribute('aria-label', collapsed ? 'Show project datasets' : 'Hide project datasets');
  event.currentTarget.title = collapsed ? 'Show project datasets' : 'Hide project datasets';
  event.currentTarget.textContent = collapsed ? '▰' : '▱';
});
function initialisePanelResizers() {
  const shell = document.querySelector('.app-shell');
  const saved = (() => { try { return JSON.parse(localStorage.getItem(storageKey('panel-widths'))) || {}; } catch { return {}; } })();
  const apply = (side, width) => {
    const clamped = Math.round(Math.max(side === 'left' ? 180 : 220, Math.min(side === 'left' ? 420 : 440, width)));
    shell.style.setProperty(side === 'left' ? '--left-panel-width' : '--right-panel-width', `${clamped}px`);
    saved[side] = clamped;
    localStorage.setItem(storageKey('panel-widths'), JSON.stringify(saved));
  };
  if (Number.isFinite(saved.left)) apply('left', saved.left);
  if (Number.isFinite(saved.right)) apply('right', saved.right);
  document.querySelectorAll('[data-panel-resizer]').forEach(handle => {
    handle.addEventListener('pointerdown', event => {
      if (window.matchMedia('(max-width: 1050px)').matches) return;
      const side = handle.dataset.panelResizer;
      const startX = event.clientX;
      const startWidth = parseFloat(getComputedStyle(shell).getPropertyValue(side === 'left' ? '--left-panel-width' : '--right-panel-width'));
      handle.setPointerCapture(event.pointerId);
      document.body.classList.add('resizing-panels');
      const move = pointer => apply(side, startWidth + (side === 'left' ? pointer.clientX - startX : startX - pointer.clientX));
      const stop = pointer => {
        handle.releasePointerCapture?.(pointer.pointerId);
        document.body.classList.remove('resizing-panels');
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', stop);
        handle.removeEventListener('pointercancel', stop);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
    });
  });
}
initialisePanelResizers();
}
