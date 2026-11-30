// Optional DOM smoke test: runs the real media engine and popup in jsdom.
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
const mediaSrc = readFileSync(join(repo, "src/media.js"), "utf8");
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

function makeStorage(store) {
  return {
    local: {
      async get(defaults) {
        const out = { ...defaults };
        for (const key of Object.keys(defaults)) if (key in store) out[key] = store[key];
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

function fireChange(win, changes) {
  for (const fn of win.chrome.storage.onChanged.listeners) fn(changes, "local");
}

// ---------------------------------------------------------------- media ----

const SCRIM = "data-click-to-view-scrim";
const MARK = "data-click-to-view-media";
const REVEALED = "data-click-to-view-revealed";
const HIDE = "data-click-to-view-hide";
const SHOW = "data-click-to-view-show";

// A click, optionally an Alt+click (the re-blur / video gesture). Coordinates
// default inside the element boxes defined below.
function clickOn(win, el, { x = 10, y = 100, alt = false } = {}) {
  el.dispatchEvent(new win.MouseEvent("click", {
    bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y, altKey: alt
  }));
}

const altClick = (win, el, options = {}) => clickOn(win, el, { ...options, alt: true });

{
  const store = {};
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <img id="pic" src="a.png" alt="a">
      <div id="bg" class="avatar" style="background-image: url(bg.png)"></div>
      <video id="vid" autoplay preload="auto"></video>
      <a id="link" href="#x"><img id="linked" src="b.png" alt="b"></a>
      <form id="form"><input id="picker" type="image" src="go.png" alt="go"></form>
      <video id="tiny" autoplay></video>
      <svg id="art" width="200" height="200"><image id="svg-pic" href="s.png" x="0" y="0" width="200" height="200"></image></svg>
      <div id="host"></div>
    </body></html>`,
    { url: "https://example.com/page", runScripts: "outside-only", pretendToBeVisual: true }
  );
  const { window } = dom;
  const { document } = window;
  const errors = [];
  window.addEventListener("error", event => errors.push(String(event.error || event.message)));

  window.chrome = {
    storage: makeStorage(store),
    runtime: {
      sendMessage: async () => ({ url: "https://example.com/page" }),
      onMessage: {
        listeners: new Set(),
        addListener(fn) { this.listeners.add(fn); },
        removeListener(fn) { this.listeners.delete(fn); },
      },
    },
  };

  // Distinct boxes keep every scrim identifiable; the tiny video stays tiny so
  // its scrim has to cover a 10px-tall frame.
  const rects = {
    pic: [0, 0, 200, 200],
    bg: [0, 220, 250, 470],
    vid: [0, 500, 300, 800],
    linked: [400, 0, 600, 200],
    picker: [400, 220, 560, 380],
    tiny: [400, 500, 410, 510],
    "shadow-pic": [800, 0, 1000, 200],
    "svg-pic": [1200, 0, 1400, 200],
    "overlap-a": [1000, 0, 1200, 200],
    "overlap-b": [1000, 0, 1200, 200],
  };
  window.Element.prototype.getBoundingClientRect = function () {
    const [left, top, right, bottom] = rects[this.id] || [0, 0, 200, 200];
    return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON() {} };
  };

  const shadowRoot = document.getElementById("host").attachShadow({ mode: "open" });
  shadowRoot.innerHTML = '<img id="shadow-pic" src="c.png" alt="c">';

  window.eval(sharedSrc);
  window.eval(mediaSrc);
  await wait(300);

  console.log("media engine");
  const pic = document.getElementById("pic");
  const vid = document.getElementById("vid");
  const tiny = document.getElementById("tiny");
  const bg = document.getElementById("bg");
  const linked = document.getElementById("linked");
  const link = document.getElementById("link");
  const picker = document.getElementById("picker");
  const svgPic = document.getElementById("svg-pic");
  const shadowPic = shadowRoot.getElementById("shadow-pic");

  const scrimFor = media => [...document.querySelectorAll(`[${SCRIM}]`)]
    .find(node => parseFloat(node.style.left) === media.getBoundingClientRect().left);

  ok(errors.length === 0, `no uncaught errors (${errors.join("; ") || "none"})`);
  ok(!document.documentElement.hasAttribute("data-click-to-view-pending"), "the first-paint mask is cleared after startup");
  ok(pic.getAttribute(MARK) === "hidden", "hidden img is marked");
  ok(pic.style.getPropertyValue("filter").includes("blur"), "hidden img has the blur filter");
  ok(pic.getAttribute("title") === "Click to reveal this media", "hidden img gets the click title");
  ok(!document.querySelector(`[${HIDE}]`), "no Hide button exists anywhere");
  ok(!document.querySelector(`[${SHOW}]`), "no Show button exists anywhere");
  ok(!document.querySelector("[data-click-to-view-overlay]"), "no full-area overlay is ever created");
  ok(vid.getAttribute(MARK) === "hidden", "hidden video is marked");
  ok(vid.getAttribute("title") === "Alt+click to reveal this video", "hidden video explains the Alt+click gesture");
  ok(vid.hasAttribute("autoplay") && vid.getAttribute("preload") === "auto", "video playback attributes are left alone");
  ok(vid.style.getPropertyValue("filter") === "", "the page keeps the hidden video unfiltered; only the scrim covers it");
  ok(vid.style.getPropertyValue("opacity") === "", "the page keeps the hidden video unfaded; the scrim covers it");
  const vidScrim = scrimFor(vid);
  ok(!!vidScrim && vidScrim.style.display === "block", "hidden video gets a full cover instead of a filter");
  ok(!!vidScrim && parseFloat(vidScrim.style.height) === 300, "the cover spans the full video height");
  const tinyScrim = scrimFor(tiny);
  ok(!!tinyScrim && tinyScrim.style.display === "block", "a tiny video's scrim is visible");
  ok(!!tinyScrim && parseFloat(tinyScrim.style.height) === 10, "the tiny video is covered at its full height");
  ok(shadowPic.getAttribute(MARK) === "hidden", "shadow DOM img is marked hidden");
  ok(bg.getAttribute(MARK) === "hidden", "CSS background is marked hidden");

  // Fullscreen/PiP put the video in the top layer, where a sibling scrim
  // cannot cover it. A temporary inline filter takes over there.
  document.fullscreenElement = vid;
  document.dispatchEvent(new window.Event("fullscreenchange"));
  ok(vid.style.getPropertyValue("filter").includes("blur"), "fullscreen hidden video gets our blur filter");
  ok(vid.style.getPropertyValue("opacity") === "0.12", "fullscreen hidden video gets our dimming opacity");
  ok(vid.style.getPropertyValue("transition") === "none", "fullscreen hidden video gets no transition");
  document.fullscreenElement = null;
  document.dispatchEvent(new window.Event("fullscreenchange"));
  ok(vid.style.getPropertyValue("filter") === "", "leaving fullscreen removes our filter");
  ok(vid.style.getPropertyValue("opacity") === "", "leaving fullscreen removes our opacity");

  let pipExits = 0;
  document.exitPictureInPicture = () => { pipExits++; return Promise.resolve(); };
  vid.dispatchEvent(new window.Event("enterpictureinpicture", { bubbles: true }));
  ok(pipExits === 1, "forced PiP on a hidden video exits picture-in-picture");
  ok(vid.getAttribute(MARK) === "hidden", "PiP does not reveal the hidden video");
  delete document.exitPictureInPicture;

  ok(document.body.style.getPropertyValue("position") === "", "body gets no inline position for a video under body");
  ok(document.documentElement.style.getPropertyValue("position") === "", "html gets no inline position either");

  // Non-video media: a plain click is the reveal gesture; it must not reach a
  // wrapping link or button.
  let picClicks = 0;
  pic.addEventListener("click", () => { picClicks++; });
  clickOn(window, pic);
  await wait(50);
  ok(picClicks === 0, "the reveal click is consumed and does not reach the page");
  ok(pic.getAttribute(REVEALED) === "true", "the click reveals the img");
  ok(pic.getAttribute(MARK) === null, "revealed img drops the hidden mark");
  ok(pic.style.getPropertyValue("filter") === "", "revealed img drops the blur");
  ok(pic.getAttribute("title") === null, "revealed img restores the title");
  ok(!document.querySelector(`[${HIDE}]`) && !document.querySelector(`[${SHOW}]`),
    "revealing paints no button");

  // A revealed image is normal page content. A plain click does not hide it;
  // Alt+click is the re-blur gesture.
  clickOn(window, pic);
  await wait(30);
  ok(picClicks === 1, "clicking a revealed img reaches the page's handler");
  ok(pic.getAttribute(REVEALED) === "true", "a plain click does not hide the img");
  altClick(window, pic);
  await wait(50);
  ok(pic.getAttribute(MARK) === "hidden" && pic.getAttribute(REVEALED) === null, "Alt+click re-blurs the img");
  ok(pic.style.getPropertyValue("filter").includes("blur"), "hidden img gets its blur back");

  // A link-wrapped image: the first plain click reveals, the next navigates,
  // and Alt+click blurs.
  let linkClicks = 0;
  link.addEventListener("click", () => { linkClicks++; });
  clickOn(window, linked);
  await wait(50);
  ok(linkClicks === 0, "the reveal click does not activate the wrapping link");
  ok(linked.getAttribute(REVEALED) === "true", "link-wrapped img is revealed");
  clickOn(window, linked);
  await wait(30);
  ok(linkClicks === 1, "the next click navigates the link");
  ok(linked.getAttribute(REVEALED) === "true", "the link image stays revealed");
  altClick(window, linked);
  await wait(50);
  ok(linked.getAttribute(MARK) === "hidden", "Alt+click blurs the link image");

  // input[type=image]: same gesture, then the control gets its click.
  let pickerClicks = 0;
  picker.addEventListener("click", event => { pickerClicks++; event.preventDefault(); });
  clickOn(window, picker);
  await wait(50);
  ok(picker.getAttribute(REVEALED) === "true", "the image input reveals on the first click");
  clickOn(window, picker);
  await wait(30);
  ok(pickerClicks === 1, "input[type=image] receives the click after reveal");
  ok(picker.getAttribute(REVEALED) === "true", "the input stays revealed");
  altClick(window, picker);
  await wait(50);
  ok(picker.getAttribute(MARK) === "hidden", "Alt+click blurs the image input");

  // SVG <image> reveals on a click and blurs on Alt+click.
  clickOn(window, svgPic);
  await wait(50);
  ok(svgPic.getAttribute(REVEALED) === "true", "SVG image reveals on a click");
  let svgClicks = 0;
  svgPic.addEventListener("click", () => { svgClicks++; });
  clickOn(window, svgPic);
  await wait(30);
  ok(svgClicks === 1, "clicking the revealed SVG image reaches the page");
  altClick(window, svgPic);
  await wait(50);
  ok(svgPic.getAttribute(MARK) === "hidden", "Alt+click blurs the SVG image");

  // CSS background-image elements get the same treatment.
  clickOn(window, bg);
  await wait(50);
  ok(bg.getAttribute(REVEALED) === "true", "background-image element reveals on a click");
  altClick(window, bg);
  await wait(50);
  ok(bg.getAttribute(MARK) === "hidden", "Alt+click blurs the background image");

  // Shadow DOM media uses the same gestures.
  clickOn(window, shadowPic);
  await wait(50);
  ok(shadowPic.getAttribute(REVEALED) === "true", "shadow DOM img reveals on a click");
  altClick(window, shadowPic);
  await wait(50);
  ok(shadowPic.getAttribute(MARK) === "hidden", "Alt+click blurs the shadow DOM img");

  // Video: a plain click never reveals it and never reaches the player. The
  // reveal gesture is Alt+click.
  let presses = 0;
  vid.addEventListener("pointerdown", () => { presses++; });
  vid.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 10, clientY: 600 }));
  await wait(30);
  ok(presses === 0, "a press on a hidden video is shielded from the player");

  let plays = 0;
  let pauses = 0;
  vid.play = () => { plays++; return Promise.resolve(); };
  vid.pause = () => { pauses++; };
  let videoClicks = 0;
  vid.addEventListener("click", () => { videoClicks++; });

  clickOn(window, vid, { y: 600 });
  await wait(50);
  ok(vid.getAttribute(MARK) === "hidden" && vid.getAttribute(REVEALED) === null,
    "a plain click does not reveal the video");
  ok(videoClicks === 0, "a plain click on a hidden video is swallowed");
  ok(!!scrimFor(vid), "the cover stays after a plain click");

  altClick(window, vid, { y: 600 });
  await wait(50);
  ok(vid.getAttribute(REVEALED) === "true", "Alt+click reveals the video");
  ok(plays === 0 && pauses === 0, "revealing a video never calls play() or pause()");
  ok(!scrimFor(vid), "the cover is removed when the video is revealed");
  ok(!document.querySelector(`[${SHOW}]`) && !document.querySelector(`[${HIDE}]`),
    "no button is used to reveal a video");

  clickOn(window, vid, { y: 600 });
  clickOn(window, vid, { y: 700 });
  await wait(30);
  ok(videoClicks === 2, "every plain click on a revealed video reaches the player");
  ok(vid.getAttribute(REVEALED) === "true", "player clicks leave the video revealed");

  const playerControl = document.createElement("button");
  playerControl.textContent = "play";
  document.body.appendChild(playerControl);
  let controlClicks = 0;
  playerControl.addEventListener("click", () => { controlClicks++; });
  clickOn(window, playerControl);
  await wait(30);
  ok(controlClicks === 1, "a player control click reaches the control");
  ok(vid.getAttribute(REVEALED) === "true", "the player control does not hide the video");
  playerControl.remove();

  altClick(window, vid, { y: 600 });
  await wait(50);
  ok(vid.getAttribute(MARK) === "hidden", "Alt+click on a revealed video blurs it again");
  ok(plays === 0 && pauses === 0, "hiding a playing video never calls pause()");
  ok(!!scrimFor(vid), "the cover returns when the video is blurred");

  // A player overlay covers the video, so the click path cannot reach it. The
  // box hit-test still lets Alt+click reveal it.
  const overlay = document.createElement("button");
  overlay.textContent = "player overlay";
  document.body.appendChild(overlay);
  altClick(window, overlay, { x: 50, y: 600 });
  await wait(50);
  ok(vid.getAttribute(REVEALED) === "true", "Alt+click through a player overlay reveals the video");
  altClick(window, vid, { y: 600 });
  await wait(50);
  ok(vid.getAttribute(MARK) === "hidden", "the video can be blurred again");
  overlay.remove();

  // A video moved to a new container keeps its cover.
  const holder = document.createElement("div");
  document.body.appendChild(holder);
  holder.appendChild(vid);
  await wait(150);
  ok(!!holder.querySelector(`[${SCRIM}]`), "a moved video keeps its cover");

  // Overlapping images in different parents are independent items.
  const wrapA = document.createElement("div");
  const wrapB = document.createElement("div");
  document.body.appendChild(wrapA);
  document.body.appendChild(wrapB);
  const overlapA = document.createElement("img");
  overlapA.id = "overlap-a";
  overlapA.src = "oa.png";
  wrapA.appendChild(overlapA);
  const overlapB = document.createElement("img");
  overlapB.id = "overlap-b";
  overlapB.src = "ob.png";
  wrapB.appendChild(overlapB);
  await wait(100);
  clickOn(window, overlapA);
  await wait(50);
  ok(overlapA.getAttribute(REVEALED) === "true" && overlapB.getAttribute(MARK) === "hidden",
    "clicking one of two overlapping images reveals only that image");
  clickOn(window, overlapB);
  await wait(50);
  ok(overlapB.getAttribute(REVEALED) === "true", "the other image can be revealed independently");
  altClick(window, overlapA);
  await wait(50);
  ok(overlapA.getAttribute(MARK) === "hidden" && overlapB.getAttribute(REVEALED) === "true",
    "Alt+click blurs only its own item");

  // New media content must not stay revealed just because the item was shown
  // earlier.
  clickOn(window, pic);
  await wait(50);
  ok(pic.getAttribute(REVEALED) === "true", "pic is revealed before the source swap");
  pic.setAttribute("src", "replacement.png");
  await wait(50);
  ok(pic.getAttribute(REVEALED) === null && pic.getAttribute(MARK) === "hidden", "a src swap re-hides the media");

  // blur setting change
  fireChange(window, { blurPx: { newValue: 40 } });
  await wait(50);
  ok(document.documentElement.style.getPropertyValue("--click-to-view-blur") === "40px", "blur change applies to the page");

  // per-site off switch clears both hidden and revealed state
  clickOn(window, pic);
  await wait(50);
  fireChange(window, { "off:example.com": { newValue: true } });
  await wait(100);
  ok(pic.getAttribute(MARK) === null, "site off switch unblurs media");
  ok(vid.getAttribute(MARK) === null, "site off switch unblurs video");
  ok(!document.querySelector(`[${HIDE}]`) && !document.querySelector(`[${SHOW}]`), "site off switch leaves no controls");
  ok(!document.querySelector(`[${REVEALED}]`), "site off switch clears revealed state");
  ok(!document.querySelector(`[${SCRIM}]`), "site off switch removes video covers");

  fireChange(window, { "off:example.com": { newValue: false } });
  await wait(200);
  ok(pic.getAttribute(MARK) === "hidden", "site on switch blurs again");
  ok(vid.getAttribute(MARK) === "hidden", "site on switch blurs video again");
  ok(!!holder.querySelector(`[${SCRIM}]`), "site on switch restores the video cover");
  ok(!document.querySelector(`[${REVEALED}]`), "turning the site back on keeps everything hidden");

  // The keyboard shortcut blurs only the most recently revealed item.
  const blurLast = () => {
    let reply = null;
    for (const listener of window.chrome.runtime.onMessage.listeners) {
      listener({ type: "ctv:blur-last" }, {}, value => { reply = value; });
    }
    return reply;
  };
  clickOn(window, pic);
  await wait(50);
  clickOn(window, linked);
  await wait(50);
  ok(pic.getAttribute(REVEALED) === "true" && linked.getAttribute(REVEALED) === "true",
    "two items are revealed before the blur-last command");
  const first = blurLast();
  await wait(50);
  ok(!!first && first.ok === true, "blur-last replies ok");
  ok(linked.getAttribute(MARK) === "hidden", "blur-last hides the most recently revealed item");
  ok(pic.getAttribute(REVEALED) === "true", "the earlier revealed item stays revealed");
  blurLast();
  await wait(50);
  ok(pic.getAttribute(MARK) === "hidden", "a second blur-last hides the earlier item");
  const third = blurLast();
  await wait(50);
  ok(!!third && third.ok === true, "blur-last with nothing left to blur is acknowledged");
  ok(!document.querySelector(`[${REVEALED}]`), "a third blur-last is a harmless no-op");
}

// ------------------------------------------------ positioned body origin ----
{
  const store = {};
  const dom = new JSDOM(
    `<!doctype html><html><body id="page" style="position: relative; margin: 0">
       <video id="inside" autoplay></video>
     </body></html>`,
    { url: "https://example.com/page", runScripts: "outside-only", pretendToBeVisual: true }
  );
  const { window } = dom;
  const { document } = window;
  window.chrome = {
    storage: makeStorage(store),
    runtime: { sendMessage: async () => ({ url: "https://example.com/page" }) },
  };
  // A scrolled page: the positioned body's viewport rect is already shifted by
  // the scroll, so its rect difference must not get the scroll added again.
  Object.defineProperty(window, "pageYOffset", { value: 500, configurable: true });
  Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
  window.Element.prototype.getBoundingClientRect = function () {
    if (this.id === "page") {
      return { left: 0, top: -500, right: 200, bottom: -300, width: 200, height: 200, x: 0, y: -500, toJSON() {} };
    }
    return { left: 30, top: 40, right: 230, bottom: 240, width: 200, height: 200, x: 30, y: 40, toJSON() {} };
  };

  window.eval(sharedSrc);
  window.eval(mediaSrc);
  await wait(100);

  console.log("positioned body origin");
  const scrim = document.querySelector(`[${SCRIM}]`);
  ok(!!scrim, "a video inside a positioned body still gets a cover");
  ok(!!scrim && parseFloat(scrim.style.left) === 30, "cover left is body-relative (30px)");
  ok(!!scrim && parseFloat(scrim.style.top) === 540, "cover top is body-relative (540px, not 1040px)");
  ok(document.getElementById("page").style.getPropertyValue("position") === "relative", "the page keeps its own body position");
}

// ----------------------------------------- static body with page scroll ----
{
  const store = {};
  const dom = new JSDOM(
    `<!doctype html><html><body><video id="inside" autoplay></video></body></html>`,
    { url: "https://example.com/page", runScripts: "outside-only", pretendToBeVisual: true }
  );
  const { window } = dom;
  const { document } = window;
  window.chrome = {
    storage: makeStorage(store),
    runtime: { sendMessage: async () => ({ url: "https://example.com/page" }) },
  };
  Object.defineProperty(window, "pageYOffset", { value: 500, configurable: true });
  Object.defineProperty(window, "scrollY", { value: 500, configurable: true });
  window.Element.prototype.getBoundingClientRect = function () {
    if (this.localName === "body") {
      return { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON() {} };
    }
    return { left: 30, top: 40, right: 230, bottom: 240, width: 200, height: 200, x: 30, y: 40, toJSON() {} };
  };

  window.eval(sharedSrc);
  window.eval(mediaSrc);
  await wait(100);

  console.log("static body with page scroll");
  const scrim = document.querySelector(`[${SCRIM}]`);
  ok(!!scrim && parseFloat(scrim.style.top) === 540, "static body keeps document coordinates with page scroll");
}

// ------------------------------------------------ delayed first paint -------
{
  const store = { blurPx: 18 };
  const base = makeStorage(store);
  const delayed = {
    ...base,
    local: {
      ...base.local,
      async get(defaults) {
        await wait(150);
        return base.local.get(defaults);
      }
    }
  };
  const dom = new JSDOM(
    `<!doctype html><html><body><img id="late" src="l.png" alt="l"></body></html>`,
    { url: "https://example.com/page", runScripts: "outside-only", pretendToBeVisual: true }
  );
  const { window } = dom;
  const { document } = window;
  window.chrome = {
    storage: delayed,
    runtime: { sendMessage: async () => ({ url: "https://example.com/page" }) },
  };

  window.eval(sharedSrc);
  window.eval(mediaSrc);
  ok(document.documentElement.hasAttribute("data-click-to-view-pending"), "pending mask is present during a delayed settings read");
  await wait(400);
  console.log("delayed first paint");
  ok(!document.documentElement.hasAttribute("data-click-to-view-pending"), "pending mask clears after the read settles");
  ok(document.getElementById("late").getAttribute(MARK) === "hidden", "media is marked hidden after the delayed read");
}

// ---------------------------------------------------------------- popup ----
{
  const store = {};
  const dom = new JSDOM(popupHtml, { url: "https://example.com/", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const errors = [];
  window.addEventListener("error", event => errors.push(String(event.error || event.message)));
  window.chrome = {
    storage: makeStorage(store),
    tabs: { query: async () => [{ url: "https://example.com/article" }] },
    runtime: { lastError: null },
  };

  window.eval(sharedSrc);
  window.eval(popupSrc);
  await wait(150);

  console.log("popup");
  const slider = document.getElementById("blur");
  const output = document.getElementById("blur-value");
  const hint = document.getElementById("blur-hint");
  const reset = document.getElementById("reset");
  const toggle = document.getElementById("site-enabled");
  const siteHint = document.getElementById("site-hint");
  const saveStatus = document.getElementById("save-status");

  ok(errors.length === 0, `no uncaught errors (${errors.join("; ") || "none"})`);
  ok(slider.min === "18" && slider.max === "100", "slider bounds come from config");
  ok(slider.value === "18" && output.textContent === "18px", "slider renders the default");
  ok(hint.textContent.includes("Minimum is 18px"), "blur hint is filled from config");
  ok(reset.textContent === "Reset to 18px", "reset label is filled from config");
  ok(toggle.checked === true && toggle.disabled === false, "site switch starts on");
  ok(siteHint.textContent === "Blur is on for example.com.", "site hint names the site");

  toggle.checked = false;
  toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(100);
  ok(store["off:example.com"] === true, "switching off writes the per-site key");
  ok(siteHint.textContent === "Blur is off on example.com.", "site hint follows the switch");

  toggle.checked = true;
  toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(100);
  ok(!("off:example.com" in store), "switching on removes the per-site key");

  const realRemove = window.chrome.storage.local.remove;
  window.chrome.storage.local.remove = async () => { throw new Error("quota"); };
  toggle.checked = false;
  toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(100);
  toggle.checked = true;
  toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(100);
  ok(toggle.checked === false, "failed write reverts the switch");
  ok(saveStatus.hidden === false && saveStatus.textContent.includes("Could not save"), "failed write is reported");
  window.chrome.storage.local.remove = realRemove;

  slider.value = "55";
  slider.dispatchEvent(new window.Event("change", { bubbles: true }));
  await wait(100);
  ok(store.blurPx === 55, "slider change saves the blur value");
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("failures:\n" + failures.map(f => " - " + f).join("\n"));
  process.exit(1);
}
process.exit(0);