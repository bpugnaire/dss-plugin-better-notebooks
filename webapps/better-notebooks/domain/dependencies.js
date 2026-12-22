/** Resolve each read to the closest preceding definition in notebook order.
 * @param {object[]} cells Source cells with parsed symbol lists.
 * @returns {Map} Direct edges and symbol names keyed by editor ID.
 */
export function dependencyGraph(cells) {
  const definitions = new Map(), nodes = new Map();
  for (const cell of cells) {
    const node = { ...cell, upstream: new Map(), downstream: new Map() };
    nodes.set(cell.id, node);
    for (const name of cell.reads) {
      const parent = definitions.get(name);
      if (!parent) continue;
      if (!node.upstream.has(parent.id)) node.upstream.set(parent.id, []);
      const names = node.upstream.get(parent.id);
      names.push(name);
      parent.downstream.set(cell.id, names);
    }
    for (const name of cell.writes) definitions.set(name, node);
  }
  return nodes;
}

/** Collect a unique, ordered set of cells along the selected edges.
 * @param {Map} graph Notebook graph. @param {string} id Root cell.
 * @param {string} direction Upstream or downstream adjacency key.
 * @returns {object[]} Related cells in document order, excluding the root.
 */
export function related(graph, id, direction) {
  const seen = new Set(), stack = [id];
  while (stack.length) {
    const current = stack.pop();
    for (const next of graph.get(current)?.[direction].keys() || []) {
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  return [...graph.values()].filter(node => seen.has(node.id));
}

/** Mark historical results whose inputs changed, disappeared or ran out of order.
 * @param {Map} graph Current dependency graph. @param {Map} previous Previous edges.
 * @param {object[]} cells Current execution states. @param {Set} stale Previous stale IDs.
 * @returns {Set} IDs needing review. A fresh run clears its own warning only when inputs are current.
 */
export function staleResults(graph, previous, cells, stale) {
  const result = new Set(), byId = new Map(cells.map(cell => [cell.id, cell]));
  for (const node of graph.values()) {
    const { execution } = byId.get(node.id);
    node.run = execution?.runId;
    if (!['succeeded','previous'].includes(execution?.status)) continue;
    const before = previous.get(node.id);
    const sameRun = before && before.run === node.run;
    if (sameRun && (stale.has(node.id) || JSON.stringify([...before.upstream]) !== JSON.stringify([...node.upstream]))) {
      result.add(node.id);
    }
    for (const key of node.upstream.keys()) {
      const input = byId.get(key).execution;
      if (result.has(key) || !['succeeded','previous'].includes(input?.status) ||
          (execution.status === 'succeeded' && input.status === 'previous') ||
          (input.status === 'succeeded' && (execution.status === 'previous' || input.order > execution.order)) ||
          (sameRun && previous.get(key)?.run !== graph.get(key).run)) result.add(node.id);
    }
  }
  return result;
}
