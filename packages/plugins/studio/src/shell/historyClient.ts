export const PLACE_PARAMS = ["tab", "mode", "view", "diag", "folder", "file", "trace", "surf", "cv", "fsub"] as const;

export function renderHistoryClientScript(): string {
  return `
  const PLACE_PARAMS = ${JSON.stringify(PLACE_PARAMS)};
  const NAV_DEFAULTS = {
    tab: state.tab,
    mapMode: state.mapMode,
    viewMode: state.viewMode,
    activeLayerDiagId: state.activeLayerDiagId,
    activeFolder: null,
    activeFileGraph: null,
    selectedNodeId: null,
    selectedEdgeId: null,
    codeFocusLine: 1,
    focusMode: false,
    canvasLens: state.canvasLens,
    blastSeedId: null,
    e2eTraceSeed: null,
    dataSubtab: state.dataSubtab,
    surfGroup: null,
    surfFacet: "",
    surfRow: null,
    checkId: null,
    checksView: state.checksView,
    flowsSubtab: state.flowsSubtab,
  };
  let lastPlaceKey = null;
  let restoringFromHistory = false;

  function studioTabs() {
    const customTabs = DATA.customUi?.extraTabs || [];
    const flowCount = (DATA.flows?.workFlows?.length || 0) + (DATA.flows?.stateMachines?.length || 0) + (DATA.flows?.dataHubs?.length || 0);
    const hasSurfaces = DATA.entities.length > 0 || DATA.surfaces.endpoints.length > 0 || DATA.surfaces.envBindings.length > 0;
    return [
      { id: "diff", label: "Diff", count: (DATA.commitDiff?.baseSha || "") + "→" + (DATA.commitDiff?.headSha || ""), show: Boolean(DATA.commitDiff) },
      { id: "map", label: "Map", count: "", show: Boolean(runtimeDiag) },
      { id: "flows", label: "Flows", count: String(flowCount), show: flowCount > 0 },
      { id: "data", label: "Surfaces", count: "", show: hasSurfaces },
      { id: "checks", label: "Checks", count: "", show: (DATA.invariants || []).length > 0 },
      { id: "timeline", label: "Timeline", count: String(DATA.timeline?.commits?.length || 0), show: Boolean(DATA.timeline?.commits?.length) },
      ...customTabs.map((ct) => ({ id: "custom:" + ct.id, label: ct.label, count: "", show: true })),
    ].filter((t) => t.show);
  }

  function ensureKnownTab(tabs) {
    if (tabs.some((t) => t.id === state.tab)) return;
    if ((state.tab === "behavior" || state.tab === "delivery") && activeDiagram()) return;
    const fallback = tabs.find((t) => t.id === NAV_DEFAULTS.tab) || tabs.find((t) => t.id === "map") || tabs[0];
    state.tab = fallback ? fallback.id : "map";
  }

  function renderEmptyBodyHtml(tabs) {
    const label = (tabs.find((t) => t.id === state.tab) || {}).label || "This view";
    return '<div class="empty-state" role="status"><div class="sec-title">' + esc(label) + ' has nothing to show</div>' +
      '<p class="muted">RepoSpec did not extract any data for this view in this repository. Try another tab, or re-run <span class="mono">repospec generate</span> after adding entrypoints.</p>' +
      '<button class="pill-btn" data-tab="' + esc((tabs[0] || { id: "map" }).id) + '">Go to ' + esc((tabs[0] || { label: "Map" }).label) + "</button></div>";
  }

  function hashParamsFromState() {
    const params = new URLSearchParams();
    if (state.tab && state.tab !== "map") params.set("tab", state.tab);
    if (state.mapMode && state.mapMode !== "runtime") params.set("mode", state.mapMode);
    if (state.viewMode && state.viewMode !== "flow") params.set("view", state.viewMode);
    if (state.activeLayerDiagId) params.set("diag", state.activeLayerDiagId);
    if (state.activeFolder) params.set("folder", state.activeFolder.unitSlug + "::" + state.activeFolder.folderPath);
    if (state.activeFileGraph) params.set("file", state.activeFileGraph);
    if (state.selectedNodeId) params.set("node", state.selectedNodeId);
    if (state.codeFocusLine && state.codeFocusLine > 1) params.set("line", String(state.codeFocusLine));
    if (state.focusMode) params.set("focus", "1");
    if (state.canvasLens && state.canvasLens !== "default") params.set("lens", state.canvasLens);
    if (state.blastSeedId) params.set("blast", state.blastSeedId);
    if (state.e2eTraceSeed) params.set("trace", state.e2eTraceSeed.filePath + "::" + state.e2eTraceSeed.symIdx);
    if (state.tab === "data") {
      if (state.dataSubtab && state.dataSubtab !== "overview") params.set("surf", state.dataSubtab);
      if (state.surfGroup) params.set("sg", state.surfGroup);
      if (state.surfFacet) params.set("sf", state.surfFacet);
      if (state.surfRow) params.set("sr", state.surfRow);
    }
    if (state.tab === "checks") {
      if (state.checkId) params.set("ck", state.checkId);
      if (state.checksView && state.checksView !== "rules") params.set("cv", state.checksView);
    }
    if (state.tab === "flows" && state.flowsSubtab && state.flowsSubtab !== "workflows") {
      params.set("fsub", state.flowsSubtab);
    }
    return params;
  }

  function placeKeyOf(params) {
    return PLACE_PARAMS.map((k) => k + "=" + (params.get(k) || "")).join("&");
  }

  function syncHashFromState() {
    if (INLINE || typeof history === "undefined" || !history.replaceState) return;
    const params = hashParamsFromState();
    const placeKey = placeKeyOf(params);
    const nextHash = params.toString() ? "#" + params.toString() : "";
    const shouldPush = lastPlaceKey !== null && placeKey !== lastPlaceKey && !restoringFromHistory;
    lastPlaceKey = placeKey;
    if (window.location.hash === nextHash) return;
    const url = nextHash || window.location.pathname + window.location.search;
    try {
      if (shouldPush) history.pushState(null, "", url);
      else history.replaceState(null, "", url);
    } catch {}
  }

  function restoreStateFromHash() {
    if (INLINE || !window.location.hash || window.location.hash.length < 2) return;
    try {
      const p = new URLSearchParams(window.location.hash.slice(1));
      const tab = p.get("tab");
      if (tab) state.tab = tab;
      const mode = p.get("mode");
      if (mode === "packages" || mode === "domains" || mode === "delivery") state.mapMode = mode;
      const view = p.get("view");
      if (view === "flow" || view === "matrix") state.viewMode = view;
      const diag = p.get("diag");
      if (diag && diagById.has(diag)) state.activeLayerDiagId = diag;
      const folder = p.get("folder");
      if (folder && folder.includes("::")) {
        const sep = folder.indexOf("::");
        state.activeFolder = { unitSlug: folder.slice(0, sep), folderPath: folder.slice(sep + 2), returnDiagId: state.activeLayerDiagId };
      }
      const file = p.get("file");
      if (file && ddIdxByPath.has(file)) {
        state.activeFileGraph = file;
        ensureFileSourcesLoaded();
      }
      const node = p.get("node");
      if (node) state.selectedNodeId = node;
      const line = Number(p.get("line"));
      if (line > 0) state.codeFocusLine = line;
      if (p.get("focus") === "1") state.focusMode = true;
      const lens = p.get("lens");
      if (lens === "coverage" || lens === "churn") state.canvasLens = lens;
      const blast = p.get("blast");
      if (blast) state.blastSeedId = blast;
      const trace = p.get("trace");
      if (trace && trace.includes("::")) {
        const sep = trace.indexOf("::");
        const fp = trace.slice(0, sep);
        const si = Number(trace.slice(sep + 2));
        if (ddIdxByPath.has(fp)) {
          state.e2eTraceSeed = { filePath: fp, symIdx: Number.isFinite(si) ? si : -1 };
          ensureFileSourcesLoaded();
        }
      }
      const surf = p.get("surf");
      if (surf) state.dataSubtab = surf;
      const sg = p.get("sg");
      if (sg) state.surfGroup = sg;
      const sf = p.get("sf");
      if (sf) state.surfFacet = sf;
      const sr = p.get("sr");
      if (sr) state.surfRow = sr;
      const ck = p.get("ck");
      if (ck) state.checkId = ck;
      const cv = p.get("cv");
      if (cv === "places" || cv === "rules") state.checksView = cv;
      const fsub = p.get("fsub");
      if (fsub === "workflows" || fsub === "hubs" || fsub === "machines" || fsub === "async") state.flowsSubtab = fsub;
    } catch {}
  }

  function applyHistoryLocation() {
    if (INLINE) return;
    const current = hashParamsFromState();
    const currentHash = current.toString() ? "#" + current.toString() : "";
    if (currentHash === window.location.hash && document.querySelector("#app > .studio-bar")) return;
    for (const k of Object.keys(NAV_DEFAULTS)) state[k] = NAV_DEFAULTS[k];
    restoreStateFromHash();
    closeOverlays({});
    restoringFromHistory = true;
    try { render(); } finally { restoringFromHistory = false; }
  }

  window.addEventListener("popstate", applyHistoryLocation);
  window.addEventListener("hashchange", applyHistoryLocation);
  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    closeOverlays({});
    restoringFromHistory = true;
    try { render(); } finally { restoringFromHistory = false; }
    initLiveWatchStream();
  });
`;
}
