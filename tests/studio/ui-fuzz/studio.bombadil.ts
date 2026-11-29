import { always, eventually, next } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted, type Action } from "@antithesishq/bombadil/browser";
import { defaultActions } from "@antithesishq/bombadil/browser/defaults";
import { blankReason, duplicateChrome, openOverlays, unnamedIndicators, type OverlayBox } from "./predicates.ts";

export {
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const ESCAPE = 27;

const overlays = extract((s) => openOverlays(s.document));
const triggers = extract((s): OverlayBox[] =>
  Array.from(s.document.querySelectorAll("[data-overlay-trigger]")).map((el) => {
    const r = el.getBoundingClientRect();
    return { key: el.getAttribute("data-overlay-trigger") ?? "", x: r.x, y: r.y, w: r.width, h: r.height };
  }),
);
const last = extract((s): Action | null => s.lastAction);
const blank = extract((s) => (s.window.location.protocol.startsWith("http") ? blankReason(s.document) : ""));
const booting = extract((s) => Boolean(s.document.querySelector("#app > .boot-state:not(.boot-error)")));
const chrome = extract((s) => duplicateChrome(s.document));
const unnamed = extract((s) => unnamedIndicators(s.document));

function pressed(a: Action | null, code: number): boolean {
  return a !== null && typeof a === "object" && "PressKey" in a && a.PressKey.code === code;
}

function clickPoint(a: Action | null): { x: number; y: number } | null {
  return a !== null && typeof a === "object" && "Click" in a ? a.Click.point : null;
}

function contains(b: OverlayBox, p: { x: number; y: number }): boolean {
  return p.x >= b.x - 1 && p.x <= b.x + b.w + 1 && p.y >= b.y - 1 && p.y <= b.y + b.h + 1;
}

function isUserInput(a: Action | null): boolean {
  if (a === null || typeof a !== "object") return a === "Back" || a === "Forward" || a === "Reload";
  return "Click" in a || "DoubleClick" in a || "PressKey" in a || "TypeText" in a || "Custom" in a;
}

export const escapeClosesEveryOverlay = always(() => {
  if (overlays.current.length === 0) return true;
  return next(() => !pressed(last.current, ESCAPE) || overlays.current.length === 0);
});

export const clickOutsideClosesOverlays = always(() => {
  const before = overlays.current;
  if (before.length === 0) return true;
  const scopes = [...before, ...triggers.current.filter((t) => before.some((b) => b.key === t.key))];
  return next(() => {
    const p = clickPoint(last.current);
    if (!p || scopes.some((b) => contains(b, p))) return true;
    const closedKeys = new Set(before.filter((b) => b.key !== "ai-config").map((b) => b.key));
    return !overlays.current.some((o) => closedKeys.has(o.key));
  });
});

export const overlaysNeverReopenThemselves = always(() => {
  if (overlays.current.length > 0) return true;
  return next(() => isUserInput(last.current) || overlays.current.length === 0);
});

export const workspaceNeverBlank = always(() => blank.current === "");

export const loadingStateResolves = always(() => !booting.current || eventually(() => !booting.current).within(10, "seconds"));

export const noDuplicateChrome = always(() => chrome.current.length === 0);

export const statusIndicatorsHaveNames = always(() => unnamed.current.length === 0);

const leaveAndReturnLater = registerCustomAction("leaveStudio", async (_doc, win) => {
  win.location.assign(win.location.pathname === "/repospec.html" ? "/" : "/repospec.html");
});

export const studioActions = weighted([
  [12, defaultActions],
  [2, actions(() => [{ PressKey: { code: ESCAPE } }])],
  [1, actions(() => [leaveAndReturnLater()])],
  [2, actions(() => ["Back", "Forward"])],
]);
