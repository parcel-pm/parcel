# Plan for parcel issue #247: context popup below modal dialogs

Status: slice 0 is implemented; automated validation and cross-cut review are complete. Manual Chrome and Firefox validation is pending because no browser executable is available in the implementation environment.

Issue: https://github.com/parcel-pm/parcel/issues/247

## Goal

Ensure the inline context popup appears and remains usable above page content displayed with `HTMLDialogElement.showModal()`.

The fix should preserve the existing popup iframe, placement and resize behavior, focus behavior, and dismissal paths. It should not change the passkey, passkey-conflict, or HTTP-auth scrim modes, and should not alter the toolbar popup.

## Proposed design

### Wrap the context popup host in a native modal dialog

In `src/js/integration.js`, keep the ordinary context popup's `.parcel-popup` host as a `<div>` with its closed shadow root and existing extension-origin iframe, and wrap that host in a `<dialog>`. A dialog cannot itself host a shadow root, so replacing the existing host with a dialog is not viable. After appending the wrapper, open it with `showModal()` so the browser places the complete popup in the top layer above page-created modal dialogs. The wrapper has zero-size, overflow-visible layout; the existing popup host continues to own its dimensions and geometry.

Keep the existing `<div>` host and animations for `SCRIM_MODES`. Those modes already cover the viewport and have their own scrim lifecycle; adding a second native scrim and modal lifecycle would be an unrelated behavior change.

Do not add dependencies or change `src/js/popup.js`, the iframe URL, token handling, clipboard delegation, or background-worker messaging.

### Preserve positioning and resizing

The context popup host inside the top-layer wrapper uses fixed, viewport-relative coordinates. Separate context-dialog coordinate normalization from the existing absolute, document-coordinate scrim path rather than applying `window.scrollX` and `window.scrollY` twice. While open, the popup remains fixed in the viewport rather than following its target during scrolling; real-browser validation should confirm this intentional modal behavior.

Retain the existing behavior for:

- placement below the target where space permits, otherwise above it;
- horizontal clamping to the viewport;
- constraining iframe content height and centering when neither side has enough space;
- target positions originating in nested iframes;
- subsequent `resize-popup` messages.

Reset native dialog defaults that would interfere with the current appearance, including UA margins, padding, maximum dimensions, and backdrop styling. The context popup should not gain a visible dimmed backdrop merely because it uses `showModal()`.

### Make native modal dismissal clean up the popup

Native modal behavior requires explicit integration with the existing `removePopup()` lifecycle:

- Handle the dialog's `cancel` event so Escape removes the popup instead of merely closing it and leaving a stale `.parcel-popup` host in the document.
- Close an open dialog before removal, including cleanup initiated by `close-popup`, replacement by another popup, filling, and test teardown. Also listen for external `close` events so closing the wrapper through another path cannot leave a stale popup or iframe behind.
- Preserve outside-click dismissal by handling clicks whose event target is the dialog wrapper and whose coordinates fall outside the popup host's `getBoundingClientRect()` bounds. Do not dismiss clicks on blank space or borders inside the popup merely because their target is the dialog element.
- Accept the native modal interaction tradeoff: the page outside the dialog is inert, so the first outside click dismisses Parcel only and is not forwarded to the underlying page. The originating field also cannot be clicked to toggle the popup while it is modal. The existing document-level `untargeted-click` route cannot handle these clicks while the dialog is open.
- Rely on native dialog focus containment and restoration, while retaining the existing explicit `focus-popup` and `focus-target` message flows. Closing before removal should restore focus to the originating field where possible without closing or shifting focus away from the underlying page-owned dialog.

Do not introduce a second dismissal or focus management system. Update the `POPUP_BORDER_HEIGHT` comment so it no longer describes the context host specifically as a `div`.

## Implementation slice

0. **Context dialog and regression coverage.** Implemented and automatically validated. Updated `src/js/integration.js` to wrap context popups in a modal dialog, with viewport-relative placement and complete cancel, backdrop, close, and removal handling. Extend `test/integration-harness.js` only as needed to model dialog `showModal()`, `close()`, `open` state, and relevant events that JSDOM does not provide. Keep this shim minimal: do not simulate focus trapping, page inertness, or top-layer ordering. Add focused cases in `test/integration.test.js` proving that context popups are opened modally, contain the same iframe, resize correctly, close on Escape and geometrically outside backdrop interaction, ignore clicks inside the dialog bounds, and are removed through the existing close path. Verify that scrim-mode creation remains on its existing non-dialog path. This slice is independently testable and has no dependencies on later work.

## Validation

### Automated tests

Run `node --test test/integration.test.js` during implementation and `node --test test/webauthn-integration.test.js` to check that scrim modes are unchanged.

Cover at least:

- an ordinary context popup retains its div shadow host inside a dialog wrapper, and `showModal()` was invoked on the wrapper;
- its shadow-root iframe retains the existing URL and `clipboard-write` delegation;
- resize messages still update the host dimensions;
- `close-popup`, Escape, and clicks outside the dialog bounds remove the host and leave no open dialog behind;
- clicks targeted at the dialog but inside its bounds do not dismiss it;
- an ordinary page dialog already opened with `showModal()` does not prevent Parcel from opening its own modal dialog;
- the existing focus-message behavior and popup replacement behavior still pass;
- passkey, passkey-conflict, and HTTP-auth scrim popups retain their existing host type and animations.

JSDOM tests can verify element type, API calls, state, geometric click handling, and cleanup, but cannot prove browser focus trapping, inertness, top-layer painting, or native hit-testing. Do not simulate those behaviors in the shim or represent the JSDOM assertions as stacking and focus-restoration tests.

Run `make prettier`, then the full `make test` suite before considering the fix complete.

### Real-browser reproduction

Validate the built extension in both Chrome and Firefox with a small local reproduction page containing a fillable input inside a page-owned dialog opened using `showModal()`:

1. Open the page-owned modal and invoke Parcel on the input. Confirm the Parcel popup is visible above it and its controls are clickable.
2. Confirm placement above and below targets, horizontal clamping, height-constrained content, and the centered fallback at a narrow viewport.
3. Confirm behavior after scrolling and for a target inside a nested iframe.
4. Confirm Escape and backdrop clicks dismiss the Parcel popup without closing the underlying page dialog. Verify that an outside click is not forwarded to the inert page and that clicks inside the Parcel dialog do not dismiss it. Confirm focus returns to the originating field where possible and remains appropriately within the underlying page-owned dialog.
5. Confirm filling and the normal close message remove the dialog completely, with no stale backdrop or inert page afterward.
6. Open a passkey or HTTP-auth scrim flow and confirm its existing appearance and dismissal animation are unchanged.

## Non-goals

- Replacing or redesigning the popup iframe UI.
- Changing toolbar-popup behavior.
- Reworking existing scrim modes or general focus messaging.
- Adding a browser-automation framework solely for this fix.
