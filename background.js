// MV3 background worker: content scripts in frames ask for the tab's top-level
// URL so they can follow the address bar's per-site switch. Host permissions
// let this read sender.tab.url, so the answer is available synchronously.
(() => {
  "use strict";

  const api = globalThis.browser || globalThis.chrome;
  if (!api) return;

  if (api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.type !== "ctv:top-url") return;
      sendResponse({ url: (sender.tab && sender.tab.url) || null });
    });
  }

  // ---- per-tab OFF badge ---------------------------------------------------
  const OFF_PREFIX = "off:";
  const BADGE_TEXT = "OFF";
  const BADGE_BACKGROUND = "#5a6573";
  const BADGE_FOREGROUND = "#ffffff";

  // Same key the popup and content scripts use: host (including port) for
  // http/https/file, the protocol for hostless file pages, no key for any
  // other scheme. Duplicated here so the worker does not import shared.js.
  const siteKeyFromUrl = value => {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:") {
        return parsed.host || parsed.protocol;
      }
    } catch (_) {
      // Not an address we can key a setting on.
    }
    return "";
  };

  const getAction = () => {
    if (!api) return null;
    return api.action || api.browserAction || null;
  };

  const getActiveTab = async () => {
    if (!api || !api.tabs || !api.tabs.query) return null;
    try {
      const tabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
      return (tabs && tabs[0]) || null;
    } catch (_) {
      return null;
    }
  };

  const clearBadge = tabId => {
    const action = getAction();
    if (!action || !action.setBadgeText || tabId == null) return;
    try {
      action.setBadgeText({ text: "", tabId });
    } catch (_) {
      // Badge APIs are optional; never let them break the worker.
    }
  };

  const showBadge = tabId => {
    const action = getAction();
    if (!action || !action.setBadgeText || tabId == null) return;
    try {
      action.setBadgeText({ text: BADGE_TEXT, tabId });
      if (action.setBadgeBackgroundColor) {
        action.setBadgeBackgroundColor({ color: BADGE_BACKGROUND, tabId });
      }
      if (action.setBadgeTextColor) {
        action.setBadgeTextColor({ color: BADGE_FOREGROUND, tabId });
      }
    } catch (_) {
      // Badge APIs are optional; never let them break the worker.
    }
  };

  // Always recompute from storage. The worker can be suspended and restarted
  // at any time, so no badge decision may live only in module memory.
  const refreshBadge = async () => {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) return;
    const key = siteKeyFromUrl(tab.url || "");
    if (!key) {
      // chrome://, about:, extensions and other unreadable URLs have no site
      // key; clear any badge left over from a previous navigation.
      clearBadge(tab.id);
      return;
    }
    const offKey = OFF_PREFIX + key;
    let disabled = false;
    const local = api && api.storage && api.storage.local;
    if (local && local.get) {
      try {
        const data = await local.get(offKey);
        disabled = Boolean(data && data[offKey] === true);
      } catch (_) {
        // A broken storage backend must not throw from an event listener.
      }
    }
    if (disabled) showBadge(tab.id);
    else clearBadge(tab.id);
  };

  const listen = (event, handler) => {
    if (event && typeof event.addListener === "function") event.addListener(handler);
  };

  // ---- keyboard shortcut ---------------------------------------------------
  // The manifests declare Alt+Shift+B as "blur-last-media"; forward it to the
  // active tab's content script, which owns the reveal stack.
  listen(api.commands && api.commands.onCommand, command => {
    if (command !== "blur-last-media") return;
    getActiveTab().then(tab => {
      if (!tab || tab.id == null) return;
      if (!api.tabs || !api.tabs.sendMessage) return;
      try {
        const result = api.tabs.sendMessage(tab.id, { type: "ctv:blur-last" });
        if (result && typeof result.then === "function") result.catch(() => {});
      } catch (_) {
        // No content script in that tab (e.g. chrome://): ignore.
      }
    }).catch(() => {});
  });

  listen(api.runtime && api.runtime.onInstalled, refreshBadge);
  listen(api.runtime && api.runtime.onStartup, refreshBadge);
  listen(api.tabs && api.tabs.onActivated, refreshBadge);
  listen(api.tabs && api.tabs.onUpdated, (tabId, changeInfo) => {
    if (!changeInfo || (!("url" in changeInfo) && !("status" in changeInfo))) return;
    refreshBadge();
  });
  listen(api.storage && api.storage.onChanged, (changes, areaName) => {
    if (areaName && areaName !== "local") return;
    if (!changes) return;
    if (!Object.keys(changes).some(key => key.indexOf(OFF_PREFIX) === 0)) return;
    refreshBadge();
  });
})();
