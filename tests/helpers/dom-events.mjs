// Shared instrumentation for Node DOM fixtures. Business rules and assertions do not belong here.
export function dispatchBubblingEvent(target, type, extra = {}) {
  let stopped = false, immediate = false;
  const event = { type, target, currentTarget: null, bubbles: true, cancelable: true,
    defaultPrevented: false, ...extra,
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() { stopped = true; immediate = true; } };
  // The propagation path is fixed at dispatch time, even if a handler replaces the DOM.
  const ancestors = [];
  for (let node = target; node; node = node.parentNode) ancestors.push(node);
  for (const node of ancestors) {
    event.currentTarget = node;
    for (const listener of [...(node.listeners?.get(type) ?? [])]) {
      listener.call(node, event);
      if (immediate) break;
    }
    if (stopped || !event.bubbles) break;
  }
  event.currentTarget = null;
  return event;
}

export function shareWriteLog(elements) {
  const log = [];
  for (const element of elements) element.writeLog = log;
  return log;
}
