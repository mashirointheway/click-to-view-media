// Blur engine: marks media, reveals it on a gesture, and blurs it again on the
// same gesture. There are no on-page controls; the gesture model is:
//   - non-video: a plain click reveals a hidden item, Alt+click re-blurs it;
//   - video: Alt+click toggles hidden/revealed (a plain click on a hidden
//     video is swallowed so the player never acts on blurred content).
//
// Layout of this file:
//   1. styles and constants
//   2. per-element state (saved styles and title)
//   3. hide / reveal / reset
//   4. controls (video scrims only; no buttons)
//   5. mutation handling and the batched flush
//   6. click handling
//
// The two rules that keep it cheap: never read layout in the observer
// callback, and never do more than one read pass per frame.
(() => {
  "use strict";

  const CTV = globalThis.CTV;
  if (!CTV || CTV.mediaLoaded) return;
  CTV.mediaLoaded = true;

  const { config } = CTV;

  const MARK = "data-click-to-view-media";
  const REVEALED = "data-click-to-view-revealed";
  const BG_MARK = "data-click-to-view-bg";
  const SCRIM_ATTR = "data-click-to-view-scrim";
  const PENDING_ATTR = "data-click-to-view-pending";
  const STYLE_ID = "click-to-view-media-style";
  const SVG_NS = "http://www.w3.org/2000/svg";

  const MEDIA_SELECTOR = "img, video, input[type='image'], image";
  const BG_TAGS = new Set(["div", "span", "header", "section", "article", "li", "td", "th", "figure"]);

  // Only elements likely to use a CSS background image are checked with
  // getComputedStyle, so the page's whole style sheet is not resolved.
  const EMOTE_HINT_SELECTOR = [
    '[class*="emote" i]',
    '[class*="emoji" i]',
    '[alt*="emote" i]',
    '[alt*="emoji" i]'
  ].join(", ");

  const INTERACTIVE_SELECTOR = [
    "a[href]",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    "label",
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    "[onclick]"
  ].join(", ");

  const BG_CANDIDATE_SELECTOR = [
    '[style*="background-image"]',
    '[data-testid*="avatar" i]',
    '[data-testid*="banner" i]',
    '[data-testid*="profile" i]',
    '[class*="avatar" i]',
    '[class*="banner" i]',
    '[class*="profile" i]',
    '[class*="photo" i]',
    '[class*="thumb" i]',
    '[class*="image" i]',
    EMOTE_HINT_SELECTOR,
    '[role="img"]'
  ].join(", ");

  const BLUR = `blur(var(--click-to-view-blur, ${config.DEFAULT_BLUR_PX}px))`;
  const HIDDEN_TITLE = "Click to reveal this media";
  const HIDDEN_VIDEO_TITLE = "Alt+click to reveal this video";

  function hiddenTitleFor(el) {
    return el.localName === "video" ? HIDDEN_VIDEO_TITLE : HIDDEN_TITLE;
  }

  // What we write on every hidden element. Kept in one place so the inline
  // values and the checks that recognise them cannot drift apart.
  //
  // Video is the exception in the page: a scrim sibling covers the whole box
  // (section 4), so the element itself is not filtered and playback is never
  // touched. The one exception is fullscreen, where a sibling cannot reach the
  // top layer: an inline filter is applied there and removed on exit.
  const HIDDEN_STYLE = Object.freeze({
    filter: BLUR,
    opacity: "0.12",
    cursor: "pointer",
    transition: "none"
  });
  const VIDEO_HIDDEN_STYLE = Object.freeze({
    cursor: "pointer",
    transition: "none"
  });

  function hiddenStyleFor(el) {
    return el.localName === "video" ? VIDEO_HIDDEN_STYLE : HIDDEN_STYLE;
  }

  const requestFrame = typeof requestAnimationFrame === "function"
    ? callback => requestAnimationFrame(callback)
    : callback => setTimeout(callback, 16);

  // The player can act on any of these, so the whole press is swallowed for
  // the reveal gesture on a hidden video. Without it the page pauses a playing
  // video on the same click. A revealed video keeps every press.
  const PRESS_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup"];

  const SETTLE_TIMEOUT_MS = 1000;

  // ---- 1. styles -----------------------------------------------------------

  const CSS = `
    :root { --click-to-view-blur: ${config.DEFAULT_BLUR_PX}px; }
    /* document_start runs before the first settings read. Mask media until we
       know whether this site is switched off, so a disabled site never flashes
       unblurred (or blurred) content while storage is being read. */
    html[${PENDING_ATTR}] img,
    html[${PENDING_ATTR}] video,
    html[${PENDING_ATTR}] input[type="image"],
    html[${PENDING_ATTR}] image,
    html[${PENDING_ATTR}] [style*="background-image"],
    html[${PENDING_ATTR}] [${BG_MARK}] {
      filter: ${BLUR} !important;
      opacity: .12 !important;
    }
    /* Class-based CSS backgrounds cannot be identified by a selector, so they
       only get masked once the first scan marks them with BG_MARK. */
    [${MARK}="hidden"]:not(video) {
      filter: ${BLUR} !important;
      opacity: .12 !important;
      cursor: pointer !important;
    }
    video[${MARK}="hidden"] {
      visibility: visible !important;
      cursor: pointer !important;
    }
    [${MARK}="hidden"]::selection { background: transparent; }
    /* The cover blurs the whole video box from the page. It is a sibling, so
       fullscreen/PiP need their own handling: see handleFullscreenChange(). */
    [${SCRIM_ATTR}] {
      position: absolute !important;
      z-index: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      background: rgba(10, 12, 16, .16) !important;
      -webkit-backdrop-filter: ${BLUR} !important;
      backdrop-filter: ${BLUR} !important;
      pointer-events: none !important;
    }
    @supports not (backdrop-filter: blur(1px)) {
      [${SCRIM_ATTR}] { background: rgb(10, 12, 16) !important; }
    }
    /* High-contrast mode can drop the blur effect; hide the media outright
       instead of leaving it readable. A video's cover becomes opaque; the
       element itself is faded only by the temporary fullscreen mask. */
    @media (forced-colors: active) {
      html[${PENDING_ATTR}] img,
      html[${PENDING_ATTR}] video,
      html[${PENDING_ATTR}] input[type="image"],
      html[${PENDING_ATTR}] image,
      html[${PENDING_ATTR}] [style*="background-image"] { filter: none !important; opacity: 0 !important; }
      [${MARK}="hidden"]:not(video) { filter: none !important; opacity: 0 !important; }
      [${SCRIM_ATTR}] { background: Canvas !important; }
    }
  `;

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;

  // Chrome can run document_start scripts before the parser creates <html>.
  // Appending the style to `document` at that point makes it the document
  // element and breaks the page, so wait for the real root instead. The same
  // root carries the pending mask until the settings read settles.
  let mountAttempts = 0;
  let pendingWanted = true;
  function mountStyle() {
    const root = document.documentElement;
    if (!root) {
      if (mountAttempts++ < 100) setTimeout(mountStyle, 0);
      return;
    }
    if (!style.isConnected) root.appendChild(style);
    if (pendingWanted) root.setAttribute(PENDING_ATTR, "");
  }
  mountStyle();

  function clearPending() {
    pendingWanted = false;
    if (document.documentElement) document.documentElement.removeAttribute(PENDING_ATTR);
  }

  // Document styles do not cross shadow boundaries, so every shadow root gets
  // its own copy (adopted sheet where supported, a <style> otherwise).
  let overlaySheet = null;
  if (typeof CSSStyleSheet === "function" && "replaceSync" in CSSStyleSheet.prototype) {
    try {
      overlaySheet = new CSSStyleSheet();
      overlaySheet.replaceSync(CSS);
    } catch (_) {
      overlaySheet = null;
    }
  }

  const styledRoots = new WeakSet();
  function styleShadowRoot(root) {
    if (!root || root === document || styledRoots.has(root)) return;
    styledRoots.add(root);
    if (overlaySheet && "adoptedStyleSheets" in root) {
      try {
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, overlaySheet];
        return;
      } catch (_) {
        // Fall through to a style element.
      }
    }
    const node = document.createElement("style");
    node.textContent = CSS;
    root.appendChild(node);
  }

  function applyBlurPx(value) {
    const px = CTV.normalizeBlurPx(value);
    if (document.documentElement) {
      document.documentElement.style.setProperty("--click-to-view-blur", `${px}px`);
    }
  }

  // ---- 2. per-element state ------------------------------------------------

  // el -> { title, styles: { prop: [value, priority] } }
  const hiddenState = new WeakMap();
  // Media is only touched after settings and the top-site lookup settle, so a
  // disabled site never flashes the blur on load.
  let settingsReady = false;

  // Reveal order for the "blur last revealed" command. It is also a lookup for
  // Alt+click when a revealed video sits under a player overlay.
  const revealedStack = [];

  function forgetRevealed(el) {
    const index = revealedStack.lastIndexOf(el);
    if (index !== -1) revealedStack.splice(index, 1);
  }

  // Fullscreen and PiP put a video in the browser's top layer, where a sibling
  // scrim cannot cover it. Save the page's inline values so leaving fullscreen
  // restores only what we changed, not the page's own styles.
  const fullscreenMasks = new WeakMap();
  // A small set of masked videos lets fullscreenchange clean up ones that were
  // revealed while still fullscreen (and no longer match the hidden selector).
  const fullscreenMasked = new Set();
  const FULLSCREEN_HIDDEN_STYLE = Object.freeze({
    filter: BLUR,
    opacity: "0.12",
    transition: "none"
  });

  function videoInFullscreen(video) {
    const full = document.fullscreenElement;
    if (!full) return false;
    if (full === video || (full.contains && full.contains(video))) return true;
    // contains() does not cross a shadow boundary. Walk up every host: a
    // fullscreen ancestor host still shows the video nested inside it.
    let node = video;
    while (node) {
      const root = node.getRootNode ? node.getRootNode() : null;
      if (!root || root === document) return false;
      const host = root.host;
      if (!host) return false;
      if (host === full || (full.contains && full.contains(host))) return true;
      node = host;
    }
    return false;
  }

  function applyFullscreenMask(video) {
    let saved = fullscreenMasks.get(video);
    if (!saved) {
      saved = {};
      for (const prop of Object.keys(FULLSCREEN_HIDDEN_STYLE)) {
        saved[prop] = [video.style.getPropertyValue(prop), video.style.getPropertyPriority(prop)];
      }
      fullscreenMasks.set(video, saved);
    }
    fullscreenMasked.add(video);
    for (const prop of Object.keys(FULLSCREEN_HIDDEN_STYLE)) {
      video.style.setProperty(prop, FULLSCREEN_HIDDEN_STYLE[prop], "important");
    }
  }

  function clearFullscreenMask(video) {
    const saved = fullscreenMasks.get(video);
    if (!saved) return;
    fullscreenMasks.delete(video);
    fullscreenMasked.delete(video);
    for (const prop of Object.keys(FULLSCREEN_HIDDEN_STYLE)) {
      // The page may have replaced our value while we were masked; leave it be.
      if (video.style.getPropertyValue(prop) !== FULLSCREEN_HIDDEN_STYLE[prop]) continue;
      const [value, priority] = saved[prop];
      if (value) video.style.setProperty(prop, value, priority);
      else video.style.removeProperty(prop);
    }
  }

  function syncFullscreenMask(video) {
    if (!CTV.state.disabled && video.getAttribute(MARK) === "hidden" && videoInFullscreen(video)) {
      applyFullscreenMask(video);
    } else {
      clearFullscreenMask(video);
    }
  }

  function handleFullscreenChange() {
    const seen = new Set();
    for (const root of knownRoots) {
      if (root !== document && !root.isConnected) continue;
      for (const video of root.querySelectorAll(`video[${MARK}="hidden"]`)) {
        if (seen.has(video)) continue;
        seen.add(video);
        syncFullscreenMask(video);
      }
    }
    // A video revealed while fullscreen no longer matches the hidden selector,
    // but its temporary filter still has to come off.
    for (const video of fullscreenMasked) {
      if (seen.has(video)) continue;
      syncFullscreenMask(video);
    }
  }

  function handleEnterPictureInPicture(event) {
    if (!settingsReady || CTV.state.disabled) return;
    const video = event.target instanceof Element && event.target.localName === "video"
      ? event.target : null;
    if (!video || video.getAttribute(MARK) !== "hidden") return;
    const exit = document.exitPictureInPicture;
    if (typeof exit !== "function") return;
    try {
      const result = exit.call(document);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (_) {}
    // Stay hidden: a forced PiP must not reveal the video's content.
  }

  function remember(el) {
    let state = hiddenState.get(el);
    if (state) return state;

    const style = hiddenStyleFor(el);
    const styles = {};
    for (const prop of Object.keys(style)) {
      styles[prop] = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
    }

    state = { title: el.getAttribute("title"), styles };
    hiddenState.set(el, state);
    return state;
  }

  // The page changed one of our inline values while the media was hidden.
  // Treat its value as the new baseline so revealing restores the page's
  // update instead of the value we remembered before hiding.
  function refreshHiddenSnapshot(el, state) {
    const style = hiddenStyleFor(el);
    for (const prop of Object.keys(style)) {
      const value = el.style.getPropertyValue(prop);
      if (value === style[prop]) continue;
      state.styles[prop] = [value, el.style.getPropertyPriority(prop)];
    }
  }

  function setHiddenStyle(el) {
    const style = hiddenStyleFor(el);
    for (const prop of Object.keys(style)) {
      const value = style[prop];
      if (el.style.getPropertyValue(prop) === value && el.style.getPropertyPriority(prop) === "important") continue;
      el.style.setProperty(prop, value, "important");
    }
  }

  function hiddenStyleIsApplied(el) {
    const style = hiddenStyleFor(el);
    for (const prop of Object.keys(style)) {
      if (el.style.getPropertyValue(prop) !== style[prop]) return false;
      if (el.style.getPropertyPriority(prop) !== "important") return false;
    }
    return true;
  }

  function restoreHiddenStyle(el, state) {
    const style = hiddenStyleFor(el);
    for (const prop of Object.keys(style)) {
      // If the page replaced our value while the media was hidden, the page
      // owns it now; restoring the old value would undo the page's update.
      if (el.style.getPropertyValue(prop) !== style[prop]) continue;
      const [value, priority] = state.styles[prop] || ["", ""];
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    }
  }

  function restoreTitle(el, state) {
    if (el.getAttribute("title") !== hiddenTitleFor(el)) return;
    if (state.title === null) el.removeAttribute("title");
    else el.setAttribute("title", state.title);
  }

  // ---- 3. hide / reveal / reset --------------------------------------------

  function isMediaElement(el) {
    const tag = el.localName;
    if (tag === "img" || tag === "video" || tag === "image") return true;
    return tag === "input" && el.type === "image";
  }

  // Cheap rejection before the expensive getComputedStyle + rect work.
  function bgPrecheck(el) {
    if (!el || !el.isConnected) return false;
    if (!BG_TAGS.has(el.localName)) return false;
    if (el.childElementCount > 0) return false;
    const text = el.textContent;
    return !(text && text.trim());
  }

  function isBackgroundImage(el, rect) {
    if (!bgPrecheck(el)) return false;

    let backgroundImage = "";
    try {
      backgroundImage = getComputedStyle(el).backgroundImage;
    } catch (_) {
      return false;
    }
    if (!backgroundImage || backgroundImage === "none" || !/url\(/i.test(backgroundImage)) return false;

    // Emotes can be 16-32px background images, so they get a lower floor than
    // avatars and thumbnails.
    const box = rect || el.getBoundingClientRect();
    const minSize = el.matches(EMOTE_HINT_SELECTOR) ? 8 : 16;
    return box.width >= minSize && box.height >= minSize;
  }

  function hide(el, rect) {
    if (!settingsReady || CTV.state.disabled) return;
    if (!(el instanceof Element) || el.hasAttribute(REVEALED)) return;

    if (el.hasAttribute(MARK)) {
      // Keep inline hiding in place if a site rewrites the element's styles.
      if ((isMediaElement(el) || el.hasAttribute(BG_MARK)) && !hiddenStyleIsApplied(el)) {
        const state = hiddenState.get(el);
        if (state) refreshHiddenSnapshot(el, state);
        setHiddenStyle(el);
      }
      // A DOM move drops the old record in cleanupRemoved(). Re-watch so the
      // cover comes back with the video in its new container.
      if (el.localName === "video" && !overlayRecords.has(el)) watchOverlay(el);
      return;
    }

    const media = isMediaElement(el);
    if (!media && !isBackgroundImage(el, rect)) return;

    remember(el);
    if (!media) el.setAttribute(BG_MARK, "hidden");
    el.setAttribute(MARK, "hidden");
    el.setAttribute("title", hiddenTitleFor(el));
    setHiddenStyle(el);
    if (el.localName === "video") watchOverlay(el);
  }

  function resetElement(el) {
    const state = hiddenState.get(el);
    if (el.localName === "video") clearFullscreenMask(el);
    el.removeAttribute(MARK);
    el.removeAttribute(BG_MARK);
    el.removeAttribute(REVEALED);
    removeOverlay(el);
    unwatchOverlay(el);
    forgetRevealed(el);
    if (!state) return;
    restoreTitle(el, state);
    restoreHiddenStyle(el, state);
    hiddenState.delete(el);
  }

  function revealElement(el) {
    revealOne(el);
  }

  function revealOne(el) {
    if (el.localName === "video") clearFullscreenMask(el);
    forgetRevealed(el);
    revealedStack.push(el);
    el.setAttribute(REVEALED, "true");
    el.removeAttribute(MARK);
    el.removeAttribute(BG_MARK);
    removeOverlay(el);
    unwatchOverlay(el);

    const state = hiddenState.get(el);
    if (state) {
      restoreTitle(el, state);
      restoreHiddenStyle(el, state);
      hiddenState.delete(el);
    }
  }

  function unrevealElement(el) {
    forgetRevealed(el);
    unrevealOne(el);
  }

  function unrevealOne(el) {
    el.removeAttribute(REVEALED);
    hide(el);
    // A video can still be fullscreen when it is hidden again.
    if (el.localName === "video") syncFullscreenMask(el);
  }

  // ---- 4. controls ---------------------------------------------------------

  // Hidden videos get a full-rect scrim. There are no on-page buttons: the
  // reveal and re-blur gestures live entirely in the click listener.
  const overlayRecords = new Map();
  const overlayQueue = new Set();
  const overlayContainers = new Map();

  const overlayResizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(entries => {
        const records = [];
        for (const entry of entries) {
          const el = entry.target;
          const record = overlayRecords.get(el);
          if (record) {
            records.push(record);
          } else if (shouldCoverVideo(el)) {
            // Media that was too small to lay out may have grown.
            queueOverlay(el);
          }
        }
        positionRecords(records);
      })
    : null;

  // Only hidden videos are observed: the scrim has to follow their rect.
  function watchOverlay(el) {
    if (el.localName !== "video") return;
    if (overlayResizeObserver) overlayResizeObserver.observe(el);
    queueOverlay(el);
  }

  function unwatchOverlay(el) {
    if (overlayResizeObserver) overlayResizeObserver.unobserve(el);
  }

  // A control inside a link, button, <picture> or SVG tree would be invalid
  // markup or could steal the page's handling. Keep walking to an HTML box;
  // body/html are allowed as hosts but never given a positioning context.
  function usableContainer(node) {
    return Boolean(node) && node !== document && node.namespaceURI !== SVG_NS &&
      node.localName !== "picture" && !(node.matches && node.matches(INTERACTIVE_SELECTOR));
  }

  function overlayContainerFor(el) {
    let container = el.parentElement;
    let depth = 0;
    let hitLimit = false;
    // A media element directly under a shadow root has no parentElement.
    let reachedRoot = !container && Boolean(el.parentNode && el.parentNode.host);
    while (container && container !== document.documentElement) {
      if (depth++ >= 10) {
        hitLimit = true;
        break;
      }
      let display = "";
      try {
        display = getComputedStyle(container).display;
      } catch (_) {}
      if (display === "contents") {
        container = container.parentElement;
        if (!container) reachedRoot = true;
        continue;
      }
      if (!usableContainer(container)) {
        container = container.parentElement;
        if (!container) reachedRoot = true;
        continue;
      }
      break;
    }
    if (!hitLimit && container && usableContainer(container)) return container;
    // At the depth limit a link/button must not become the host. If the walk
    // simply ran out of elements inside a shadow tree, host the control there.
    if (!hitLimit && reachedRoot) {
      const root = el.getRootNode ? el.getRootNode() : null;
      if (root && root !== document && root.host) return root;
    }
    return document.body || document.documentElement || null;
  }

  // Controls are absolutely positioned inside the media's container, so a
  // static container needs a positioning context. Body and html are never
  // touched: only when they are static do their controls use document
  // coordinates. A positioned body/html anchors the control to its own box.
  function acquireOverlayContainer(container) {
    let entry = overlayContainers.get(container);
    if (entry) {
      entry.count++;
      return entry;
    }
    entry = { count: 1, changed: false, position: "", priority: "" };
    let computed = null;
    try {
      computed = getComputedStyle(container);
    } catch (_) {}
    const documentHost = container === document.body || container === document.documentElement;
    entry.documentAnchored = documentHost && Boolean(computed && computed.position === "static");
    if (computed && computed.position === "static" && !documentHost) {
      entry.changed = true;
      entry.position = container.style.getPropertyValue("position");
      entry.priority = container.style.getPropertyPriority("position");
      container.style.setProperty("position", "relative");
    }
    overlayContainers.set(container, entry);
    return entry;
  }

  function releaseOverlayContainer(record) {
    const entry = record.containerEntry;
    const container = record.container;
    if (!entry || !container) return;
    // Clear first: a failed repair can release a record twice.
    record.containerEntry = null;
    entry.count--;
    if (entry.count > 0) return;
    overlayContainers.delete(container);
    if (!entry.changed) return;
    if (entry.position) container.style.setProperty("position", entry.position, entry.priority);
    else container.style.removeProperty("position");
  }

  function measureContainer(record) {
    let computed = null;
    try {
      computed = getComputedStyle(record.container);
    } catch (_) {}
    record.borderLeft = computed ? parseFloat(computed.borderLeftWidth) || 0 : 0;
    record.borderTop = computed ? parseFloat(computed.borderTopWidth) || 0 : 0;
  }

  // A video is covered at every size: its content has to stay hidden even in a
  // small player.
  function shouldCoverVideo(el) {
    return el.localName === "video" &&
      !CTV.state.disabled &&
      el.isConnected &&
      !el.hasAttribute(REVEALED) &&
      el.getAttribute(MARK) === "hidden";
  }

  // Static body/html have no positioning context, so their controls use
  // document coordinates. A positioned body/html is measured like any other
  // container; inner scrollers use their own scroll offsets.
  function controlOrigin(record, mediaRect, containerRect) {
    const container = record.container;
    if (record.containerEntry && record.containerEntry.documentAnchored) {
      return {
        left: mediaRect.left + (window.pageXOffset || window.scrollX || 0),
        top: mediaRect.top + (window.pageYOffset || window.scrollY || 0)
      };
    }
    // The container-rect difference already accounts for page scroll here.
    // Only a real inner scroller contributes its own offset; html uses none.
    const scrollLeft = container === document.documentElement ? 0 : (container.scrollLeft || 0);
    const scrollTop = container === document.documentElement ? 0 : (container.scrollTop || 0);
    return {
      left: mediaRect.left - containerRect.left - record.borderLeft + scrollLeft,
      top: mediaRect.top - containerRect.top - record.borderTop + scrollTop
    };
  }

  function applyPosition(record, mediaRect, containerRect) {
    const { scrim } = record;
    const origin = controlOrigin(record, mediaRect, containerRect);
    // Every non-zero box stays fully covered. A short video is no exception:
    // there is no control-strip reserve to peek through.
    const showScrim = Boolean(scrim) && mediaRect.width > 0 && mediaRect.height > 0;
    const key = `${origin.left}|${origin.top}|${mediaRect.width}|${mediaRect.height}|${showScrim}`;
    if (record.lastKey === key) return;
    record.lastKey = key;
    if (!scrim) return;
    scrim.style.display = showScrim ? "block" : "none";
    if (showScrim) {
      scrim.style.left = `${origin.left}px`;
      scrim.style.top = `${origin.top}px`;
      scrim.style.width = `${mediaRect.width}px`;
      scrim.style.height = `${mediaRect.height}px`;
    }
  }

  // All layout reads happen before any style write, both for a single flush
  // and for the combined scroll/resize pass.
  function readControl(record) {
    const result = { record, mediaRect: null, containerRect: null };
    const { media, container } = record;
    if (!media.isConnected || !container || container.isConnected === false) return result;
    const mediaRect = media.getBoundingClientRect();
    if (!mediaRect.width || !mediaRect.height) return result;
    result.mediaRect = mediaRect;
    // A shadow root has no box of its own; its host is the containing block.
    result.containerRect = container.getBoundingClientRect
      ? container.getBoundingClientRect()
      : (container.host && container.host.getBoundingClientRect
        ? container.host.getBoundingClientRect()
        : { left: 0, top: 0 });
    return result;
  }

  function setRecordVisible(record, visible) {
    record.lastKey = "";
    if (record.scrim) record.scrim.style.display = visible ? "block" : "none";
  }

  function writeScrim(measurement) {
    const { record, mediaRect, containerRect } = measurement;
    if (!mediaRect) setRecordVisible(record, false);
    else applyPosition(record, mediaRect, containerRect);
  }

  function positionRecords(records) {
    if (!records.length) return;
    const reads = records.map(readControl);
    for (const measurement of reads) writeScrim(measurement);
  }

  // Scroll (including inner scrollers via capture) and resize move every scrim
  // in the same frame, with one read pass for all of them.
  let repositionFrame = 0;
  function scheduleReposition() {
    if (repositionFrame) return;
    if (!overlayRecords.size) return;
    repositionFrame = requestFrame(() => {
      repositionFrame = 0;
      if (!overlayRecords.size) return;
      positionRecords([...overlayRecords.values()]);
    });
  }

  function createScrim(record) {
    const scrim = document.createElement("div");
    scrim.setAttribute(SCRIM_ATTR, "");
    scrim.setAttribute("aria-hidden", "true");
    scrim.style.display = "none";
    record.scrim = scrim;
    record.container.appendChild(scrim);
  }

  function createOverlay(media) {
    const container = overlayContainerFor(media);
    if (!container) return null;

    const record = {
      media,
      scrim: null,
      container,
      containerEntry: null,
      borderLeft: 0,
      borderTop: 0,
      lastKey: ""
    };
    record.containerEntry = acquireOverlayContainer(container);
    overlayRecords.set(media, record);
    measureContainer(record);
    if (overlayResizeObserver) overlayResizeObserver.observe(media);
    createScrim(record);
    positionRecords([record]);
    return record;
  }

  // A moved video drops its record in cleanupRemoved(). Re-watch it so the
  // cover comes back in the new container.
  function rewatchHiddenOverlays() {
    const seen = new Set();
    for (const root of knownRoots) {
      if (root !== document && !root.isConnected) continue;
      for (const video of root.querySelectorAll(`video[${MARK}="hidden"]`)) {
        if (seen.has(video)) continue;
        seen.add(video);
        if (!overlayRecords.has(video)) watchOverlay(video);
      }
    }
  }

  function removeOverlay(el) {
    const record = overlayRecords.get(el);
    if (!record) return;
    overlayRecords.delete(el);
    overlayQueue.delete(el);
    if (overlayResizeObserver) overlayResizeObserver.unobserve(el);
    if (record.scrim) record.scrim.remove();
    releaseOverlayContainer(record);
  }

  function removeAllOverlays() {
    if (overlayResizeObserver) overlayResizeObserver.disconnect();
    for (const [media, record] of overlayRecords) {
      if (overlayResizeObserver) overlayResizeObserver.unobserve(media);
      if (record.scrim) record.scrim.remove();
      releaseOverlayContainer(record);
    }
    overlayRecords.clear();
    overlayQueue.clear();
  }

  function ensureOverlay(el) {
    if (!shouldCoverVideo(el)) {
      removeOverlay(el);
      return null;
    }
    let record = overlayRecords.get(el);
    if (!record) {
      record = createOverlay(el);
      if (!record) return null;
    } else {
      if (record.scrim && !record.scrim.isConnected) {
        record.container.appendChild(record.scrim);
        record.lastKey = "";
        positionRecords([record]);
      }
    }
    return record;
  }

  // Site re-renders can replace the container or drop the video entirely.
  function repairOverlays() {
    for (const [media, record] of overlayRecords) {
      if (!media.isConnected) {
        removeOverlay(media);
        continue;
      }
      if (record.container && record.container.isConnected !== false && record.container.contains(media)) {
        if (record.scrim && !record.scrim.isConnected) {
          record.container.appendChild(record.scrim);
          record.lastKey = "";
          positionRecords([record]);
        }
        continue;
      }
      releaseOverlayContainer(record);
      const container = overlayContainerFor(media);
      if (!container) {
        removeOverlay(media);
        continue;
      }
      record.container = container;
      record.containerEntry = acquireOverlayContainer(container);
      measureContainer(record);
      record.lastKey = "";
      if (record.scrim) container.appendChild(record.scrim);
      positionRecords([record]);
    }
  }

  function queueOverlay(el) {
    overlayQueue.add(el);
    schedule();
  }

  // ---- 5. mutation handling ------------------------------------------------

  const pendingHide = new Set();
  const pendingScan = new Set();
  let needsRepair = false;
  let frame = 0;

  function schedule() {
    if (frame) return;
    frame = requestFrame(flush);
  }

  function scan(root, { shadowRoots = true } = {}) {
    if (!root || !root.querySelectorAll) return;

    if (root.matches && (root.matches(MEDIA_SELECTOR) || root.matches(BG_CANDIDATE_SELECTOR))) {
      hide(root);
    }

    // Read first: the background-image check is the only one that needs
    // layout, so measure every candidate before touching any element.
    const candidates = root.querySelectorAll(BG_CANDIDATE_SELECTOR);
    const rects = new Map();
    for (const el of candidates) {
      if (!bgPrecheck(el)) continue;
      try {
        rects.set(el, el.getBoundingClientRect());
      } catch (_) {}
    }

    for (const el of root.querySelectorAll(MEDIA_SELECTOR)) hide(el);
    for (const el of candidates) hide(el, rects.get(el));

    if (!shadowRoots) return;
    const doc = root.ownerDocument || (root.nodeType === Node.DOCUMENT_NODE ? root : document);
    let walker;
    try {
      walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    } catch (_) {
      return;
    }
    const budget = root === document || root === document.documentElement ? 20000 : 2000;
    let inspected = 0;
    while (walker.nextNode()) {
      const el = walker.currentNode;
      if (el.shadowRoot) {
        styleShadowRoot(el.shadowRoot);
        scan(el.shadowRoot);
        observeRoot(el.shadowRoot);
      }
      if (++inspected >= budget) break;
    }
  }

  // Hide freshly inserted images and videos in the observer callback so they
  // never paint unblurred. Background candidates are left to the frame scan:
  // testing them here would force a synchronous layout on every insertion.
  const IMMEDIATE_MEDIA_LIMIT = 200;
  const IMMEDIATE_CHILD_LIMIT = 200;

  function hideMediaImmediately(node) {
    if (node.matches(MEDIA_SELECTOR)) hide(node);
    if (node.childElementCount === 0 || node.childElementCount > IMMEDIATE_CHILD_LIMIT) return;
    const media = node.querySelectorAll(MEDIA_SELECTOR);
    const limit = Math.min(media.length, IMMEDIATE_MEDIA_LIMIT);
    for (let i = 0; i < limit; i++) hide(media[i]);
  }

  function cleanupRemoved(node) {
    // Detached videos must not linger in the fullscreen-mask set.
    if (node.localName === "video") clearFullscreenMask(node);
    node.querySelectorAll("video").forEach(clearFullscreenMask);
    if (overlayRecords.has(node)) {
      removeOverlay(node);
      needsRepair = true;
    }
    unwatchOverlay(node);
    node.querySelectorAll(`[${MARK}], [${REVEALED}]`).forEach(el => {
      if (overlayRecords.has(el)) {
        removeOverlay(el);
        needsRepair = true;
      }
      unwatchOverlay(el);
    });
  }

  function handleRecords(records) {
    for (const record of records) {
      if (record.type === "childList") {
        // Removals first: a moved element appears in both lists, and its old
        // overlay record must be dropped before the new container is seen.
        for (const node of record.removedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) cleanupRemoved(node);
        }
        for (const node of record.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          hideMediaImmediately(node);
          pendingScan.add(node);
          if (node.shadowRoot) {
            styleShadowRoot(node.shadowRoot);
            observeRoot(node.shadowRoot);
            pendingScan.add(node.shadowRoot);
          }
        }
      } else if (record.type === "attributes") {
        const el = record.target;
        if (!(el instanceof Element)) continue;
        // New source content must never be shown just because the item was
        // revealed earlier: the site swapped the image behind our back.
        if (el.hasAttribute(REVEALED)) {
          if (["src", "srcset", "poster"].includes(record.attributeName)) unrevealElement(el);
          continue;
        }
        if (record.attributeName === MARK) {
          // If the page removes our marker, put it back.
          if (!el.hasAttribute(MARK)) pendingHide.add(el);
          continue;
        }
        // Skip unrelated elements: the observer sees every class and style
        // change on the page, but only media and background candidates can
        // become hidden.
        if (!el.matches(MEDIA_SELECTOR) && !el.matches(BG_CANDIDATE_SELECTOR) && !el.hasAttribute(MARK)) continue;
        pendingHide.add(el);
      }
    }
    schedule();
  }

  function flush() {
    frame = 0;

    const hides = [...pendingHide];
    pendingHide.clear();
    const scans = [...pendingScan];
    pendingScan.clear();
    if (needsRepair) {
      needsRepair = false;
      rewatchHiddenOverlays();
    }
    const overlays = [...overlayQueue];
    overlayQueue.clear();

    // Read phase.
    const rects = new Map();
    for (const el of hides) {
      if (!bgPrecheck(el)) continue;
      try {
        rects.set(el, el.getBoundingClientRect());
      } catch (_) {}
    }

    // Write phase.
    for (const el of hides) hide(el, rects.get(el));
    for (const root of scans) {
      if (root.isConnected) scan(root);
    }

    const records = [];
    for (const el of overlays) {
      const record = ensureOverlay(el);
      if (record) records.push(record);
    }
    positionRecords(records);
    // Repairing walks every record, so only do it when a cover changed, new
    // DOM landed, or a node was removed; maintain() covers everything else.
    if (overlays.length || scans.length) {
      repairOverlays();
    }
  }

  const observer = new MutationObserver(handleRecords);

  const knownRoots = new Set([document]);
  const observedRoots = new WeakSet();

  function observeRoot(root) {
    if (!root) return;
    // Keep the root reachable for a site-wide disable even when it is being
    // re-observed after a disconnect.
    knownRoots.add(root);
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    styleShadowRoot(root);
    try {
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["src", "srcset", "poster", "class", "style", "controls", MARK]
      });
    } catch (error) {
      CTV.log("could not observe root", error);
    }
    // Clicks and presses inside a shadow root are handled by the root itself,
    // so media there still toggles when the event is not composed.
    if (root !== document) {
      try {
        root.addEventListener("click", handleMediaClick, true);
        root.addEventListener("scroll", scheduleReposition, true);
        for (const type of PRESS_EVENTS) root.addEventListener(type, handleMediaPress, true);
      } catch (_) {}
    }
  }

  // ---- 6. click handling ---------------------------------------------------

  // The gesture model:
  //   - a plain click reveals non-video media and is consumed, so a wrapping
  //     link or button does not also activate;
  //   - Alt+click toggles any media and always belongs to us;
  //   - a revealed item otherwise behaves like normal page content.
  function findMediaFromEvent(event) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    for (const node of path) {
      if (node instanceof Element && (node.hasAttribute(REVEALED) || node.getAttribute(MARK) === "hidden")) {
        return node;
      }
    }
    let el = event.target instanceof Element ? event.target : (event.target && event.target.parentElement);
    while (el) {
      if (el.hasAttribute(REVEALED) || el.getAttribute(MARK) === "hidden") return el;
      if (el.parentElement) {
        el = el.parentElement;
      } else {
        const root = el.getRootNode ? el.getRootNode() : null;
        el = root && root.host ? root.host : null;
      }
    }
    return null;
  }

  function consumeEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  // A player's own overlay can sit above a video, so the click never crosses
  // it and the path lookup above finds nothing. The deliberate Alt+click
  // gesture falls back to a box hit-test on videos we already track. A plain
  // click never uses this fallback, so a page control drawn over a video keeps
  // working.
  function videoAtPoint(event, candidates) {
    const x = event.clientX;
    const y = event.clientY;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    for (const el of candidates) {
      if (!(el instanceof Element) || el.localName !== "video" || !el.isConnected) continue;
      let rect;
      try {
        rect = el.getBoundingClientRect();
      } catch (_) {
        continue;
      }
      if (rect.width > 0 && rect.height > 0 &&
          x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return el;
      }
    }
    return null;
  }

  // Which hidden video would this press toggle? A hidden video never gives the
  // press to its player, so a reveal press cannot also pause or start it. The
  // box fallback keeps that true for Alt+click through a player overlay.
  function videoForPress(event) {
    if (!settingsReady || CTV.state.disabled) return null;
    if (!(event.target instanceof Element) || event.button) return null;
    const media = findMediaFromEvent(event);
    if (media && media.localName === "video" && media.getAttribute(MARK) === "hidden") return media;
    if (event.altKey) return videoAtPoint(event, overlayRecords.keys());
    return null;
  }

  function handleMediaPress(event) {
    if (!videoForPress(event)) return;
    event.stopImmediatePropagation();
  }

  function handleMediaClick(event) {
    if (!settingsReady || CTV.state.disabled) return;

    const media = findMediaFromEvent(event);

    if (event.altKey) {
      // Alt+click toggles any media, including a video reached through a
      // player overlay that the click path cannot see.
      const target = media ||
        videoAtPoint(event, overlayRecords.keys()) ||
        videoAtPoint(event, revealedStack);
      if (!target) return;
      if (target.getAttribute(MARK) === "hidden") {
        consumeEvent(event);
        revealElement(target);
      } else if (target.hasAttribute(REVEALED)) {
        consumeEvent(event);
        unrevealElement(target);
      }
      return;
    }

    if (!media) return;
    if (media.localName === "video") {
      // A blurred video ignores plain clicks; reveal it with Alt+click.
      if (media.getAttribute(MARK) === "hidden") consumeEvent(event);
      return;
    }
    if (media.getAttribute(MARK) === "hidden") {
      consumeEvent(event);
      revealElement(media);
    }
    // A revealed non-video is normal page content: the click passes through.
  }

  // ---- start ---------------------------------------------------------------

  // Two independent reasons to be off: this frame's own site switch and the
  // top document's (the popup toggles the address bar's site).
  const siteState = { own: false, top: false };
  function syncDisabled() {
    CTV.setDisabled(siteState.own || siteState.top);
  }

  const settings = CTV.watchSiteSettings({
    onBlurPx: applyBlurPx,
    onDisabled: disabled => {
      siteState.own = disabled;
      syncDisabled();
    }
  });

  // Both reads are bounded: a stuck storage or top-key lookup must not leave
  // the page permanently masked or unclickable.
  const startupTasks = [CTV.withTimeout(settings.ready, SETTLE_TIMEOUT_MS, null)];

  if (window.top !== window) {
    startupTasks.push(
      CTV.withTimeout(CTV.getTopSiteKey(), SETTLE_TIMEOUT_MS, "").then(topKey => {
        const ownKey = CTV.siteKeyForLocation(location);
        if (!topKey || topKey === ownKey) return;
        const offKey = CTV.offKey(topKey);
        return CTV.withTimeout(CTV.storage.get({ [offKey]: false }), SETTLE_TIMEOUT_MS, {}).then(data => {
          siteState.top = Boolean(data[offKey]);
          syncDisabled();
          CTV.storage.onChanged(changes => {
            if (!(offKey in changes)) return;
            siteState.top = Boolean(changes[offKey].newValue);
            syncDisabled();
          });
        });
      })
    );
  }

  function disableEverything() {
    for (const root of knownRoots) {
      if (root !== document && !root.isConnected) {
        knownRoots.delete(root);
        continue;
      }
      // Clearing the off switch must also clear revealed state: turning it
      // back on has to re-blur everything, not leave old reveals showing.
      root.querySelectorAll(`[${MARK}], [${REVEALED}]`).forEach(resetElement);
    }
    removeAllOverlays();
    revealedStack.length = 0;
  }

  // Alt+Shift+B (background command): blur the most recently revealed item.
  function blurLastRevealed() {
    if (!settingsReady || CTV.state.disabled) return false;
    while (revealedStack.length) {
      const el = revealedStack[revealedStack.length - 1];
      if (el.isConnected && el.hasAttribute(REVEALED)) {
        unrevealElement(el);
        return true;
      }
      revealedStack.pop();
    }
    return false;
  }

  const runtimeApi = (globalThis.browser || globalThis.chrome || {}).runtime;
  if (runtimeApi && runtimeApi.onMessage && typeof runtimeApi.onMessage.addListener === "function") {
    runtimeApi.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.type !== "ctv:blur-last") return;
      blurLastRevealed();
      if (typeof sendResponse === "function") sendResponse({ ok: true });
    });
  }

  CTV.onDisabledChange(disabled => {
    if (disabled) disableEverything();
    else if (settingsReady) scan(document);
  });

  // Cheap upkeep: put the style back if the page removed it, forget detached
  // roots and covers, and repair scrims whose video is still there.
  function maintain() {
    if (!style.isConnected) mountStyle();
    if (CTV.state.disabled) return;
    for (const root of knownRoots) {
      if (root !== document && !root.isConnected) knownRoots.delete(root);
    }
    for (const media of overlayRecords.keys()) {
      if (!media.isConnected) removeOverlay(media);
    }
    repairOverlays();
    // Transform carousels do not emit scroll or resize; refresh in the same
    // batched pass every few seconds as well.
    scheduleReposition();
  }

  observeRoot(document);
  applyBlurPx(config.DEFAULT_BLUR_PX);

  // The pending mask holds the first paint until the stored settings and the
  // top-site switch are known. A disabled site ends unmasked: hide() refuses
  // to mark anything while the switch is off.
  const startupSettled = Promise.all(startupTasks).then(() => {
    settingsReady = true;
    if (document.readyState === "loading") {
      return CTV.withTimeout(new Promise(resolve => {
        document.addEventListener("DOMContentLoaded", resolve, { once: true });
      }), SETTLE_TIMEOUT_MS);
    }
    return null;
  }).then(() => {
    try {
      scan(document);
    } finally {
      clearPending();
    }
  });

  window.addEventListener("load", () => startupSettled.then(() => scan(document)), { once: true });
  startupSettled.then(() => {
    setTimeout(() => {
      if (!document.hidden) scan(document);
    }, 1500);
  });

  document.addEventListener("click", handleMediaClick, true);
  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("enterpictureinpicture", handleEnterPictureInPicture, true);
  for (const type of PRESS_EVENTS) window.addEventListener(type, handleMediaPress, true);
  window.addEventListener("scroll", scheduleReposition, true);
  window.addEventListener("resize", scheduleReposition);
  setInterval(maintain, 5000);
})();
