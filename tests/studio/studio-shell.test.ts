import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window as HappyWindow } from "happy-dom";
import { createPluginHost } from "@repospec/core";
import { OVERLAY_KEYS } from "../../packages/plugins/studio/src/shell/overlayClient.ts";
import { blankReason, duplicateChrome, openOverlays, unnamedIndicators } from "./ui-fuzz/predicates.ts";
import { writeSyntheticRepo } from "./ui-fuzz/syntheticRepo.ts";

type Booted = { happy: HappyWindow; view: NonNullable<Document["defaultView"]>; doc: Document; errors: string[] };

function domDocument(value: object): Document {
  if (!("querySelectorAll" in value) || !("defaultView" in value)) throw new Error("happy-dom did not provide a document");
  return value as Document;
}

let tmpDir = "";
let studioHtml = "";

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repospec-shell-"));
  const repoDir = writeSyntheticRepo(path.join(tmpDir, "repo"));
  const host = await createPluginHost({ repoDir, includeBuiltins: true });
  try {
    const res = await host.scan(repoDir, { dbPath: path.join(tmpDir, "shell.sqlite") });
    studioHtml = host.renderStudio(res);
  } finally {
    await host.dispose();
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function boot(html: string, hash = ""): Promise<Booted> {
  const happy = new HappyWindow({
    url: "http://127.0.0.1:4173/" + hash,
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const errors: string[] = [];
  happy.console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  happy.document.write(html);
  await happy.happyDOM.waitUntilComplete();
  const doc = domDocument(happy.document);
  const view = doc.defaultView;
  if (!view) throw new Error("happy-dom document has no window");
  return { happy, view, doc, errors };
}

async function settle(b: Booted): Promise<void> {
  await b.happy.happyDOM.waitUntilComplete();
}

function click(el: Element | null): void {
  (el as HTMLElement | null)?.click();
}

function pressEscape(b: Booted): void {
  b.doc.dispatchEvent(new b.view.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

function tabIds(b: Booted): string[] {
  return Array.from(b.doc.querySelectorAll(".studio-bar [data-tab]")).map((t) => t.getAttribute("data-tab") ?? "");
}

async function openTab(b: Booted, id: string): Promise<void> {
  click(b.doc.querySelector(`.studio-bar [data-tab="${id}"]`));
  await settle(b);
}

function triggerKeys(b: Booted): string[] {
  const keys = Array.from(b.doc.querySelectorAll("[data-overlay-trigger]")).map((t) => t.getAttribute("data-overlay-trigger") ?? "");
  const menus = b.doc.querySelectorAll("details[data-overlay] > summary").length;
  return [...new Set(keys), ...Array.from({ length: menus }, (_, i) => "menu#" + i)];
}

async function openOverlay(b: Booted, key: string): Promise<void> {
  if (key.startsWith("menu#")) {
    const idx = Number(key.slice(5));
    b.doc.querySelectorAll("details[data-overlay]")[idx]?.setAttribute("open", "");
    return;
  }
  if (key === "search") {
    const input = b.doc.getElementById("global-search") as HTMLInputElement | null;
    if (input) input.value = "order";
    input?.dispatchEvent(new b.view.Event("input", { bubbles: true }));
    await settle(b);
    return;
  }
  click(b.doc.querySelector(`[data-overlay-trigger="${key}"]`));
  await settle(b);
}

describe("Studio shell invariants (deterministic mirror of tests/studio/ui-fuzz/studio.bombadil.ts)", () => {
  test("ships a visible loading state and a data: favicon so first paint is never blank or a 404", () => {
    expect(studioHtml).toContain('<div class="boot-state" role="status">Loading RepoSpec Studio…</div>');
    expect(studioHtml).toContain('<link rel="icon" href="data:," />');
  });

  test("every overlay key in the markup is owned by the coordinator", () => {
    const used = new Set([...studioHtml.matchAll(/data-overlay(?:-trigger)?="([a-z-]+)"/g)].map((m) => m[1] ?? ""));
    expect([...used].filter((k) => !(OVERLAY_KEYS as readonly string[]).includes(k))).toEqual([]);
    const registered = new Set([...studioHtml.matchAll(/registerOverlay\("([a-z-]+)"/g)].map((m) => m[1] ?? ""));
    expect(OVERLAY_KEYS.filter((k) => k !== "menu" && !registered.has(k))).toEqual([]);
    expect(studioHtml.match(/<details class="more-wrap"(?! data-overlay)/g) ?? []).toEqual([]);
  });

  test("on every tab, Escape closes every overlay and click-outside closes dismissable ones", async () => {
    const b = await boot(studioHtml);
    const failures: string[] = [];
    const exercised = new Set<string>();
    for (const tab of tabIds(b)) {
      await openTab(b, tab);
      for (const key of triggerKeys(b)) {
        exercised.add(key.replace(/#\d+$/, ""));
        await openOverlay(b, key);
        if (openOverlays(b.doc).length === 0) failures.push(`${tab}:${key} did not open`);
        pressEscape(b);
        await settle(b);
        if (openOverlays(b.doc).length > 0) failures.push(`${tab}:${key} survived Escape`);
        if (key === "ai-config") continue;
        await openOverlay(b, key);
        click(b.doc.querySelector(".studio-bar .brand"));
        await settle(b);
        if (openOverlays(b.doc).length > 0) failures.push(`${tab}:${key} survived click-outside`);
      }
    }
    expect(failures).toEqual([]);
    expect([...exercised].sort()).toEqual(["guide", "legend", "menu", "search"]);
    expect(b.errors).toEqual([]);
  });

  test("every tab renders explained content, one header, and named status indicators", async () => {
    const b = await boot(studioHtml);
    const report: Record<string, string[]> = {};
    for (const tab of tabIds(b)) {
      await openTab(b, tab);
      const problems = [blankReason(b.doc), ...duplicateChrome(b.doc), ...unnamedIndicators(b.doc)].filter(Boolean);
      if (problems.length > 0) report[tab] = problems;
    }
    expect(report).toEqual({});
    expect(b.errors).toEqual([]);
  });

  test("Back/Forward walk the views the user visited and bfcache restore re-renders", async () => {
    const b = await boot(studioHtml);
    const tabs = tabIds(b).filter((t) => t !== "map");
    expect(tabs.length).toBeGreaterThan(0);
    const startLen = b.view.history.length;
    await openTab(b, tabs[0] ?? "map");
    expect(b.view.history.length).toBe(startLen + 1);
    b.view.history.back();
    await settle(b);
    expect(b.doc.querySelector(".studio-bar .tab.active")?.getAttribute("data-tab")).toBe("map");
    b.view.history.forward();
    await settle(b);
    expect(b.doc.querySelector(".studio-bar .tab.active")?.getAttribute("data-tab")).toBe(tabs[0] ?? "map");
    b.view.dispatchEvent(new b.view.PageTransitionEvent("pageshow", { persisted: true }));
    await settle(b);
    expect([blankReason(b.doc), ...duplicateChrome(b.doc)].filter(Boolean)).toEqual([]);
    expect(b.errors).toEqual([]);
  });

  test("stale or hand-edited deep links fall back to a real view instead of a blank canvas", async () => {
    for (const hash of ["#tab=bogus", "#tab=diff", "#tab=timeline", "#mode=nope&view=nope", "#tab=flows&fsub=nope", "#diag=nope&node=nope"]) {
      const b = await boot(studioHtml, hash);
      expect({ hash, blank: blankReason(b.doc), active: Boolean(b.doc.querySelector(".studio-bar .tab.active")) }).toEqual({ hash, blank: "", active: true });
      expect(b.errors).toEqual([]);
    }
  });

  test("a crash during boot shows an explained error state instead of a blank page", async () => {
    const bootCall = "restoreStateFromHash();\n  initLiveWatchStream();\n  render();";
    expect(studioHtml).toContain(bootCall);
    const b = await boot(studioHtml.replace(bootCall, 'throw new Error("synthetic boot failure");'));
    expect(b.doc.querySelector("#app .boot-error")?.textContent ?? "").toContain("synthetic boot failure");
    expect(blankReason(b.doc)).toContain("studio failed to start");
  });
});
