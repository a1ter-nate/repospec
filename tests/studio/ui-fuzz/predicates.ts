export type OverlayBox = { key: string; x: number; y: number; w: number; h: number };

const OVERLAY_SELECTOR = "[data-overlay]";
const INDICATOR_SELECTOR =
  "button, summary, [role='img'], .badge, .tab-health > *, [class*='-dot'], [class*='dot '], [class$='dot'], [class*='-sep'], [class*='swatch']";

function hasLayout(doc: Document): boolean {
  const body = doc.body;
  return Boolean(body && body.getBoundingClientRect().width > 0);
}

function isShown(el: Element, layout: boolean): boolean {
  if (el.closest("[hidden], template, noscript")) return false;
  const details = el.parentElement?.closest("details:not([open])");
  if (details && !el.closest("summary")) return false;
  if (!layout) return true;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function overlayIsOpen(el: Element): boolean {
  if (el.tagName === "DETAILS") return el.hasAttribute("open");
  if (el.id === "search-dd") return el.classList.contains("open");
  return true;
}

export function openOverlays(doc: Document): OverlayBox[] {
  const layout = hasLayout(doc);
  const out: OverlayBox[] = [];
  for (const el of Array.from(doc.querySelectorAll(OVERLAY_SELECTOR))) {
    if (!overlayIsOpen(el) || !isShown(el, layout)) continue;
    const r = el.getBoundingClientRect();
    out.push({ key: el.getAttribute("data-overlay") ?? "", x: r.x, y: r.y, w: r.width, h: r.height });
  }
  return out;
}

export function accessibleName(el: Element): string {
  const own = el.getAttribute("aria-label") || el.getAttribute("title") || "";
  if (own.trim()) return own.trim();
  const by = el.getAttribute("aria-labelledby");
  if (by) return (el.ownerDocument.getElementById(by)?.textContent ?? "").trim();
  const img = el.querySelector("img[alt]");
  return (img?.getAttribute("alt") ?? "").trim();
}

function textHasWords(text: string): boolean {
  return /\p{L}{2,}/u.test(text);
}

export function unnamedIndicators(doc: Document): string[] {
  const layout = hasLayout(doc);
  const out: string[] = [];
  for (const el of Array.from(doc.querySelectorAll(INDICATOR_SELECTOR))) {
    if (el.closest("[aria-hidden='true']")) continue;
    if (el.closest("svg") && el.tagName.toLowerCase() !== "svg") continue;
    if (!isShown(el, layout)) continue;
    if (textHasWords(el.textContent ?? "") || accessibleName(el)) continue;
    out.push(el.tagName.toLowerCase() + "." + (el.getAttribute("class") ?? "") + " '" + (el.textContent ?? "").trim().slice(0, 12) + "'");
  }
  return out;
}

export function duplicateChrome(doc: Document): string[] {
  const problems: string[] = [];
  if (doc.querySelectorAll(".studio-bar").length > 1) problems.push("studio-bar rendered twice");
  if (doc.querySelectorAll("#global-search").length > 1) problems.push("search box rendered twice");
  const seen = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll("[id]"))) {
    if (seen.has(el.id)) problems.push("duplicate id #" + el.id);
    seen.add(el.id);
  }
  return problems.slice(0, 8);
}

export function blankReason(doc: Document): string {
  const app = doc.getElementById("app");
  if (!app) return "missing #app";
  const boot = app.querySelector(".boot-state");
  if (boot) return boot.classList.contains("boot-error") ? "studio failed to start: " + (boot.textContent ?? "").trim() : "";
  const bar = app.querySelector(":scope > .studio-bar");
  if (!bar) return "studio header missing";
  const body = Array.from(app.children).filter((c) => c !== bar);
  if (body.length === 0) return "workspace below the header is empty";
  const hasContent = body.some((c) => (c.textContent ?? "").trim().length > 0 || c.querySelector("svg, canvas, img"));
  return hasContent ? "" : "workspace below the header has no visible content";
}
