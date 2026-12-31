"use strict";

import { test, describe, before } from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import nodeCrypto from "node:crypto";
import { createChromeMock } from "./chrome-api-mock.js";
import { ConfigSchema } from "../src/js/schema.js";

function sha256Native(s) {
    return nodeCrypto.createHash("sha256").update(s).digest("hex");
}

/**
 * Test suite for popup.js toolbar/context popup UI.
 *
 * popup.js is an async IIFE that eagerly imports helpers, opens chrome ports,
 * and attaches DOM listeners. We set up JSDOM with popup.html markup and the
 * chrome mock *before* importing the module. After import we drive it via
 * mocked port messages, just like integration.test.js.
 */

function settleAsync() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function nextMessage(port, action = null, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for message${action ? ` action=${action}` : ""}`)), timeout);
        const listener = (msg) => {
            if (action === null || msg.action === action) {
                clearTimeout(timer);
                port.onMessage.removeListener(listener);
                resolve(msg);
            }
        };
        port.onMessage.addListener(listener);
    });
}

function makeValidConfig(overrides = {}) {
    return {
        modified: 1,
        passdir: "/home/test/.password-store",
        rules: [{ pattern: "^test/.*$", class: "login", color: "ff0000", ignore: false }],
        cacheTTL: 10,
        clipboardTimeout: 60,
        decryptTimeout: 60,
        auditDecrypt: true,
        hostPinned: true,
        decryptBucket: ConfigSchema.properties.decryptBucket.default,
        decryptRate: ConfigSchema.properties.decryptRate.default,
        suppressWarnings: [],
        disableContextPopup: false,
        fillRelated: true,
        historyLength: 40,
        saveHistory: true,
        targets: [
            {
                name: "login",
                pattern: "^(user|username|login|email):",
                related: ["secret"],
                onMissing: "null",
                strip: true,
                transform: [],
                trim: true,
                hoist: true,
                label: "User",
            },
            {
                name: "secret",
                pattern: "^(secret|password):",
                related: [],
                onMissing: "naked-top",
                strip: true,
                transform: [],
                trim: true,
                hoist: true,
                label: "Pass",
            },
            {
                name: "card",
                class: "card",
                pattern: "^card:",
                related: [],
                onMissing: "fallback",
                fallback: "secret",
                fallbackMatch: "^(?=(?:\\D*\\d){13,19}\\D*$)(\\d[\\d -]{11,18}\\d)$",
                validate: ["luhn"],
                trim: true,
                hoist: true,
                label: "Card",
            },
        ],
        additionalSelectors: [],
        showDelegateTooltips: false,
        ...overrides,
    };
}

let dom, document, window, mock, portReceivers, portCallers;
let readyAcknowledgements = 0;
let fillsReceived = 0;
let fillAcksSuppressed = false;
let tabPortConnections = 0;
let toolbarResizeMessages = 0;

const popupHtml = `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body>
<template id="parcel-detail-template"><style>:host { display: block; }</style></template>
<template id="parcel-value-template">
  <style>:host { display: flex; } .label { width: 68px; } .value-container { flex-grow: 1; min-width: 0; overflow: hidden; } .value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }</style>
  <span class="label"></span>
  <div class="value-container"><span class="value"></span><span class="spacer"></span><button class="copy"></button></div>
</template>
<template id="parcel-plaintext-line-template">
  <style>:host { display: flex; } .line { flex-grow: 1; }</style>
  <code class="line"></code><button class="copy"></button>
</template>
<div id="modal-shade" class="hidden"></div>
<div id="search">
  <span id="origin"></span>
  <input type="text" id="searchPattern" class="selected" />
</div>
<ul id="entries"></ul>
<p id="passkey-note" class="hidden"></p>
<p id="status"><span id="status-text">Status bar</span><span id="version-info" class="hidden"></span></p>
<div id="live-region" aria-live="polite" aria-atomic="true" class="sr-only"></div>
</body>
</html>`;

before(async () => {
    const _realConsole = globalThis.console;
    globalThis.console = { log() {}, error() {}, warn() {}, info() {}, debug() {} };

    dom = new JSDOM(popupHtml, { url: "http://localhost/", pretendToBeVisual: true });
    window = dom.window;
    document = window.document;

    if (!window.Element.prototype.checkVisibility) {
        window.Element.prototype.checkVisibility = function () {
            return this.style.display !== "none" && this.style.display !== "hidden";
        };
    }
    if (!window.crypto.randomUUID) {
        window.crypto.randomUUID = () => "test-uuid-" + Math.random().toString(36).slice(2);
    }
    const origAttachShadow = window.Element.prototype.attachShadow;
    window.Element.prototype.attachShadow = function (opts) {
        const root = origAttachShadow.call(this, opts);
        Object.defineProperty(this, "shadowRoot", { value: root, configurable: true });
        return root;
    };

    globalThis.window = window;
    globalThis.document = document;
    globalThis.Event = window.Event;
    globalThis.CustomEvent = window.CustomEvent;
    globalThis.MouseEvent = window.MouseEvent;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.customElements = window.customElements;
    try {
        globalThis.navigator = window.navigator;
    } catch {
        Object.defineProperty(globalThis, "navigator", { value: window.navigator, writable: true, configurable: true });
    }
    globalThis.location = window.location;
    globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

    // Replace JSDOM's crypto.subtle (which hangs in Node) with a working one
    Object.defineProperty(globalThis, "crypto", {
        value: {
            randomUUID: () => nodeCrypto.randomUUID(),
            get subtle() {
                return {
                    async digest(algorithm, data) {
                        const hash = nodeCrypto.createHash(
                            typeof algorithm === "string" ? algorithm.toLowerCase().replace("-", "") : "sha256",
                        );
                        hash.update(Buffer.from(data));
                        return hash.digest().buffer;
                    },
                };
            },
        },
        configurable: true,
        writable: true,
    });

    mock = createChromeMock({ baseUrl: "file://" + process.cwd() + "/src/" });
    mock.installChrome();
    mock.installBrowserPolyfills();

    // Stubs that popup.js calls on window
    window.close = () => {};

    // JSDOM does not implement scrollIntoView
    window.Element.prototype.scrollIntoView = function () {};

    // Provide a current tab so connectToTab() uses the direct chrome.tabs.connect path
    mock.setCurrentTab({ id: 42, url: "https://example.com/login", cookieStoreId: undefined });

    // Pre-seed history storage so the popup picks it up at init time
    const url = new URL("https://example.com/login");
    const hash = sha256Native(url.origin);
    const scope = sha256Native("default");
    const entryPathHash = sha256Native("test/site.com");
    await chrome.storage.local.set({
        [`history:${scope}:${hash}`]: [{ path: entryPathHash, when: Date.now() }],
    });

    portReceivers = {};
    portCallers = {};
    const tabPortReceivers = {};

    const origRuntimeConnect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = function (info) {
        const caller = origRuntimeConnect(info);
        portCallers[caller.name] = caller;
        return caller;
    };

    mock.chrome.runtime.onConnect.addListener((receiver) => {
        portReceivers[receiver.name] = receiver;
    });

    // Wire popup port so that when popup sends "config" we reply with config
    mock.chrome.runtime.onConnect.addListener((receiver) => {
        if (receiver.name !== "popup") return;
        receiver.onMessage.addListener((msg) => {
            if (msg?.action === "config") {
                receiver.postMessage({ action: "config", config: makeValidConfig() });
            } else if (msg?.action === "scope") {
                receiver.postMessage({ action: "scope", features: ["context", "fill", "http", "passkey"] });
            }
        });
    });

    // Intercept chrome.tabs.connect so tests can message the popup's tabPort
    const origTabsConnect = chrome.tabs.connect.bind(chrome.tabs);
    chrome.tabs.connect = function (tabId, info = {}) {
        tabPortConnections += 1;
        const caller = origTabsConnect(tabId, info);
        tabPortReceivers[info.name || ""] = caller; // caller is the side the popup owns
        portCallers[info.name || ""] = caller;
        // also expose the "other side" receiver under a parallel key so tests
        // can send messages *to* the popup's tabPort
        const pair = mock.findTabPort(tabId, info.frameId ?? 0);
        if (pair) {
            portReceivers[info.name || ""] = pair;
            pair.onMessage.addListener((msg) => {
                if (msg?.action === "resize") toolbarResizeMessages += 1;
                if (msg?.action === "ready") {
                    readyAcknowledgements += 1;
                    pair.postMessage({ action: "origin", origin: "https://example.com" });
                } else if (msg?.action === "fill" || msg?.action === "fill-value") {
                    fillsReceived += 1;
                    if (!fillAcksSuppressed) pair.postMessage({ action: "ack", ack: msg.action });
                }
            });
        }
        return caller;
    };

    await import("../src/js/popup.js");
    await settleAsync();
});

describe("Popup script", { concurrency: false }, () => {
    // -----------------------------------------------------------------------
    // smoke / wiring
    // -----------------------------------------------------------------------

    test("popup port connected during load", () => {
        assert.ok(portReceivers["popup"], "popup port receiver exists");
    });

    test("tab port connected during load", () => {
        assert.ok(portCallers["broadcast"], "tab port caller exists");
    });

    test("ready handshake is acknowledged by the content-script port", async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(readyAcknowledgements > 0, "content script acknowledges the ready message with origin");
    });

    // -----------------------------------------------------------------------
    // config flow
    // -----------------------------------------------------------------------

    test("config is received and search rendered", async () => {
        // The config listener fires automatically via our mock wiring above.
        const search = document.getElementById("searchPattern");
        assert.ok(search, "search input exists");
        assert.ok(search.classList.contains("selected"), "search input is selected initially");
    });

    // -----------------------------------------------------------------------
    // match list rendering
    // -----------------------------------------------------------------------

    test("match message renders list items", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "site.com",
                    rule: { tag: "login", color: "ff0000", strip: "" },
                    sortOrder: 1,
                    isInHistory: false,
                },
                {
                    path: "test/other.org",
                    name: "other.org",
                    rule: { tag: "login", color: "00ff00", strip: "" },
                    sortOrder: 2,
                    isInHistory: false,
                },
                {
                    // selector-hostile path: only renders if CSS.escape() guards selector interpolation
                    path: 'test/we"ird[1].com',
                    name: 'we"ird[1].com',
                    rule: { tag: "login", color: "00ff00", strip: "" },
                    sortOrder: 3,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        const lis = document.querySelectorAll("ul#entries > li");
        assert.strictEqual(lis.length, 3, "three list items rendered");
        assert.strictEqual(lis[0].getAttribute("data-path"), "test/site.com");
        assert.strictEqual(lis[1].getAttribute("data-path"), "test/other.org");
        assert.strictEqual(lis[2].getAttribute("data-path"), 'test/we"ird[1].com');
    });

    test("match message shows no-matches notice when empty", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "match", entries: [] });
        await settleAsync();

        const notice = document.querySelector("p.no-matches");
        assert.ok(notice, "no-matches notice shown");
    });

    test("match message toggles the passkey availability notice", async () => {
        const popupReceiver = portReceivers["popup"];
        const note = document.getElementById("passkey-note");
        assert.ok(note.classList.contains("hidden"), "notice hidden before any match");

        popupReceiver.postMessage({
            action: "match",
            entries: [],
            passkeys: [{ name: "passkeys/example.com/carol", path: "passkeys/example.com/carol", rule: { class: "passkey" } }],
        });
        await settleAsync();
        assert.ok(!note.classList.contains("hidden"), "notice shown for a single passkey");
        assert.strictEqual(note.textContent, "A passkey is available for this site.");

        popupReceiver.postMessage({
            action: "match",
            entries: [],
            passkeys: [
                { name: "a/example.com", path: "a", rule: { class: "passkey" } },
                { name: "b/example.com", path: "b", rule: { class: "passkey" } },
            ],
        });
        await settleAsync();
        assert.strictEqual(note.textContent, "2 passkeys are available for this site.");

        popupReceiver.postMessage({ action: "match", entries: [] });
        await settleAsync();
        assert.ok(note.classList.contains("hidden"), "notice hidden when the payload carries no passkeys");
    });

    test("match message removes no-matches notice when entries present", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "match", entries: [] });
        await settleAsync();
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "site.com",
                    rule: { tag: "login", color: "ff0000", strip: "" },
                    sortOrder: 1,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        assert.ok(!document.querySelector("p.no-matches"), "no-matches notice removed");
    });

    test("strip regex applied to entry name", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "prefix-site.com",
                    rule: { tag: "login", color: "ff0000", strip: "^prefix-" },
                    sortOrder: 1,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        const nameSpan = document.querySelector("ul#entries > li span.name");
        assert.strictEqual(nameSpan.textContent, "site.com", "strip regex applied");
    });

    // -----------------------------------------------------------------------
    // history management
    // -----------------------------------------------------------------------

    test("history entry gets history class and forget button", async () => {
        // The forget button test already proves the full history loop.  This test simply confirms
        // popup.js always consults `history` storage regardless of `isInHistory` on the match payload.

        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "site.com",
                    rule: { tag: "login", color: "ff0000", strip: "" },
                    sortOrder: 1,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        const li = document.querySelector("ul#entries > li");
        if (!li) throw new Error("No li rendered; HTML: " + document.body.innerHTML);
        const btn = li.querySelector("button.historyNuke");
        assert.ok(btn, "forget button exists because pre-seeded storage history matched");
    });

    test("clicking forget button removes entry from history storage", async () => {
        const url = new URL("https://example.com/login");
        const hash = sha256Native(url.origin);
        const scope = sha256Native("default");
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "site.com",
                    rule: { tag: "login", color: "ff0000", strip: "" },
                    sortOrder: 1,
                    isInHistory: true,
                },
            ],
        });
        await settleAsync();

        const btn = document.querySelector("ul#entries > li button.historyNuke");
        assert.ok(btn, "forget button rendered");
        btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        await settleAsync();

        const stored = await chrome.storage.local.get(`history:${scope}:${hash}`);
        assert.strictEqual(stored[`history:${scope}:${hash}`].length, 0, "history emptied after forget");
    });

    // -----------------------------------------------------------------------
    // detail view
    // -----------------------------------------------------------------------

    test("disconnected toolbar details render and copy without page resize or reconnection", async () => {
        const popupReceiver = portReceivers["popup"];
        const tabPortReceiver = portReceivers["broadcast"];
        tabPortReceiver.postMessage({ action: "error", error: "No autofill target found" });
        tabPortReceiver.disconnect();
        await settleAsync();

        const connectionsBeforeDetail = tabPortConnections;
        const resizesBeforeDetail = toolbarResizeMessages;
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();
        await settleAsync();

        const detail = document.querySelector("parcel-detail");
        assert.ok(detail, "detail renders after the page port is rejected");
        const password = [...detail.shadowRoot.querySelectorAll("parcel-plaintext-line")].find((line) =>
            line.shadowRoot.querySelector(".line").textContent.includes("secret123"),
        );
        assert.ok(password, "decrypted password is present in the detail");
        assert.strictEqual(tabPortConnections, connectionsBeforeDetail, "detail rendering does not reconnect the page port");
        assert.strictEqual(toolbarResizeMessages, resizesBeforeDetail, "detail rendering sends no toolbar resize report");

        const clipboardPromise = nextMessage(popupReceiver, "clipboard", 3000);
        password.shadowRoot.querySelector(".copy").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        const clipboard = await clipboardPromise;
        assert.strictEqual(clipboard.value, "secret123", "manual copy uses the background clipboard path");
        assert.strictEqual(tabPortConnections, connectionsBeforeDetail, "manual copy does not require a page connection");
        popupReceiver.postMessage({ action: "clipboard-result", ok: true, requestId: clipboard.requestId });
        await settleAsync();

        // Restore a healthy shared page port for the remaining tests.
        popupReceiver.postMessage({ action: "plaintext", intent: "fill", plaintext: "user: alice" });
        await settleAsync();
    });

    test("only autofill-target errors preserve an open detail and modal shade", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "plaintext", intent: "detail", plaintext: "user: alice\npassword: secret123" });
        await settleAsync();
        await settleAsync();
        const detail = document.querySelector("parcel-detail");
        const shade = document.getElementById("modal-shade");
        shade.classList.remove("hidden");
        assert.ok(detail);
        assert.ok(!shade.classList.contains("hidden"));

        popupReceiver.postMessage({ action: "error", error: "No autofill target found", category: "autofill-target" });
        await settleAsync();
        assert.strictEqual(document.querySelector("parcel-detail"), detail, "categorized error leaves the detail open");
        assert.ok(!shade.classList.contains("hidden"), "categorized error leaves the modal shade visible");
        assert.ok(document.querySelector("p.error.error-category-autofill-target"), "categorized error banner remains available");
        assert.strictEqual(document.getElementById("status-text").textContent, "Error");

        popupReceiver.postMessage({ action: "error", error: "Unrelated failure" });
        await settleAsync();
        assert.ok(!document.querySelector("parcel-detail"), "unrelated error still closes the detail");
        assert.ok(shade.classList.contains("hidden"), "unrelated error still hides the modal shade");
    });

    test("detail dimensions are restored on close and reapplied on reopen", async () => {
        const previousMinHeight = document.body.style.minHeight;
        const previousMinWidth = document.body.style.minWidth;
        document.querySelectorAll("parcel-detail").forEach((el) => el.remove());
        document.body.style.minHeight = "11px";
        document.body.style.minWidth = "22px";
        const plaintext = {
            getConfig: async () => ({ targets: [] }),
            getPlaintext: () => "user: alice",
        };
        const renderDetail = async (height, width) => {
            const detail = document.createElement("parcel-detail");
            Object.defineProperties(detail, {
                scrollHeight: { value: height },
                scrollWidth: { value: width },
            });
            document.body.appendChild(detail);
            await detail.setPlaintext(plaintext);
            return detail;
        };

        const first = await renderDetail(100, 120);
        assert.strictEqual(document.body.style.minHeight, "100px");
        assert.strictEqual(document.body.style.minWidth, "calc(120px)");
        first.remove();
        assert.strictEqual(document.body.style.minHeight, "11px");
        assert.strictEqual(document.body.style.minWidth, "22px");

        const second = await renderDetail(200, 240);
        assert.strictEqual(document.body.style.minHeight, "200px");
        assert.strictEqual(document.body.style.minWidth, "calc(240px)");
        second.remove();
        assert.strictEqual(document.body.style.minHeight, "11px");
        assert.strictEqual(document.body.style.minWidth, "22px");
        document.body.style.minHeight = previousMinHeight;
        document.body.style.minWidth = previousMinWidth;
    });

    test("removing a detail during config, value, or animation-frame waits prevents sizing", async () => {
        const previousMinHeight = document.body.style.minHeight;
        const previousMinWidth = document.body.style.minWidth;
        for (const stage of ["config", "value", "animation-frame"]) {
            document.querySelectorAll("parcel-detail").forEach((el) => el.remove());
            document.body.style.minHeight = "13px";
            document.body.style.minWidth = "26px";
            const resizesBefore = toolbarResizeMessages;
            let release;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            const config = { targets: [{ name: "login", hoist: true }], additionalTargets: [] };
            const plaintext = {
                getConfig: () => (stage === "config" ? gate : Promise.resolve(config)),
                getValue: () => (stage === "value" ? gate : Promise.resolve(null)),
                getPlaintext: () => "user: alice",
            };
            const originalRAF = globalThis.requestAnimationFrame;
            if (stage === "animation-frame") globalThis.requestAnimationFrame = (fn) => (release = fn);
            const detail = document.createElement("parcel-detail");
            document.body.appendChild(detail);
            const rendering = detail.setPlaintext(plaintext);
            await settleAsync();
            detail.remove();

            if (stage === "config") release(config);
            else if (stage === "value") release(null);
            else release();
            await rendering;
            globalThis.requestAnimationFrame = originalRAF;

            assert.strictEqual(document.body.style.minHeight, "13px", `${stage} removal restores minHeight`);
            assert.strictEqual(document.body.style.minWidth, "26px", `${stage} removal restores minWidth`);
            assert.strictEqual(toolbarResizeMessages, resizesBefore, `${stage} removal sends no toolbar resize`);
        }
        document.body.style.minHeight = previousMinHeight;
        document.body.style.minWidth = previousMinWidth;
    });

    test("a stale detail render cannot resize or notify after a newer detail applies", async () => {
        const previousMinHeight = document.body.style.minHeight;
        const previousMinWidth = document.body.style.minWidth;
        document.querySelectorAll("parcel-detail").forEach((el) => el.remove());
        document.body.style.minHeight = "17px";
        document.body.style.minWidth = "34px";
        const resizesBefore = toolbarResizeMessages;
        const originalRAF = globalThis.requestAnimationFrame;
        const frames = [];
        globalThis.requestAnimationFrame = (fn) => frames.push(fn);
        const plaintext = {
            getConfig: async () => ({ targets: [] }),
            getPlaintext: () => "user: alice",
        };
        const makeDetail = (height, width) => {
            const detail = document.createElement("parcel-detail");
            Object.defineProperties(detail, {
                scrollHeight: { value: height },
                scrollWidth: { value: width },
            });
            return detail;
        };

        const oldDetail = makeDetail(100, 120);
        document.body.appendChild(oldDetail);
        const oldRendering = oldDetail.setPlaintext(plaintext);
        await settleAsync();
        oldDetail.remove();
        const newDetail = makeDetail(200, 240);
        document.body.appendChild(newDetail);
        const newRendering = newDetail.setPlaintext(plaintext);
        await settleAsync();
        assert.strictEqual(frames.length, 2);

        frames[1]();
        await newRendering;
        frames[0]();
        await oldRendering;
        globalThis.requestAnimationFrame = originalRAF;
        assert.strictEqual(document.body.style.minHeight, "200px");
        assert.strictEqual(document.body.style.minWidth, "calc(240px)");
        assert.strictEqual(toolbarResizeMessages, resizesBefore, "stale and current toolbar renders send no page resize");

        newDetail.remove();
        assert.strictEqual(document.body.style.minHeight, "17px");
        assert.strictEqual(document.body.style.minWidth, "34px");
        assert.strictEqual(toolbarResizeMessages, resizesBefore, "toolbar disconnect cleanup sends no page resize");
        document.body.style.minHeight = previousMinHeight;
        document.body.style.minWidth = previousMinWidth;
    });

    test("detail view renders parcel-detail with hoisted values", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        const detail = document.querySelector("parcel-detail");
        assert.ok(detail, "parcel-detail element created");

        const values = detail.shadowRoot.querySelectorAll("parcel-value");
        assert.ok(values.length > 0, "hoisted parcel-value elements rendered");
    });

    test("detail view renders plaintext lines", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        const detail = document.querySelector("parcel-detail");
        const lines = detail.shadowRoot.querySelectorAll("parcel-plaintext-line");
        assert.ok(lines.length >= 2, "at least two plaintext lines rendered");
    });

    test("detail view hoists a naked card number once as Card, not Secret", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "4111111111111111\nholder: alice\n",
        });
        await settleAsync();

        const detail = document.querySelector("parcel-detail");
        const labels = [...detail.shadowRoot.querySelectorAll("parcel-value")].map((el) => el.getAttribute("data-label"));
        assert.ok(labels.includes("Card"), "card row rendered");
        assert.ok(!labels.includes("Pass"), "duplicate secret-derived row suppressed");
    });

    test("detail view keeps Secret when its value differs from the card value", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "card: 4111111111111111\npassword: hunter2\n",
        });
        await settleAsync();

        const detail = document.querySelector("parcel-detail");
        const labels = [...detail.shadowRoot.querySelectorAll("parcel-value")].map((el) => el.getAttribute("data-label"));
        assert.ok(labels.includes("Card"), "card row rendered");
        assert.ok(labels.includes("Pass"), "distinct password row kept");
    });

    // -----------------------------------------------------------------------
    // secure clipboard copy flow
    // -----------------------------------------------------------------------

    test("copy button posts the clipboard action and skips the page clipboard on success", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        let closed = false;
        window.close = () => {
            closed = true;
        };
        const written = [];
        Object.defineProperty(window.navigator, "clipboard", {
            value: { writeText: async (text) => written.push(text) },
            configurable: true,
        });

        const detail = document.querySelector("parcel-detail");
        const line = [...detail.shadowRoot.querySelectorAll("parcel-plaintext-line")].find((el) =>
            el.shadowRoot.querySelector(".line").textContent.includes("secret123"),
        );
        const clipboardPromise = nextMessage(popupReceiver, "clipboard", 3000);
        line.shadowRoot.querySelector(".copy").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

        const msg = await clipboardPromise;
        assert.strictEqual(msg.value, "secret123", "key prefix stripped before copying");
        assert.strictEqual(msg.timeout, 60, "auto-clear timeout sent with the request");
        assert.ok(msg.requestId, "requestId included for response correlation");

        popupReceiver.postMessage({ action: "clipboard-result", ok: true, requestId: msg.requestId });
        await settleAsync();
        assert.ok(closed, "window closes once the host confirms");
        assert.deepStrictEqual(written, [], "page clipboard untouched on host success");
    });

    test("copy button falls back to the page clipboard when the host reports an error", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        let closed = false;
        window.close = () => {
            closed = true;
        };
        const written = [];
        Object.defineProperty(window.navigator, "clipboard", {
            value: { writeText: async (text) => written.push(text) },
            configurable: true,
        });
        const infoLogs = [];
        const origInfo = globalThis.console.info;
        globalThis.console.info = (...args) => infoLogs.push(args.join(" "));

        try {
            const detail = document.querySelector("parcel-detail");
            const value = [...detail.shadowRoot.querySelectorAll("parcel-value")].find(
                (el) => el.shadowRoot.querySelector(".value").textContent === "secret123",
            );
            const clipboardPromise = nextMessage(popupReceiver, "clipboard", 3000);
            value.shadowRoot.querySelector(".copy").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

            const msg = await clipboardPromise;
            assert.strictEqual(msg.value, "secret123");
            popupReceiver.postMessage({
                action: "clipboard-result",
                ok: false,
                error: "Cannot find osascript: the clipboard action requires macOS",
                requestId: msg.requestId,
            });
            await settleAsync();
            assert.deepStrictEqual(written, ["secret123"], "page clipboard used as fallback");
            assert.ok(
                infoLogs.some((line) => line.includes("osascript")),
                "host error logged via console.info",
            );
            assert.ok(closed, "window closes after the fallback copy");
        } finally {
            globalThis.console.info = origInfo;
        }
    });

    test("copy button shows an error and does not fall back on an indeterminate result", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "detail",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        let closed = false;
        window.close = () => {
            closed = true;
        };
        const written = [];
        Object.defineProperty(window.navigator, "clipboard", {
            value: { writeText: async (text) => written.push(text) },
            configurable: true,
        });

        const detail = document.querySelector("parcel-detail");
        const line = [...detail.shadowRoot.querySelectorAll("parcel-plaintext-line")].find((el) =>
            el.shadowRoot.querySelector(".line").textContent.includes("secret123"),
        );
        const clipboardPromise = nextMessage(popupReceiver, "clipboard", 3000);
        line.shadowRoot.querySelector(".copy").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));

        const msg = await clipboardPromise;
        assert.strictEqual(msg.value, "secret123");
        popupReceiver.postMessage({
            action: "clipboard-result",
            ok: false,
            indeterminate: true,
            error: "Native host call timed out: clipboard",
            requestId: msg.requestId,
        });
        await settleAsync();
        assert.deepStrictEqual(written, [], "page clipboard must not be used when the outcome is unknown");
        const banner = document.querySelector("p.error");
        assert.ok(banner?.textContent.includes("Clipboard state is unknown"), "indeterminate outcome surfaced as an error banner");
        assert.ok(!closed, "window stays open so the user can see the error and retry");
    });

    // -----------------------------------------------------------------------
    // fill flow
    // -----------------------------------------------------------------------

    test("fill intent sends fill message to tabPort", async () => {
        // Directly send plaintext with fill intent — the popup forwards it to
        // tabPort regardless of whether a match was previously rendered.
        const popupReceiver = portReceivers["popup"];
        const tabPortReceiver = portReceivers["broadcast"];
        const fillPromise = nextMessage(tabPortReceiver, "fill", 3000);

        popupReceiver.postMessage({
            action: "plaintext",
            intent: "fill",
            plaintext: "user: alice\npassword: secret123\n",
        });

        const msg = await fillPromise;
        assert.strictEqual(msg.action, "fill");
        assert.ok(msg.token);
        assert.ok(msg.plaintext);
        // F34M guard: the content script only checks the origin of fills that
        // carry one, so the popup must keep sending the reported frame origin.
        assert.strictEqual(msg.origin, "https://example.com", "fill must carry the frame origin reported by the content script");
    });

    test("undeliverable fill shows an error", async () => {
        const popupReceiver = portReceivers["popup"];
        const tabPort = portCallers["broadcast"];
        const originalConnect = chrome.tabs.connect;
        tabPort.disconnect();
        chrome.tabs.connect = () => {
            throw new Error("Receiving end does not exist");
        };
        try {
            popupReceiver.postMessage({
                action: "plaintext",
                intent: "fill",
                plaintext: "user: alice\npassword: secret123\n",
            });
            await settleAsync();
            assert.match(document.querySelector("p.error")?.textContent || "", /could not contact the page/i);
        } finally {
            chrome.tabs.connect = originalConnect;
        }
    });

    test("fill intent updates history in storage", async () => {
        const url = new URL("https://example.com/login");
        const hash = sha256Native(url.origin);
        const scope = sha256Native("default");

        // The popup's `update()` function sends a `match` request with the
        // current history array.  We need to test the full round-trip: click
        // an entry, catch the `decrypt` request, send back `plaintext fill`,
        // and verify storage was written.
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "test/site.com",
                    name: "site.com",
                    rule: { tag: "login", color: "ff0000", strip: "" },
                    sortOrder: 1,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        // Capture the next message (decrypt) that the popup sends on its *port*
        // object (which is the runtime.connect("popup") caller) – but from the
        // mock's point of view the only receiver we can observe is the tab-side
        // receiver for the popup-bridge.  The popup calls `port.postMessage()`
        // on the `popup` runtime port; caller -> receiver.bOnMessage.
        const decryptPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timeout waiting for decrypt")), 3000);
            const listener = (msg) => {
                if (msg?.action === "decrypt") {
                    clearTimeout(timer);
                    popupReceiver.onMessage.removeListener(listener);
                    resolve(msg);
                }
            };
            popupReceiver.onMessage.addListener(listener);
        });

        const li = document.querySelector("ul#entries > li");
        li.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        await settleAsync();

        const decryptMsg = await decryptPromise;
        assert.strictEqual(decryptMsg.intent, "fill");

        // Reply with plaintext fill so the popup writes history to storage
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "fill",
            plaintext: "user: alice\npassword: secret123\n",
        });
        await settleAsync();

        const stored = await chrome.storage.local.get(`history:${scope}:${hash}`);
        const hist = stored[`history:${scope}:${hash}`];
        assert.ok(hist && hist.length > 0, "history updated after fill click");
    });

    test("clicking a card entry does not add it to history", async () => {
        const url = new URL("https://example.com/login");
        const hash = sha256Native(url.origin);
        const scope = sha256Native("default");
        const cardPathHash = sha256Native("cards/example.com/visa");

        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({
            action: "match",
            entries: [
                {
                    path: "cards/example.com/visa",
                    name: "example.com/visa",
                    rule: { tag: "card", color: "0066cc", strip: "", class: "card" },
                    sortOrder: 1,
                    isInHistory: false,
                },
            ],
        });
        await settleAsync();

        // Capture the decrypt request the popup sends on click
        const decryptPromise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timeout waiting for decrypt")), 3000);
            const listener = (msg) => {
                if (msg?.action === "decrypt") {
                    clearTimeout(timer);
                    popupReceiver.onMessage.removeListener(listener);
                    resolve(msg);
                }
            };
            popupReceiver.onMessage.addListener(listener);
        });

        const li = document.querySelector("ul#entries > li");
        li.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        await settleAsync();

        const decryptMsg = await decryptPromise;
        assert.strictEqual(decryptMsg.intent, "fill");

        // Reply with plaintext fill so the popup attempts to write history
        popupReceiver.postMessage({
            action: "plaintext",
            intent: "fill",
            plaintext: "card: 4111111111111111\n",
        });
        await settleAsync();

        // The card entry's hash must NOT be in the stored history
        const stored = await chrome.storage.local.get(`history:${scope}:${hash}`);
        const hist = stored[`history:${scope}:${hash}`] || [];
        const cardInHistory = hist.some((h) => h.path === cardPathHash);
        assert.ok(!cardInHistory, "card entry was not added to history");
    });

    test("fill history is scoped to the tab's container", async () => {
        const url = new URL("https://example.com/login");
        const originHash = sha256Native(url.origin);
        const containerScope = sha256Native("firefox-container-1");
        const defaultScope = sha256Native("default");
        const entryPathHash = sha256Native("test/site.com");

        // A second popup instance bound to a container tab via cookieStoreId.
        // Globals are swapped for the fresh import, then restored afterwards.
        const savedGlobals = {
            window: globalThis.window,
            document: globalThis.document,
            Event: globalThis.Event,
            CustomEvent: globalThis.CustomEvent,
            MouseEvent: globalThis.MouseEvent,
            HTMLElement: globalThis.HTMLElement,
            customElements: globalThis.customElements,
            location: globalThis.location,
            chrome: globalThis.chrome,
        };
        try {
            const containerDom = new JSDOM(popupHtml, { url: "http://localhost/", pretendToBeVisual: true });
            const cWindow = containerDom.window;
            const cDocument = cWindow.document;

            if (!cWindow.Element.prototype.checkVisibility) {
                cWindow.Element.prototype.checkVisibility = function () {
                    return this.style.display !== "none" && this.style.display !== "hidden";
                };
            }
            if (!cWindow.crypto.randomUUID) {
                cWindow.crypto.randomUUID = () => "test-uuid-" + Math.random().toString(36).slice(2);
            }
            const origAttachShadow = cWindow.Element.prototype.attachShadow;
            cWindow.Element.prototype.attachShadow = function (opts) {
                const root = origAttachShadow.call(this, opts);
                Object.defineProperty(this, "shadowRoot", { value: root, configurable: true });
                return root;
            };
            cWindow.close = () => {};
            cWindow.Element.prototype.scrollIntoView = function () {};

            globalThis.window = cWindow;
            globalThis.document = cDocument;
            globalThis.Event = cWindow.Event;
            globalThis.CustomEvent = cWindow.CustomEvent;
            globalThis.MouseEvent = cWindow.MouseEvent;
            globalThis.HTMLElement = cWindow.HTMLElement;
            globalThis.customElements = cWindow.customElements;
            globalThis.location = cWindow.location;

            const containerMock = createChromeMock({ baseUrl: "file://" + process.cwd() + "/src/" });
            containerMock.installChrome();
            containerMock.installBrowserPolyfills();
            containerMock.setCurrentTab({ id: 42, url: "https://example.com/login", cookieStoreId: "firefox-container-1" });

            // Seed the default container's history for this origin. The
            // container popup must neither read nor overwrite it.
            await containerMock.chrome.storage.local.set({
                [`history:${defaultScope}:${originHash}`]: [{ path: entryPathHash, when: Date.now() }],
            });

            let containerPopupReceiver = null;
            chrome.runtime.onConnect.addListener((receiver) => {
                if (receiver.name !== "popup") return;
                containerPopupReceiver = receiver;
                receiver.onMessage.addListener((msg) => {
                    if (msg?.action === "config") receiver.postMessage({ action: "config", config: makeValidConfig() });
                    else if (msg?.action === "scope")
                        receiver.postMessage({ action: "scope", features: ["context", "fill", "http", "passkey"] });
                });
            });

            // Ack fills from the tab-port side so the popup records history
            const origTabsConnect = chrome.tabs.connect.bind(chrome.tabs);
            chrome.tabs.connect = function (tabId, info = {}) {
                const caller = origTabsConnect(tabId, info);
                const pair = containerMock.findTabPort(tabId, info.frameId ?? 0);
                if (pair) {
                    pair.onMessage.addListener((msg) => {
                        if (msg?.action === "ready") pair.postMessage({ action: "origin", origin: "https://example.com" });
                        else if (msg?.action === "fill" || msg?.action === "fill-value")
                            pair.postMessage({ action: "ack", ack: msg.action });
                    });
                }
                return caller;
            };

            await import("../src/js/popup.js?container-scope");
            await settleAsync();

            containerPopupReceiver.postMessage({
                action: "match",
                entries: [
                    {
                        path: "test/site.com",
                        name: "site.com",
                        rule: { tag: "login", color: "ff0000", strip: "" },
                        sortOrder: 1,
                        isInHistory: false,
                    },
                ],
            });
            await settleAsync();

            const li = cDocument.querySelector("ul#entries > li");
            assert.ok(li, "list item rendered");
            assert.ok(!li.querySelector("button.historyNuke"), "default-container history not shown in the container popup");

            // Fill round-trip so the popup writes history for the entry
            const decryptPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("Timeout waiting for decrypt")), 3000);
                const listener = (msg) => {
                    if (msg?.action === "decrypt") {
                        clearTimeout(timer);
                        containerPopupReceiver.onMessage.removeListener(listener);
                        resolve(msg);
                    }
                };
                containerPopupReceiver.onMessage.addListener(listener);
            });
            li.dispatchEvent(new cWindow.MouseEvent("click", { bubbles: true }));
            await settleAsync();

            const decryptMsg = await decryptPromise;
            assert.strictEqual(decryptMsg.intent, "fill");

            containerPopupReceiver.postMessage({
                action: "plaintext",
                intent: "fill",
                plaintext: "user: alice\nsecret: secret123\n",
            });
            await settleAsync();
            await settleAsync();

            // The fill must be recorded under the container's scope only
            const stored = await containerMock.chrome.storage.local.get(null);
            const containerHistory = stored[`history:${containerScope}:${originHash}`];
            assert.ok(
                Array.isArray(containerHistory) && containerHistory.some((h) => h.path === entryPathHash),
                "fill recorded under the container scope",
            );
            const defaultHistory = stored[`history:${defaultScope}:${originHash}`];
            assert.ok(
                Array.isArray(defaultHistory) && defaultHistory.length === 1 && defaultHistory[0].path === entryPathHash,
                "default-container history untouched",
            );
        } finally {
            Object.assign(globalThis, savedGlobals);
        }
    });

    // -----------------------------------------------------------------------
    // error display
    // -----------------------------------------------------------------------

    test("error message renders error paragraph", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "error", error: "Something went wrong" });
        await settleAsync();

        const errP = document.querySelector("p.error");
        assert.ok(errP, "error paragraph rendered");
        assert.strictEqual(errP.textContent, "Something went wrong");
    });

    test("clear-errors removes all errors", async () => {
        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "error", error: "First error" });
        await settleAsync();
        popupReceiver.postMessage({ action: "clear-errors" });
        await settleAsync();

        assert.strictEqual(document.querySelectorAll("p.error").length, 0, "all errors removed");
    });

    test("clear-errors with category removes matching errors only", async () => {
        // Manually insert two categorized errors (the popup's own error handler
        // always removes all existing errors before inserting a new one, so we
        // bypass it for this test).
        const p1 = document.createElement("p");
        p1.classList.add("error", "error-category-native");
        p1.textContent = "Native error";
        document.body.insertAdjacentElement("afterbegin", p1);

        const p2 = document.createElement("p");
        p2.classList.add("error", "error-category-network");
        p2.textContent = "Network error";
        document.body.insertAdjacentElement("afterbegin", p2);

        assert.strictEqual(document.querySelectorAll("p.error").length, 2, "two errors present");

        const popupReceiver = portReceivers["popup"];
        popupReceiver.postMessage({ action: "clear-errors", category: "native" });
        await settleAsync();

        assert.strictEqual(document.querySelectorAll("p.error").length, 1, "one error remains");
        assert.strictEqual(document.querySelector("p.error").textContent, "Network error");
    });

    test("host-init errors take priority until cleared", async () => {
        document.querySelectorAll("p.error").forEach((el) => el.remove());
        const popupReceiver = portReceivers["popup"];
        const tabReceiver = portReceivers["broadcast"];

        popupReceiver.postMessage({ action: "error", error: "Host hash mismatch", category: "host-init" });
        await settleAsync();
        assert.strictEqual(document.querySelectorAll("p.error").length, 1);
        assert.ok(document.querySelector("p.error").classList.contains("error-priority-host-init"));
        assert.strictEqual(document.querySelector("p.error")._errorTimer, undefined, "host-init errors do not expire");
        tabReceiver.postMessage({ action: "error", error: "Configuration unavailable" });
        await settleAsync();
        assert.strictEqual(document.querySelector("p.error")?.textContent, "Host hash mismatch");
        assert.strictEqual(document.querySelectorAll("p.error").length, 1);

        popupReceiver.postMessage({ action: "error", error: "Updated host failure", category: "host-init" });
        await settleAsync();
        assert.strictEqual(document.querySelector("p.error")?.textContent, "Updated host failure");
        assert.strictEqual(document.querySelectorAll("p.error").length, 1);

        popupReceiver.postMessage({ action: "clear-errors", category: "host-init" });
        await settleAsync();
        assert.strictEqual(
            document.querySelector("p.error")?.textContent,
            "Configuration unavailable",
            "deferred errors replay after recovery",
        );
        assert.strictEqual(document.querySelectorAll("p.error").length, 1);
        tabReceiver.postMessage({ action: "error", error: "Page unavailable" });
        await settleAsync();
        assert.strictEqual(document.querySelector("p.error")?.textContent, "Page unavailable");
        popupReceiver.postMessage({ action: "clear-errors" });
        await settleAsync();

        popupReceiver.postMessage({ action: "error", error: "Host hash mismatch", category: "host-init" });
        await settleAsync();
        tabReceiver.postMessage({ action: "error", error: "Stale configuration error", category: "config" });
        await settleAsync();
        popupReceiver.postMessage({ action: "clear-errors", category: "config" });
        await settleAsync();
        popupReceiver.postMessage({ action: "clear-errors", category: "host-init" });
        await settleAsync();
        assert.strictEqual(document.querySelector("p.error"), null, "category clearing cancels the deferred error");
        assert.strictEqual(document.querySelector("#status-text").textContent, "Idle", "clearing the final error resets the status");
    });

    test("ordinary error expiry resets the status", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        portReceivers["broadcast"].postMessage({ action: "error", error: "Temporary page error" });
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.strictEqual(document.querySelector("p.error")?.textContent, "Temporary page error");
        assert.strictEqual(document.querySelector("#status-text").textContent, "Error");

        t.mock.timers.tick(5000);
        assert.strictEqual(document.querySelector("p.error"), null);
        assert.strictEqual(document.querySelector("#status-text").textContent, "Idle");
        t.mock.timers.reset();
    });

    test("stashed host-init errors retain their category without priority or persistence", async () => {
        const popupReceiver = portReceivers["popup"];
        const tabReceiver = portReceivers["broadcast"];
        tabReceiver.postMessage({ action: "error", error: "An earlier error occurred: host failed", category: "host-init" });
        await settleAsync();

        const replay = document.querySelector("p.error");
        assert.ok(replay.classList.contains("error-category-host-init"));
        assert.ok(!replay.classList.contains("error-priority-host-init"));
        assert.ok(replay._errorTimer, "historical host-init errors expire normally");

        popupReceiver.postMessage({ action: "error", error: "New match error", category: "match" });
        await settleAsync();
        assert.strictEqual(document.querySelector("p.error")?.textContent, "New match error");
        popupReceiver.postMessage({ action: "clear-errors" });
        await settleAsync();
    });

    // -----------------------------------------------------------------------
    // target class detection (toolbar popup)
    // -----------------------------------------------------------------------

    test("origin message with card targets re-runs the search with includeClasses", async () => {
        // The toolbar popup defaults to origin-limited results. When the content
        // script reports fillable fields, the popup re-runs the search with those
        // classes made eligible; the agent enforces the per-entry origin binding.
        const popupReceiver = portReceivers["popup"];
        const tabReceiver = portReceivers["broadcast"];

        const matchRequest = nextMessage(popupReceiver, "match", 3000);
        tabReceiver.postMessage({ action: "origin", origin: "https://example.com", targetClasses: ["login", "card"] });
        const msg = await matchRequest;
        assert.deepStrictEqual(msg.includeClasses, ["login", "card"], "page classes are offered for the agent to gate");
        assert.strictEqual(msg.limit, true, "origin limiting still applies to other entries");
    });

    test("overlapping match responses never duplicate entries", async () => {
        // The toolbar popup re-runs its search when the origin message widens the
        // class filter; that second response lands while the first render is
        // mid-await. Renders must be serialised so a rebuilt entry never appears twice.
        const popupReceiver = portReceivers["popup"];
        const entry = {
            path: "test/site.com",
            name: "site.com",
            rule: { tag: "login", color: "ff0000", strip: "" },
            sortOrder: 1,
            isInHistory: false,
        };

        popupReceiver.postMessage({ action: "match", entries: [entry] });
        popupReceiver.postMessage({ action: "match", entries: [entry] });
        await settleAsync();

        const lis = document.querySelectorAll('ul#entries > li[data-path="test/site.com"]');
        assert.strictEqual(lis.length, 1, "the entry is rendered exactly once");
    });

    test("fill recovers over a fresh port after the tab port dies mid-popup", async () => {
        const popupReceiver = portReceivers["popup"];
        const staleReceiver = portReceivers["broadcast"];
        const readyBefore = readyAcknowledgements;
        const fillsBefore = fillsReceived;
        portCallers["broadcast"].disconnect();
        await settleAsync();

        popupReceiver.postMessage({
            action: "plaintext",
            intent: "fill",
            plaintext: "user: bob\npassword: hunter2\n",
        });
        await settleAsync();

        assert.notStrictEqual(portReceivers["broadcast"], staleReceiver, "a fresh tab-port pair was established");
        assert.ok(readyAcknowledgements > readyBefore, "the reconnect re-ran the ready handshake");
        assert.ok(fillsReceived > fillsBefore, "fill was delivered after the reconnect");
        assert.ok(!/could not contact the page/i.test(document.querySelector("p.error")?.textContent || ""), "no contact error shown");
    });

    test("missing fill acknowledgement shows the contact error", async () => {
        const popupReceiver = portReceivers["popup"];
        fillAcksSuppressed = true;
        try {
            popupReceiver.postMessage({
                action: "plaintext",
                intent: "fill",
                plaintext: "user: carol\npassword: letmein\n",
            });
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline && !/could not contact the page/i.test(document.querySelector("p.error")?.textContent || "")) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            assert.match(document.querySelector("p.error")?.textContent || "", /could not contact the page/i);
        } finally {
            fillAcksSuppressed = false;
            document.querySelectorAll("p.error").forEach((el) => el.remove());
        }
    });

    test("missing ready acknowledgements preserve an open detail and show a page-unavailable error", async () => {
        document.querySelectorAll("p.error").forEach((el) => el.remove());
        const noAckDom = new JSDOM(document.documentElement.outerHTML, { url: "http://localhost/", pretendToBeVisual: true });
        globalThis.window = noAckDom.window;
        globalThis.document = noAckDom.window.document;
        globalThis.Event = noAckDom.window.Event;
        globalThis.CustomEvent = noAckDom.window.CustomEvent;
        globalThis.MouseEvent = noAckDom.window.MouseEvent;
        globalThis.HTMLElement = noAckDom.window.HTMLElement;
        globalThis.customElements = noAckDom.window.customElements;
        globalThis.location = noAckDom.window.location;
        noAckDom.window.close = () => {};
        noAckDom.window.Element.prototype.scrollIntoView = function () {};

        const noAckMock = createChromeMock({ baseUrl: "file://" + process.cwd() + "/src/" });
        noAckMock.installChrome();
        noAckMock.installBrowserPolyfills();
        noAckMock.setCurrentTab({ id: 42, url: "https://example.com/login", cookieStoreId: undefined });
        let noAckPopupReceiver;
        chrome.runtime.onConnect.addListener((receiver) => {
            if (receiver.name !== "popup") return;
            noAckPopupReceiver = receiver;
            receiver.onMessage.addListener((msg) => {
                if (msg?.action === "config") receiver.postMessage({ action: "config", config: makeValidConfig() });
                else if (msg?.action === "scope")
                    receiver.postMessage({ action: "scope", features: ["context", "fill", "http", "passkey"] });
            });
        });

        const importing = import("../src/js/popup.js?no-ready-ack");
        const deadline = Date.now() + 1000;
        while (!noAckPopupReceiver && Date.now() < deadline) {
            await settleAsync();
        }
        assert.ok(noAckPopupReceiver, "popup background port opened before readiness retries finished");
        noAckPopupReceiver.postMessage({ action: "plaintext", intent: "detail", plaintext: "user: alice\npassword: secret123" });
        await settleAsync();
        await settleAsync();
        const detail = globalThis.document.querySelector("parcel-detail");
        const shade = globalThis.document.getElementById("modal-shade");
        shade.classList.remove("hidden");
        assert.ok(detail, "detail opened before readiness timeout");

        await importing;
        const readinessDeadline = Date.now() + 3000;
        let banner;
        while (Date.now() < readinessDeadline) {
            banner = globalThis.document.querySelector("p.error.error-category-page-unavailable");
            if (banner) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.match(banner?.textContent || "", /has not responded yet/i);
        assert.strictEqual(globalThis.document.querySelector("parcel-detail"), detail, "readiness timeout preserves the detail");
        assert.ok(!shade.classList.contains("hidden"), "readiness timeout preserves the modal shade");
        detail.remove();
        shade.classList.add("hidden");
        await settleAsync();
    });

    test("startup host-init errors survive repeated tab and ready failures", async () => {
        document.querySelectorAll("p.error").forEach((el) => el.remove());
        const startupDom = new JSDOM(document.documentElement.outerHTML, { url: "http://localhost/", pretendToBeVisual: true });
        globalThis.window = startupDom.window;
        globalThis.document = startupDom.window.document;
        globalThis.Event = startupDom.window.Event;
        globalThis.CustomEvent = startupDom.window.CustomEvent;
        globalThis.MouseEvent = startupDom.window.MouseEvent;
        globalThis.HTMLElement = startupDom.window.HTMLElement;
        globalThis.customElements = startupDom.window.customElements;
        globalThis.location = startupDom.window.location;
        startupDom.window.close = () => {};
        startupDom.window.Element.prototype.scrollIntoView = function () {};

        const startupMock = createChromeMock({ baseUrl: "file://" + process.cwd() + "/src/" });
        startupMock.installChrome();
        startupMock.installBrowserPolyfills();
        startupMock.setCurrentTab({ id: 42, url: "https://example.com/login", cookieStoreId: undefined });
        chrome.runtime.onConnect.addListener((receiver) => {
            if (receiver.name !== "popup") return;
            receiver.onMessage.addListener((msg) => {
                if (["config", "scope", "match"].includes(msg?.action)) {
                    receiver.postMessage({ action: "error", error: "Host hash mismatch", category: "host-init" });
                }
            });
        });
        const tabsConnect = chrome.tabs.connect.bind(chrome.tabs);
        chrome.tabs.connect = (tabId, info = {}) => {
            const caller = tabsConnect(tabId, info);
            const pair = startupMock.findTabPort(tabId, info.frameId ?? 0);
            pair?.onMessage.addListener((msg) => {
                if (msg?.action === "ready") pair.postMessage({ action: "error", error: "Configuration unavailable" });
            });
            return caller;
        };

        await import("../src/js/popup.js?startup-host-init-errors");
        await new Promise((resolve) => setTimeout(resolve, 1900));
        assert.strictEqual(globalThis.document.querySelector("p.error")?.textContent, "Host hash mismatch");
    });

    test("fill before the origin handshake carries the tab URL origin (F68M)", async () => {
        // Content script never answers "ready"; the fill must still carry an origin (F68M).
        const noHsDom = new JSDOM(document.documentElement.outerHTML, { url: "http://localhost/", pretendToBeVisual: true });
        globalThis.window = noHsDom.window;
        globalThis.document = noHsDom.window.document;
        globalThis.Event = noHsDom.window.Event;
        globalThis.CustomEvent = noHsDom.window.CustomEvent;
        globalThis.MouseEvent = noHsDom.window.MouseEvent;
        globalThis.HTMLElement = noHsDom.window.HTMLElement;
        globalThis.customElements = noHsDom.window.customElements;
        globalThis.location = noHsDom.window.location;
        noHsDom.window.close = () => {};
        noHsDom.window.Element.prototype.scrollIntoView = function () {};

        const noHsMock = createChromeMock({ baseUrl: "file://" + process.cwd() + "/src/" });
        const prevChrome = globalThis.chrome;
        noHsMock.installChrome();
        try {
            noHsMock.installBrowserPolyfills();
            noHsMock.setCurrentTab({ id: 42, url: "https://example.com/login", cookieStoreId: undefined });

            let noHsPopupReceiver = null;
            chrome.runtime.onConnect.addListener((receiver) => {
                if (receiver.name !== "popup") return;
                noHsPopupReceiver = receiver;
                receiver.onMessage.addListener((msg) => {
                    if (msg?.action === "config") receiver.postMessage({ action: "config", config: makeValidConfig() });
                    else if (msg?.action === "scope")
                        receiver.postMessage({ action: "scope", features: ["context", "fill", "http", "passkey"] });
                });
            });

            // Capture the content-script side of the tab port without ever answering "ready".
            let tabPair = null;
            const origTabsConnect = chrome.tabs.connect.bind(chrome.tabs);
            chrome.tabs.connect = function (tabId, info = {}) {
                const caller = origTabsConnect(tabId, info);
                tabPair = noHsMock.findTabPort(tabId, info.frameId ?? 0);
                return caller;
            };

            await import("../src/js/popup.js?no-handshake-fill");
            await settleAsync();
            assert.ok(tabPair, "tab port connected");

            const fillPromise = nextMessage(tabPair, "fill", 3000);
            noHsPopupReceiver.postMessage({
                action: "plaintext",
                intent: "fill",
                plaintext: "user: alice\npassword: secret123\n",
            });
            const msg = await fillPromise;
            assert.strictEqual(msg.origin, "https://example.com", "fill carries the origin seeded from tab.url");
        } finally {
            // Restore the suite-wide mock so later tests are not bound to this test's chrome.
            globalThis.chrome = prevChrome;
        }
    });
});
