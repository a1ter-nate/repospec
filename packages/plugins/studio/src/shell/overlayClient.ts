export const OVERLAY_KEYS = ["guide", "legend", "unconnected", "search", "ai-config", "menu"] as const;

export type OverlayKey = (typeof OVERLAY_KEYS)[number];

export function renderOverlayClientScript(): string {
  return `
  const overlayRegistry = new Map();
  let renderSeq = 0;

  function registerOverlay(key, spec) {
    overlayRegistry.set(key, { isOpen: spec.isOpen, close: spec.close, dismissOnOutside: spec.dismissOnOutside !== false });
  }

  function overlayScopeKeys(target) {
    const keys = new Set();
    if (!(target instanceof Element)) return keys;
    for (let el = target; el; el = el.parentElement) {
      const own = el.getAttribute("data-overlay");
      if (own) keys.add(own);
      const trig = el.getAttribute("data-overlay-trigger");
      if (trig) keys.add(trig);
    }
    return keys;
  }

  function openOverlayKeys() {
    const keys = [];
    for (const [key, o] of overlayRegistry) if (o.isOpen()) keys.push(key);
    if (document.querySelector('details[data-overlay][open]')) keys.push("menu");
    return keys;
  }

  function closeNativeMenus(target) {
    let closed = false;
    for (const d of Array.from(document.querySelectorAll('details[data-overlay][open]'))) {
      if (target instanceof Node && d.contains(target)) continue;
      d.removeAttribute("open");
      closed = true;
    }
    return closed;
  }

  function closeOverlays(opts) {
    const keep = opts && opts.keep ? opts.keep : new Set();
    const outsideOnly = Boolean(opts && opts.outsideOnly);
    let closedState = false;
    for (const [key, o] of overlayRegistry) {
      if (keep.has(key) || !o.isOpen()) continue;
      if (outsideOnly && !o.dismissOnOutside) continue;
      o.close();
      closedState = true;
    }
    const closedNative = closeNativeMenus(opts ? opts.target : null);
    return { closedState, closedNative };
  }

  registerOverlay("guide", { isOpen: () => state.showGuide, close: () => { state.showGuide = false; } });
  registerOverlay("legend", { isOpen: () => state.legendOpen, close: () => { state.legendOpen = false; } });
  registerOverlay("unconnected", { isOpen: () => state.unconnectedOpen, close: () => { state.unconnectedOpen = false; } });
  registerOverlay("search", { isOpen: () => Boolean(state.search), close: () => { state.search = ""; } });
  registerOverlay("ai-config", { isOpen: () => aiConfigOpen, close: () => { aiConfigOpen = false; }, dismissOnOutside: false });

  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || openOverlayKeys().length === 0) return;
    const r = closeOverlays({});
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (r.closedState) render();
  }, true);

  document.addEventListener("click", (ev) => {
    const target = ev.target;
    if (openOverlayKeys().length === 0) return;
    const seqBefore = renderSeq;
    const r = closeOverlays({ keep: overlayScopeKeys(target), outsideOnly: true, target });
    if (!r.closedState) return;
    setTimeout(() => { if (renderSeq === seqBefore) render(); }, 0);
  }, true);
`;
}
