// Popup controls for blur intensity, the per-site on/off switch and the
// exception list. src/shared.js is loaded first and owns the config and
// storage adapter.
(() => {
  "use strict";

  const CTV = globalThis.CTV;
  if (!CTV) return;

  const { config, normalizeBlurPx, siteKeyFromUrl, offKey, storage } = CTV;
  const api = globalThis.browser || globalThis.chrome || null;

  const slider = document.getElementById("blur");
  const valueLabel = document.getElementById("blur-value");
  const blurHint = document.getElementById("blur-hint");
  const saveStatus = document.getElementById("save-status");
  const resetButton = document.getElementById("reset");
  const siteSection = document.getElementById("site-section");
  const siteEnabled = document.getElementById("site-enabled");
  const siteHint = document.getElementById("site-hint");
  const exceptions = document.getElementById("exceptions");
  const exceptionsSummary = document.getElementById("exceptions-summary");
  const exceptionsList = document.getElementById("exceptions-list");
  const clearAllButton = document.getElementById("exceptions-clear-all");
  const shortcutSection = document.getElementById("shortcut-section");
  const shortcutButton = document.getElementById("shortcut-button");
  const shortcutKey = document.getElementById("shortcut-key");
  const shortcutHint = document.getElementById("shortcut-hint");
  if (!slider || !valueLabel || !blurHint || !saveStatus || !resetButton ||
      !siteSection || !siteEnabled || !siteHint ||
      !exceptions || !exceptionsSummary || !exceptionsList || !clearAllButton ||
      !shortcutSection || !shortcutButton || !shortcutKey || !shortcutHint) return;

  const OFF_PREFIX = config.OFF_PREFIX || "off:";
  let saveTimer = null;
  let activeTab = null;
  let siteKey = "";
  let disabled = false; // Off for this site; the switch is checked when blur is on.
  let ready = false;
  // Only the slider is movable before the first read; keep its value if a
  // read that started earlier lands after the user has acted.
  let sliderTouched = false;

  function showStatus(message) {
    saveStatus.textContent = message;
    saveStatus.hidden = false;
  }

  function hideStatus() {
    saveStatus.hidden = true;
    saveStatus.textContent = "";
  }

  function render(value) {
    const px = normalizeBlurPx(value);
    slider.value = String(px);
    valueLabel.textContent = `${px}px`;
  }

  // file:// keys are "file:", which is not a name worth showing to a person.
  function siteLabel(key) {
    const localFile = key === "file:" ||
      (activeTab && typeof activeTab.url === "string" && activeTab.url.startsWith("file:"));
    return localFile ? "local files" : key;
  }

  function renderSite() {
    // Nothing is actionable until the tab and its stored setting are known.
    siteEnabled.disabled = !ready || !siteKey || !storage.available;
    siteEnabled.checked = ready && storage.available && Boolean(siteKey) && !disabled;

    if (!ready) {
      siteHint.textContent = "Checking this page...";
    } else if (!activeTab) {
      siteHint.textContent = "This page can't be blurred.";
    } else if (!siteKey) {
      siteHint.textContent = "Open a web page...";
    } else if (!storage.available) {
      // Never claim a setting is on when there is no way to change it.
      siteHint.textContent = "Settings cannot be saved in this browser.";
    } else {
      siteHint.textContent = disabled
        ? `Blur is off on ${siteLabel(siteKey)}.`
        : `Blur is on for ${siteLabel(siteKey)}.`;
    }
  }

  function offHosts(data) {
    return Object.keys(data || {}).filter(key =>
      typeof key === "string" && key.startsWith(OFF_PREFIX) && Boolean(data[key])
    ).map(key => key.slice(OFF_PREFIX.length));
  }

  function renderExceptions(hosts) {
    exceptionsList.replaceChildren();
    for (const host of hosts) {
      const item = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = host === "file:" ? "Local files" : host;
      const onButton = document.createElement("button");
      onButton.type = "button";
      onButton.textContent = "On";
      onButton.addEventListener("click", () => removeException(host));
      item.append(name, onButton);
      exceptionsList.append(item);
    }
    exceptionsSummary.textContent = `Sites with blur off (${hosts.length})`;
    exceptions.hidden = hosts.length === 0;
  }

  // One full read: off: keys are the whole exception list, not just this site.
  async function refreshExceptions() {
    if (!storage.available) {
      renderExceptions([]);
      return [];
    }
    const data = await CTV.withTimeout(storage.get(null), 1000, {});
    const hosts = offHosts(data);
    renderExceptions(hosts);
    return hosts;
  }

  async function removeException(host) {
    const key = offKey(host);
    const ok = await storage.remove([key]);
    if (!ok) {
      showStatus("Could not update the exception list. Try again.");
      CTV.log("exception removal failed", key);
      return;
    }
    if (siteKey === host && disabled) {
      disabled = false;
      renderSite();
    }
    hideStatus();
    await refreshExceptions();
  }

  async function clearAllExceptions() {
    const keys = (await refreshExceptions()).map(offKey);
    if (!keys.length) return;
    const ok = await storage.remove(keys);
    if (!ok) {
      showStatus("Could not turn blur back on. Try again.");
      CTV.log("clearing exceptions failed", keys);
      return;
    }
    if (disabled) {
      disabled = false;
      renderSite();
    }
    hideStatus();
    await refreshExceptions();
  }

  // Awaiting tabs.query works in Firefox and in Chrome MV3; any failure just
  // means there is no site to key a setting on.
  async function getActiveTab() {
    if (!api || !api.tabs || !api.tabs.query) return null;
    try {
      const tabs = await api.tabs.query({ active: true, currentWindow: true });
      return (tabs && tabs[0]) || null;
    } catch (_) {
      return null;
    }
  }

  // Shortcut editor. The commands API is not on every browser (notably Firefox
  // Android), so the section only appears when the command actually exists.
  const nav = globalThis.navigator || {};
  const isMac = /Mac|iPhone|iPad|iPod/i.test(String(nav.platform || nav.userAgent || ""));
  const NAMED_KEYS = {
    Comma: ",", Period: ".", Home: "Home", End: "End", PageUp: "PageUp",
    PageDown: "PageDown", Space: "Space", Insert: "Insert", Delete: "Delete",
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right"
  };
  const BARE_MODIFIERS = new Set([
    "ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft",
    "ShiftRight", "MetaLeft", "MetaRight", "AltGraph", "CapsLock"
  ]);
  let capturingShortcut = false;
  let savedHint = { text: "", hidden: true };
  let previousKey = "Set";

  function acceleratorKey(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code;
    return NAMED_KEYS[code] || "";
  }

  // Chrome accelerators put modifiers before the key. Shift alone is not
  // enough: it would fire while the user types normally on any page.
  function acceleratorFromEvent(event) {
    if (BARE_MODIFIERS.has(event.code)) return "";
    const key = acceleratorKey(event.code);
    if (!key) return "";
    const parts = [];
    if (isMac) {
      if (event.metaKey) parts.push("Command");
      if (event.ctrlKey) parts.push("MacCtrl");
      if (!event.metaKey && !event.ctrlKey && !event.altKey) return "";
    } else {
      if (event.ctrlKey) parts.push("Ctrl");
      if (!event.ctrlKey && !event.altKey) return "";
    }
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    parts.push(key);
    return parts.join("+");
  }

  function stopListening() {
    if (!capturingShortcut) return;
    capturingShortcut = false;
    document.removeEventListener("keydown", onCaptureKeydown, true);
  }

  function cancelCapture() {
    stopListening();
    shortcutKey.textContent = previousKey;
    shortcutHint.textContent = savedHint.text;
    shortcutHint.hidden = savedHint.hidden;
    shortcutButton.focus();
  }

  async function applyShortcut(shortcut) {
    // Stop capturing on the first valid combination so one press updates once
    // and Escape cannot race an update that is already in flight.
    stopListening();
    try {
      const result = api.commands.update({ name: "blur-last-media", shortcut });
      if (result && typeof result.then === "function") await result;
      // Show what the browser actually stored, not what we asked for; keep the
      // requested shortcut if the read hangs or omits the command.
      const commands = await CTV.withTimeout(api.commands.getAll(), 1000, []);
      const command = (commands || []).find(item => item && item.name === "blur-last-media");
      previousKey = (command && command.shortcut) || shortcut;
      shortcutKey.textContent = previousKey;
      shortcutHint.textContent = savedHint.text;
      shortcutHint.hidden = savedHint.hidden;
    } catch (_) {
      // previousKey still holds the key bound after the last successful read.
      shortcutKey.textContent = previousKey;
      shortcutHint.textContent = globalThis.browser
        ? "That shortcut is unavailable. Try another, or set it at about:addons > Manage Extension Shortcuts."
        : "That shortcut is unavailable. Try another, or set it at chrome://extensions/shortcuts.";
      shortcutHint.hidden = false;
      CTV.log("shortcut update failed", shortcut);
    }
    shortcutButton.focus();
  }

  async function onCaptureKeydown(event) {
    if (!capturingShortcut) return; // Keys outside capture are never swallowed.
    event.preventDefault();
    event.stopPropagation();
    if (event.code === "Escape" || event.key === "Escape") {
      cancelCapture();
      return;
    }
    const shortcut = acceleratorFromEvent(event);
    if (!shortcut) {
      shortcutHint.textContent = "Use Ctrl, Alt, or Command with another key.";
      shortcutHint.hidden = false;
      return;
    }
    await applyShortcut(shortcut);
  }

  function startCapture() {
    if (!api || !api.commands || !api.commands.update || capturingShortcut) return;
    savedHint = { text: shortcutHint.textContent, hidden: shortcutHint.hidden };
    capturingShortcut = true;
    shortcutKey.textContent = "Press keys…";
    shortcutHint.textContent = "Press a key combination. Escape cancels.";
    shortcutHint.hidden = false;
    document.addEventListener("keydown", onCaptureKeydown, true);
  }

  async function loadShortcutHint() {
    if (!api || !api.commands || !api.commands.getAll) {
      shortcutSection.hidden = true;
      return;
    }
    try {
      const commands = await CTV.withTimeout(api.commands.getAll(), 1000, []);
      const command = (commands || []).find(item => item && item.name === "blur-last-media");
      if (!command) {
        shortcutSection.hidden = true;
        return;
      }
      previousKey = command.shortcut || "Set";
      shortcutKey.textContent = previousKey;
      shortcutSection.hidden = false;
      if (!api.commands.update) {
        shortcutButton.disabled = true;
        shortcutHint.textContent = globalThis.browser
          ? "Change it at about:addons > Manage Extension Shortcuts."
          : "Change it at chrome://extensions/shortcuts.";
        shortcutHint.hidden = false;
      }
    } catch (_) {
      shortcutSection.hidden = true;
    }
  }

  async function saveBlur(px) {
    const value = normalizeBlurPx(px);
    const ok = await storage.set({ [config.BLUR_KEY]: value });
    if (!ok) {
      // Failure handling: keep the chosen slider position, but say plainly
      // that it was not saved and leave a debug trace when debug is enabled.
      showStatus("Could not save the blur setting. Try again.");
      CTV.log("blur setting save failed", value);
      return;
    }
    hideStatus();
  }

  // All bounds and fixed copy come from config, so the HTML has no blur numbers.
  slider.min = String(config.MIN_BLUR_PX);
  slider.max = String(config.MAX_BLUR_PX);
  slider.step = "1";
  blurHint.textContent = `Minimum is ${config.MIN_BLUR_PX}px, maximum is ${config.MAX_BLUR_PX}px.`;
  resetButton.textContent = `Reset to ${config.DEFAULT_BLUR_PX}px`;
  resetButton.disabled = !storage.available;
  render(config.DEFAULT_BLUR_PX); // Never show an empty slider while settings load.
  renderSite(); // Disabled and "Checking this page..." until the first read lands.

  // One read after the site key is known: blur, this site's off marker and the
  // full exception list. The switch was disabled until now, so only a slider
  // moved while the read was in flight must keep the user's value; the stored
  // site setting is always applied. Every wait is bounded so the popup never
  // stays stuck on "Checking this page..." if an API call hangs.
  (async () => {
    try {
      const tab = await CTV.withTimeout(getActiveTab(), 1000, null);
      activeTab = tab;
      siteKey = tab && tab.url ? siteKeyFromUrl(tab.url) : "";

      const defaults = { [config.BLUR_KEY]: config.DEFAULT_BLUR_PX };
      if (siteKey) defaults[offKey(siteKey)] = false;
      // Start both reads together: a stall in one cannot double the delay.
      const exceptionsRead = refreshExceptions();
      const data = await CTV.withTimeout(storage.get(defaults), 1000, defaults);
      disabled = siteKey ? Boolean(data[offKey(siteKey)]) : false;
      if (!sliderTouched) render(data[config.BLUR_KEY]);
      await exceptionsRead;
    } finally {
      ready = true;
      renderSite();
      siteSection.setAttribute("aria-busy", "false");
    }
  })();
  loadShortcutHint(); // Fire and forget: the site and blur read never wait on it.

  siteEnabled.addEventListener("change", async () => {
    if (!ready || !siteKey || !storage.available) return;

    // checked = blur on: remove the off marker to enable, write true to disable.
    const enabled = siteEnabled.checked;
    const key = offKey(siteKey);
    const ok = enabled
      ? await storage.remove([key])
      : await storage.set({ [key]: true });

    if (!ok) {
      // Revert the control so the UI never claims a setting that was not saved.
      siteEnabled.checked = !enabled;
      showStatus("Could not save the site setting. Try again.");
      CTV.log("site switch save failed", { siteKey, enabled });
      return;
    }

    disabled = !enabled;
    hideStatus();
    renderSite();
    await refreshExceptions();
  });

  slider.addEventListener("input", () => {
    sliderTouched = true;
    const px = normalizeBlurPx(slider.value);
    render(px);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveBlur(px); }, 150);
  });

  slider.addEventListener("change", () => {
    sliderTouched = true;
    clearTimeout(saveTimer);
    saveBlur(Number(slider.value)); // Fire and forget: the UI never waits on storage.
  });

  resetButton.addEventListener("click", () => {
    sliderTouched = true;
    clearTimeout(saveTimer);
    render(config.DEFAULT_BLUR_PX);
    saveBlur(config.DEFAULT_BLUR_PX);
  });

  clearAllButton.addEventListener("click", clearAllExceptions);
  shortcutButton.addEventListener("click", startCapture);
})();
