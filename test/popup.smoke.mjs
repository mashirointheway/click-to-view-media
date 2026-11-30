// Optional DOM smoke test: runs just the popup in jsdom.
//
//   npm i --no-save jsdom
//   npm run test:dom
//
// It is not part of `npm test` so the project stays dependency-free.
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const sharedSrc = readFileSync(join(repo, "src/shared.js"), "utf8");
const popupSrc = readFileSync(join(repo, "src/popup.js"), "utf8");
const popupHtml = readFileSync(join(repo, "popup.html"), "utf8");

let passed = 0;
const failures = [];
function ok(condition, label) {
  if (condition) {
    passed++;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

// A null request must return every item: the exception list reads the whole
// area. A read can be delayed so a slider move can race the initial load.
function makeStorage(store, { readDelay = 0 } = {}) {
  return {
    local: {
      async get(defaults) {
        const snapshot = { ...store };
        if (readDelay && defaults != null) await wait(readDelay);
        if (defaults == null) return snapshot;
        const out = { ...defaults };
        for (const key of Object.keys(defaults)) if (key in snapshot) out[key] = snapshot[key];
        return out;
      },
      async set(values) { Object.assign(store, values); },
      async remove(keys) { for (const key of [].concat(keys)) delete store[key]; },
    },
    onChanged: {
      listeners: new Set(),
      addListener(fn) { this.listeners.add(fn); },
      removeListener(fn) { this.listeners.delete(fn); },
    },
  };
}

// One fresh popup per case. `tab` overrides the tabs.query result (an empty
// array simulates no active tab) and `chrome` replaces the whole API stub.
function bootPopup({ store = {}, tab, chrome, readDelay = 0 } = {}) {
  const dom = new JSDOM(popupHtml, { url: "https://example.com/", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const errors = [];
  window.addEventListener("error", event => errors.push(String(event.error || event.message)));
  const tabResult = tab === undefined ? [{ id: 1, url: "https://example.com/article" }] : tab;
  window.chrome = chrome || {
    storage: makeStorage(store, { readDelay }),
    tabs: {
      query: async () => tabResult,
      sendMessage: async () => true,
    },
    runtime: { lastError: null },
  };
  window.eval(sharedSrc);
  window.eval(popupSrc);
  const document = window.document;
  return { window, document, errors, el: id => document.getElementById(id) };
}

// ------------------------------------------------------------ normal page ---
{
  const b = bootPopup();
  await wait(120);
  const slider = b.el("blur");
  const toggle = b.el("site-enabled");

  console.log("popup / normal page");
  ok(b.errors.length === 0, `no uncaught errors (${b.errors.join("; ") || "none"})`);
  ok(slider.min === "18" && slider.max === "100" && slider.step === "1", "slider bounds come from config");
  ok(slider.value === "18" && b.el("blur-value").textContent === "18px", "slider renders the default");
  ok(b.el("blur-hint").textContent.includes("Minimum is 18px") &&
     b.el("blur-hint").textContent.includes("100px"), "blur hint states the range");
  ok(b.el("reset").textContent === "Reset to 18px" && !b.el("reset").disabled, "reset is labelled and enabled");
  ok(toggle.checked === true && toggle.disabled === false, "site switch starts on");
  ok(b.el("site-hint").textContent === "Blur is on for example.com.", "site hint names the site");
  ok(b.el("site-section").getAttribute("aria-busy") === "false", "site section is no longer busy");
}

// ------------------------------------------------------------- no tab ------
{
  const b = bootPopup({ tab: [] });
  await wait(120);
  console.log("popup / no tab");
  ok(b.el("site-hint").textContent === "This page can't be blurred.", "no-tab copy");
  ok(b.el("site-enabled").disabled === true, "switch disabled without a tab");
}

// --------------------------------------------------------- chrome:// page ---
{
  const b = bootPopup({ tab: [{ id: 1, url: "chrome://extensions" }] });
  await wait(120);
  console.log("popup / unsupported page");
  ok(b.el("site-hint").textContent === "Open a web page...", "unsupported-page copy");
  ok(b.el("site-enabled").disabled === true, "switch disabled without a site key");
}

// ------------------------------------------------------------ file:// page --
{
  const b = bootPopup({ tab: [{ id: 1, url: "file:///C:/photos/a.png" }] });
  await wait(120);
  const hint = b.el("site-hint").textContent;
  console.log("popup / local file");
  ok(hint === "Blur is on for local files.", "local-file copy");
  ok(!hint.includes("file:"), "raw file: key is never shown");
}

// -------------------------------------------------- storage unavailable ----
{
  const b = bootPopup({
    chrome: {
      tabs: { query: async () => [{ id: 1, url: "https://example.com" }], sendMessage: async () => true },
      runtime: { lastError: null },
    },
  });
  await wait(120);
  const hint = b.el("site-hint").textContent;
  console.log("popup / storage unavailable");
  ok(hint === "Settings cannot be saved in this browser.", "storage-unavailable copy");
  ok(!hint.includes("Blur is on"), "no false on-claim when storage is unusable");
  ok(b.el("site-enabled").disabled === true && b.el("site-enabled").checked === false, "switch unusable");
  ok(b.el("reset").disabled === true, "reset disabled when storage is unavailable");
}

// ------------------------------------------------- slider races the read ----
{
  const store = { blurPx: 42, "off:example.com": true };
  const b = bootPopup({ store, readDelay: 120 });
  const slider = b.el("blur");
  slider.value = "77";
  slider.dispatchEvent(new b.window.Event("input", { bubbles: true }));
  slider.dispatchEvent(new b.window.Event("change", { bubbles: true }));
  await wait(200);
  console.log("popup / late read");
  ok(slider.value === "77" && b.el("blur-value").textContent === "77px", "late read keeps the moved slider");
  ok(store.blurPx === 77, "the slider move was still saved");
  ok(b.el("site-enabled").checked === false, "stored site disabled state is applied after the read");
  ok(b.el("site-hint").textContent === "Blur is off on example.com.", "site copy follows the stored state");
}

// ------------------------------------------------------------- exceptions ---
{
  const store = { "off:foo.com": true, "off:bar.com": true, blurPx: 30 };
  const b = bootPopup({ store });
  await wait(120);
  const list = () => b.el("exceptions-list").querySelectorAll("li");
  console.log("popup / exceptions");
  ok(!b.el("exceptions").hidden, "exceptions section is shown when there are entries");
  ok(b.el("exceptions-summary").textContent === "Sites with blur off (2)", "summary counts stored off keys");
  ok(list().length === 2 && list()[0].querySelector("button").textContent === "On", "each host has an On button");

  list()[0].querySelector("button").click();
  await wait(80);
  ok(!("off:foo.com" in store) && store["off:bar.com"] === true, "On removes only that host");
  ok(b.el("exceptions-summary").textContent === "Sites with blur off (1)", "count follows the removal");

  b.el("exceptions-clear-all").click();
  await wait(80);
  ok(!("off:bar.com" in store), "clear-all removes the remaining keys");
  ok(b.el("exceptions").hidden && b.el("exceptions-summary").textContent === "Sites with blur off (0)",
     "section hides at zero");
}

// --------------------------------------------------- failed switch write ----
{
  const store = { "off:example.com": true };
  const b = bootPopup({ store });
  await wait(120);
  b.window.chrome.storage.local.remove = async () => { throw new Error("quota"); };
  const toggle = b.el("site-enabled");
  toggle.checked = true;
  toggle.dispatchEvent(new b.window.Event("change", { bubbles: true }));
  await wait(80);
  console.log("popup / failed site write");
  ok(toggle.checked === false, "failed write reverts the switch");
  ok(b.el("save-status").hidden === false && b.el("save-status").textContent.includes("Could not save"),
     "failed write is reported");
}

// ---------------------------------------------------- hung storage read -----
{
  const store = {};
  const b = bootPopup({
    chrome: {
      storage: {
        local: {
          get: () => new Promise(() => {}), // never resolves
          async set(values) { Object.assign(store, values); },
          async remove(keys) { for (const key of [].concat(keys)) delete store[key]; },
        },
        onChanged: {
          listeners: new Set(),
          addListener(fn) { this.listeners.add(fn); },
          removeListener(fn) { this.listeners.delete(fn); },
        },
      },
      tabs: { query: async () => [{ id: 1, url: "https://example.com/article" }], sendMessage: async () => true },
      runtime: { lastError: null },
    },
  });
  await wait(1200);
  console.log("popup / hung storage read");
  ok(b.el("site-section").getAttribute("aria-busy") === "false", "site section stops being busy");
  ok(b.el("site-hint").textContent !== "Checking this page...", "hint leaves the loading state");
  ok(!b.el("site-enabled").disabled, "switch is usable after the timeout");
}

// ------------------------------------------------------- shortcut editor ---
function commandChrome({ getAll, update }) {
  return {
    storage: makeStorage({}),
    tabs: { query: async () => [{ id: 1, url: "https://example.com/article" }], sendMessage: async () => true },
    runtime: { lastError: null },
    commands: { getAll, ...(update ? { update } : {}) },
  };
}

{
  const plain = bootPopup();
  const withCommand = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut: "Alt+Shift+B" }],
      update: async () => {},
    }),
  });
  await wait(120);
  console.log("popup / shortcut editor");
  ok(plain.el("shortcut-section").hidden === true, "section hidden without the commands API");
  ok(!withCommand.el("shortcut-section").hidden &&
     withCommand.el("shortcut-key").textContent === "Alt+Shift+B", "section shows the current shortcut");
  ok(withCommand.el("shortcut-button").disabled === false, "button is editable when update exists");
}

// --------------------------------------------------- shortcut key capture ---
{
  let shortcut = "Alt+Shift+B";
  const calls = [];
  const b = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut }],
      update: async detail => { calls.push(detail); shortcut = detail.shortcut; },
    }),
  });
  await wait(120);
  b.el("shortcut-button").click();
  ok(b.el("shortcut-key").textContent === "Press keys…" &&
     b.el("shortcut-hint").textContent === "Press a key combination. Escape cancels.",
     "capture shows the prompt");
  b.document.dispatchEvent(new b.window.KeyboardEvent("keydown", {
    code: "KeyY", key: "y", ctrlKey: true, shiftKey: true, bubbles: true,
  }));
  await wait(80);
  console.log("popup / shortcut capture");
  ok(calls.length === 1 && calls[0].name === "blur-last-media" &&
     calls[0].shortcut === "Ctrl+Shift+Y", "keydown writes the Chrome accelerator");
  ok(b.el("shortcut-key").textContent === "Ctrl+Shift+Y", "key display comes from a fresh read");
  ok(b.el("shortcut-hint").hidden === true, "capture hint is cleared after saving");
}

// ------------------------------------------------------ shortcut escape ----
{
  const calls = [];
  const b = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut: "Alt+Shift+B" }],
      update: async detail => { calls.push(detail); },
    }),
  });
  await wait(120);
  b.el("shortcut-button").click();
  b.document.dispatchEvent(new b.window.KeyboardEvent("keydown", {
    code: "Escape", key: "Escape", bubbles: true,
  }));
  await wait(80);
  console.log("popup / shortcut escape");
  ok(calls.length === 0, "Escape does not update the command");
  ok(b.el("shortcut-key").textContent === "Alt+Shift+B" && b.el("shortcut-hint").hidden === true,
     "Escape restores the key and hint");
}

// --------------------------------------------- shortcut double capture ----
{
  const calls = [];
  const b = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut: "Alt+Shift+B" }],
      update: async detail => { calls.push(detail); },
    }),
  });
  await wait(120);
  b.el("shortcut-button").click();
  b.el("shortcut-button").click(); // a second press must not replace the saved key
  b.document.dispatchEvent(new b.window.KeyboardEvent("keydown", {
    code: "Escape", key: "Escape", bubbles: true,
  }));
  await wait(80);
  console.log("popup / shortcut double capture");
  ok(calls.length === 0 && b.el("shortcut-key").textContent === "Alt+Shift+B" &&
     b.el("shortcut-hint").hidden === true, "re-clicking during capture keeps the original key");
}

// ------------------------------------------------ shortcut update refusal --
{
  const b = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut: "Alt+Shift+B" }],
      update: async () => { throw new Error("taken"); },
    }),
  });
  await wait(120);
  b.el("shortcut-button").click();
  b.document.dispatchEvent(new b.window.KeyboardEvent("keydown", {
    code: "KeyY", key: "y", ctrlKey: true, shiftKey: true, bubbles: true,
  }));
  await wait(80);
  console.log("popup / shortcut update refusal");
  ok(b.el("shortcut-key").textContent === "Alt+Shift+B", "a refused shortcut keeps the old key");
  ok(!b.el("shortcut-hint").hidden && /unavailable/.test(b.el("shortcut-hint").textContent),
     "a refused shortcut shows the fallback hint");
}

// ------------------------------------------------ shortcut without update ---
{
  const b = bootPopup({
    chrome: commandChrome({
      getAll: async () => [{ name: "blur-last-media", shortcut: "Alt+Shift+B" }],
    }),
  });
  await wait(120);
  console.log("popup / shortcut without update");
  ok(!b.el("shortcut-section").hidden && b.el("shortcut-button").disabled === true,
     "section shown but button disabled");
  ok(b.el("shortcut-hint").hidden === false &&
     b.el("shortcut-hint").textContent === "Change it at chrome://extensions/shortcuts.",
     "browser-shortcuts hint shown");
}

// ------------------------------------------------------- missing command ----
{
  const empty = bootPopup({ chrome: commandChrome({ getAll: async () => [] }) });
  await wait(120);
  console.log("popup / missing command");
  ok(empty.el("shortcut-section").hidden === true, "section hidden when the command is absent");
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("failures:\n" + failures.map(f => " - " + f).join("\n"));
  process.exit(1);
}
