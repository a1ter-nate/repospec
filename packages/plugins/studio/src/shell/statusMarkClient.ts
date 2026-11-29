export const STATUS_MARK_CLASSES = [
  "brand-dot",
  "tab-h-ok",
  "tab-h-warn",
  "tab-h-err",
  "chk-dot",
  "fr-dot",
  "dsm-lane-dot",
  "surf-dot-off",
  "port-dot",
  "hud-sep",
  "crumb-sep",
] as const;

export function renderStatusMarkClientScript(): string {
  return `
  function statusMark(cls, label, glyph) {
    const name = String(label || "").trim();
    if (!name) throw new Error("statusMark requires a plain-English label for ." + cls);
    return '<span class="' + cls + '" role="img" aria-label="' + esc(name) + '" title="' + esc(name) + '">' + (glyph || "") + "</span>";
  }

  function decorMark(cls, glyph) {
    return '<span class="' + cls + '" aria-hidden="true">' + (glyph || "") + "</span>";
  }

  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many || one + "s");
  }
`;
}
