# rex-page-events

Current release: `v0.1.0`. Versions follow rex-core's rule: [RELEASING.md](https://github.com/bric-digital/rex-core/blob/main/RELEASING.md).

REX module that records page, tab, and window lifecycle events and sends them to rex-core as `persistEvent` messages (so downstream modules like `rex-passive-data-kit` and `rex-local-download` persist them).

## Overview

**rex-page-events** tracks when pages appear, disappear, gain focus, lose focus, when tabs open/navigate/close, and when browser windows close. Each observation produces a single `persistEvent` message, sent through rex-core's `handleMessage`, with `name` `rex-page-event`, `source` `rex-page-events`, the event's time in `when`, and every other field in `payload`. Records carry raw addresses and titles: hiding them by allow, filter and domain-only lists is the job of the `rex-content-processing-redaction-url` content processor, which a collector runs before it stores a record.

- Records page_show / page_hide / load / scroll / click (from content scripts)
- Records tab_open / tab_url_change / tab_focus / tab_blur / tab_close / window_close (from the service worker). Focus comes only from the service worker, so it is recorded on every tab, including pages without the content script, and moving focus into a frame inside a page is not a focus change.
- Per-tab session_id (UUID) minted at tab_open, carried on every subsequent event for that tab
- Tab state is kept in `chrome.storage.session`, so a tab keeps its session_id and durations when Chrome stops and restarts the idle service worker. Session storage is cleared when the browser restarts and when the extension is updated, reloaded or disabled. A tab already open then starts a new session_id at its next address change or page event, with no `tab_open`, and its `tab_lifetime_ms`, focus and dwell times count from that event. A tab closed or brought to the front before then records nothing.
- `tab_close` events carry `tab_lifetime_ms` and `focus_duration_ms` (accumulated time the tab was actually focused)
- An extension that loads this module without `rex-content-processing-redaction-url` stores every address raw.
- Link following (`link_follow` and `link_follow_end`) is the job of `rex-link-follow`, which takes clicks from this module's browser part through `onClickSent`.
- Each event type can be switched off in configuration; all are on by default.

## Event Schema

Every event shares the name `rex-page-event` and is distinguished by `event_type`. There are eleven event types in the current implementation.

| `event_type` | Source | Notes |
|---|---|---|
| `tab_open` | `chrome.tabs.onCreated` | Mints a new per-tab `session_id` |
| `tab_url_change` | `chrome.tabs.onUpdated` (with `changeInfo.url`) | Records in-tab navigation |
| `tab_focus` | `chrome.tabs.onActivated` + `chrome.windows.onFocusChanged` | Starts the focus clock |
| `tab_blur` | Same listeners, losing focus | Accumulates into `focus_duration_ms` |
| `page_show` | Content-script `window.pageshow` | Includes bfcache `persisted` flag |
| `page_hide` | Content-script `window.pagehide` | Includes bfcache `persisted` flag |
| `tab_close` | `chrome.tabs.onRemoved` | Carries `tab_lifetime_ms` and `focus_duration_ms` |
| `window_close` | `chrome.windows.onRemoved` | Emitted once per window close |
| `load` | Content-script `window.load`, or Navigation Timing when the script arrives after load | Once per document, at the time `load` began |
| `scroll` | Content-script `window.scrollend`, no closer than `scroll_pause_delay` (100 ms by default) to the last record; without `scrollend`, `window.scroll` after a pause of `scroll_pause_delay` | Also at the start, on leaving during a pause, and on return from the bfcache |
| `click` | Content-script `click`, `contextmenu` and `auxclick`, in the capture phase | One record per button press, on a link or not; carries `click_type`, `modifier_keys` and link metadata |

### Where each field comes from

| Field | Source |
|---|---|
| `name` | The message's `name`: `"rex-page-event"` for every event |
| `event_type` | One of the eleven types in the table above |
| `session_id` | `crypto.randomUUID()` — minted once on `tab_open` (or on first observed event for a tab whose `onCreated` was missed), then attached to every subsequent event for that tab |
| `tab_id` | `chrome.tabs.*` listeners (the active listener's `tabId` argument), or `sender.tab.id` for content-script-originated events |
| `window_id` | Same listeners / `sender.tab.windowId` |
| `url` | For service-worker events: the `chrome.tabs.Tab` handed to the listener. For content-script events (`page_show`, `page_hide`, `load`, `scroll`, `click`): `location.href` captured in the page context. |
| `title` | Same two sources as `url` (`tab.title` in the service worker, `document.title` in the page). |
| `date` | The message's `when`, a rex-core `DateString`: `Date.now()`, captured once per event. For `load`, the time `load` began (`performance.timeOrigin + loadEventStart`) |
| `persisted` | Only on `page_show` / `page_hide`: the `PageTransitionEvent.persisted` bfcache flag |
| `scroll_position` | Only on `scroll`: a `ScrollPosition` object (`src/types.mts`) with `top` and `left` (`window.scrollY` and `window.scrollX`), `width` and `height` (`document.documentElement.clientWidth` and `clientHeight`, the visible area), and `document_height` and `document_width` (`scrollHeight` and `scrollWidth`, the full page, so scroll depth can be computed in both directions) |
| `url_shown_at` | Present on **every** event: the `Date.now()` when the event's `url` became active in this tab. Reset on every `tab_url_change` (to `now`) and minted fresh at `tab_open`. This is the **deterministic join key** against `rex-history-visit.visit_time`. |
| `url_focus_duration_ms` | On `tab_url_change` and `tab_close`: ms the user had *this specific URL* focused in this tab. Per-URL, not per-tab — reset on every `tab_url_change`. |
| `url_dwell_ms` | On `tab_url_change` and `tab_close`: wall-clock ms the URL was the active URL in this tab (regardless of focus). Useful for differentiating "tab in background for an hour" from "user actively reading." |
| `previous_url` | Only on `tab_url_change`: the URL that preceded the outgoing `url` in this same tab (i.e. two hops of in-tab history). Absent on the first `tab_url_change` of a tab. |
| `opener_tab_id` | Only on `tab_open` when Chrome reports an opener tab (middle-click, `target="_blank"`, `window.open`, Ctrl/Cmd-click, "Open link in new tab"): the tab id that spawned this tab. Absent for tabs opened from the address bar, bookmarks, new-tab button, session restore, or an external application. |
| `opener_url` | Only on `tab_open` when `opener_tab_id` is present **and** this module has state for the opener tab: the opener tab's current URL at the moment the new tab was created. |
| `tab_lifetime_ms` | Only on `tab_close`: wall-clock ms between `tab_open` and the close event |
| `focus_duration_ms` | Only on `tab_close`: accumulated ms the tab was focused **across its entire lifetime** (all URL segments combined). Sum of every segment's `url_focus_duration_ms`. |
| `is_window_closing` | Only on `tab_close`: the `isWindowClosing` flag from `chrome.tabs.onRemoved`'s `removeInfo` — `true` when the tab closed because its window did |
| `window_id` (on `window_close`) | From `chrome.windows.onRemoved` |

### Example records

Each example shows a record as a collector such as `rex-passive-data-kit` stores it: the message's `name`, its `when` as `date` in epoch milliseconds, and the fields of its `payload`.

**`tab_open`** — a new tab appears. `url_shown_at` equals `date` because the URL just became active. When Chrome reports an opener tab (e.g. middle-click on a link), `opener_tab_id` and `opener_url` are included — see **Cross-tab referral linkage** below:

```json
{
  "name": "rex-page-event",
  "event_type": "tab_open",
  "session_id": "b4e9f1a2-3c5d-4e7a-9b1c-8d2e0f3a4b5c",
  "tab_id": 8473,
  "window_id": 12,
  "url": "https://www.cnbc.com/2026/04/18/fed-rate-decision-markets.html",
  "title": "",
  "url_shown_at": 1745172500000,
  "opener_tab_id": 8472,
  "opener_url": "https://news.ycombinator.com/",
  "date": 1745172500000
}
```

**`tab_focus`** / **`tab_blur`** — focus transitions on an already-open tab. A tab is focused while it is the active tab of the focused browser window. When Chrome loses focus to another application, every focused tab is blurred; when a window gains focus, focused tabs in other windows are blurred and that window's active tab is focused, so its focus time restarts without a tab switch. `url_shown_at` stays pinned to when the URL became active:

```json
{
  "name": "rex-page-event",
  "event_type": "tab_focus",
  "session_id": "b4e9f1a2-3c5d-4e7a-9b1c-8d2e0f3a4b5c",
  "tab_id": 8472,
  "window_id": 12,
  "url": "https://www.cnbc.com/2026/04/18/fed-rate-decision-markets.html",
  "title": "Fed holds rates steady as markets wobble",
  "url_shown_at": 1745172463812,
  "date": 1745172471002
}
```

**`tab_url_change`** — a **segment-flush event**: the payload describes the *outgoing* URL (so it can be linked back to the corresponding `rex-history-visit`). After this event, a new URL segment begins. `previous_url` is the URL that preceded the outgoing one in this same tab; it is absent on a tab's first `tab_url_change`.

```json
{
  "name": "rex-page-event",
  "event_type": "tab_url_change",
  "session_id": "b4e9f1a2-3c5d-4e7a-9b1c-8d2e0f3a4b5c",
  "tab_id": 8472,
  "window_id": 12,
  "url": "https://www.cnbc.com/2026/04/18/fed-rate-decision-markets.html",
  "title": "Fed holds rates steady as markets wobble",
  "url_shown_at": 1745172463812,
  "url_focus_duration_ms": 62300,
  "url_dwell_ms": 87414,
  "previous_url": "https://www.cnbc.com/markets",
  "date": 1745172551226
}
```

**`page_show`** — content-script lifecycle event (carries `persisted`):

```json
{
  "name": "rex-page-event",
  "event_type": "page_show",
  "session_id": "b4e9f1a2-3c5d-4e7a-9b1c-8d2e0f3a4b5c",
  "tab_id": 8472,
  "window_id": 12,
  "url": "https://www.cnbc.com/2026/04/18/fed-rate-decision-markets.html",
  "title": "Fed holds rates steady as markets wobble",
  "url_shown_at": 1745172463812,
  "date": 1745172463950,
  "persisted": false
}
```

**`tab_close`** — carries lifetime dwell fields AND the final URL segment's dwell fields. For a tab that only ever visited one URL, `focus_duration_ms === url_focus_duration_ms` and `tab_lifetime_ms === url_dwell_ms`. For a tab that navigated multiple times, the lifetime fields sum across all segments and the url-prefixed fields describe only the final segment:

```json
{
  "name": "rex-page-event",
  "event_type": "tab_close",
  "session_id": "b4e9f1a2-3c5d-4e7a-9b1c-8d2e0f3a4b5c",
  "tab_id": 8472,
  "window_id": 12,
  "url": "https://www.cnbc.com/2026/04/18/fed-rate-decision-markets.html",
  "title": "Fed holds rates steady as markets wobble",
  "url_shown_at": 1745172463812,
  "date": 1745172551226,
  "tab_lifetime_ms": 87414,
  "focus_duration_ms": 62300,
  "url_focus_duration_ms": 62300,
  "url_dwell_ms": 87414,
  "is_window_closing": false
}
```

**`window_close`** — fired once per closed window. `tab_id` is absent because `window_close` has no per-tab context:

```json
{
  "name": "rex-page-event",
  "event_type": "window_close",
  "session_id": "7f2e8a1b-0c9d-4f6a-8e3b-5c1d2a4b6e7f",
  "window_id": 12,
  "url": "",
  "url_shown_at": 1745172551230,
  "date": 1745172551230
}
```

URL fragments are matched **exactly**: `https://a/#x` and `https://a/#y` are treated as different URLs for event emission.

## Event definitions

BRIC defines load, unload, scroll and click as follows. Each definition names its source, and changes when one of the conditions under **When a definition changes** applies.

### load

- **Definition:** the page's document has finished loading; recorded once per document.
- **Browser event:** `load` on `window`. If the content script arrives after the page has loaded, the load is recorded at once, with its time read from Navigation Timing (`loadEventStart`), so a late script still records the real load time.
- **Not a load:** a return from the back/forward cache (a `page_show` with `persisted: true`), or a same-document navigation such as `history.pushState`.
- **Limits:** a page left before it finishes loading has no `load`, and neither does a page left before the content script arrives. A page Chrome prerendered (loaded in the background before the participant chose it) records when it finished loading, which may be before the participant saw it; prerendering was not seen on Google results pages searched from the address bar (three searches, 2026-10-26). Recorded only once configuration has arrived.
- **Sources:** [HTML, "The end"](https://html.spec.whatwg.org/multipage/parsing.html#the-end); [Navigation Timing Level 2](https://w3c.github.io/navigation-timing/).

### unload

- **Definition:** the page stops being shown in its tab. Every `page_hide` is an unload; no separate event type is recorded.
- **Why `page_hide`:** Chrome no longer fires `unload` and recommends `pagehide` instead. On a normal navigation away Chrome usually keeps the page in the back/forward cache, so `page_hide` usually carries `persisted: true`; `persisted: false` means the browser did not keep the page.
- **Limits:**
  - A kept page that the browser discards later produces no further event; a `page_show` with `persisted: true` follows only if the participant returns.
  - A page left while Chrome had stopped the idle service worker recorded no `page_hide` in testing; the cause is not known. The `tab_url_change` for the same navigation is still recorded.
- **Sources:** [HTML, "Unload a document"](https://html.spec.whatwg.org/multipage/document-lifecycle.html#unload-a-document); [Chrome, "Deprecating the unload event"](https://developer.chrome.com/docs/web-platform/deprecating-unload); [web.dev, "Back/forward cache"](https://web.dev/articles/bfcache).

### scroll

- **Definition:** the page's own scroll position once a scroll ends, recorded no sooner than `scroll_pause_delay` (100 ms by default) after the last record. A scroll that ends sooner is recorded when that gap is up, with the position at that moment. In a browser without `scrollend`, the position once scrolling has paused for `scroll_pause_delay`. Also recorded once configuration has arrived (the starting position), when the page is left while a record is waiting, and when the page returns from the back/forward cache.
- **Browser event:** `scrollend` on `window` where the browser supports it; otherwise `scroll` on `window`, with a timer restarted on every scroll event.
- **Limits:**
  - Only the page's own scroll position; scrolling inside an element with its own scroll bar is not recorded.
  - Each mouse wheel notch can end a scroll of its own, so fast wheel scrolling records up to one position per `scroll_pause_delay`.
  - A position is recorded only after a scroll ends or on leaving, so scrolling down and back up without pausing does not record the furthest point reached. Scroll depth is a lower bound.
  - The `width`, `height`, `document_height` and `document_width` in `scroll_position` are as of the last `scroll` record. Resizing the window, or the page growing as content loads, makes no new record unless it moves the scroll position. Making the window taller at the bottom of a page moves the position up, and that is recorded like a scroll.
  - Scrolls made by the page or the browser, such as a jump to an anchor or a restored position, are recorded like the participant's own.
  - Scrolling before configuration arrives is not recorded. The pause is read once configuration arrives; a configuration change applies from the next page load.
- **Sources:** [CSSOM View, scrolling](https://drafts.csswg.org/cssom-view/#scrolling-events) and [`scrollX`/`scrollY`](https://drafts.csswg.org/cssom-view/#dom-window-scrollx).

### click

- **Definition:** one press of a mouse button on the page, with any button, on a link or not. Each press is recorded once, from one browser event:
  - a primary click, with or without Shift or Command, is `click`;
  - a right click, and a Mac Control-click (button 0 with Control held), is `contextmenu`, recorded as `click_type: right`;
  - `auxclick` is recorded only for the middle button and other buttons, such as a mouse's back and forward buttons, so a right click on Windows, where Chrome also fires `auxclick` after the menu, is still one record.
- **Fields:** `click_id`, `click_type` (`primary`, `middle`, `right` or `other`), `button` (the browser's button number), `modifier_keys` (any of `shift`, `control`, `alt`, `meta`), `click_count` (1 for a single click, 2 for the second click of a double click), `on_link`, `claimed` (`true` only when another module claimed the click; see below), and the usual `url`, `session_id`, `tab_id` and `date`. `url_shown_at` is when the click's page was shown in its tab: when the click arrives after its tab has moved to another page, and the click's page is the page the tab showed just before, it is that page's shown time.
- **Link metadata:** for a click on or inside a link (`a[href]`), `link_url` (the absolute address), `link_text` (the visible text with whitespace collapsed, trimmed, at most 200 characters), `link_label` (the link's `aria-label`, shortened the same way, when it has one) and `link_target` (the `target` attribute, when it has one). `rex-content-processing-redaction-url` hides `link_url`, `link_text` and `link_label` as its lists and `hidden_link_mode` decide.
- **Passive:** the listener never calls `preventDefault` or `stopPropagation` and never delays navigation.
- **Limits:**
  - A click that a page script stops during the capture phase before it reaches this listener is not recorded.
  - A record is made for each activation the page part sees, not only mouse presses: Enter or Space on a link or button (`click_count` 1), and a script's `element.click()` or `dispatchEvent`. A click on a `<label>` may also make a second record; this has not been verified in Chrome.
  - Controls that are not links, such as buttons that script turns into navigation, record `on_link: false`.
  - Links inside a shadow root record `on_link: false`.

### When the service worker does not receive a message

If Chrome replaces a service worker that had stopped answering, it rejects the messages that worker never took. The page sends such a message again, up to three times, half a second apart. The record keeps the time the event happened. It arrives late, so records can reach the server out of order.

- A page that is closed or left before Chrome replaces the worker cannot send its messages again, so those are lost.
- A message the worker took but had not saved when it stopped is not sent again.
- A page opened while the worker is not answering has no content script until a new worker starts, so nothing on it is recorded before then.

### Click IDs and claims for other modules

Other modules in the same page part can tie their own work to a click, say where it leads, and hear when it is sent. These functions are named exports of `@bric/rex-page-events/browser`:

```ts
import { claimClick, clickIdFor, onClickSent } from '@bric/rex-page-events/browser'

clickIdFor(event: Event): string
claimClick(clickId: string, claim?: ClickClaim): void
onClickSent(listener: (message: ClickMessage) => void): () => void
```

- `clickIdFor(event)` returns the same ID for one DOM event, whoever calls it and in whatever order. It is the `click_id` of that click's record.
- `claimClick(clickId, claim)` attaches a `ClickClaim` (`destination_url`, optional) to the click. A second claim for the same ID is merged into the first.
- Each click is sent once, at the first of a `setTimeout(0)` scheduled from the capture listener and `pagehide`. A claim made before then, for example from a `document` capture listener, is recorded on the stored `click` as `claimed: true`; the claim itself is never stored. On a click on a link, a claim's `destination_url` takes the place of the link's own address: `link_url` is that address, so a search engine's redirect link is never stored. A module that claims a redirect link should give the real destination as `destination_url`. A claim made after the click is sent is not recorded.
- Sending does not depend on any bubble-phase listener, so a page that stops propagation still has its click recorded once.
- `onClickSent(listener)` calls the listener with each click message exactly as it is sent, claim included, after it is sent. It returns a function that removes the listener. A listener that throws is logged with a warning and stops neither the click record nor the other listeners. `rex-link-follow` uses it to take each click.
- A module that uses `clickIdFor`, `claimClick` or `onClickSent` must load the same copy of `@bric/rex-page-events/browser` as the extension. A second copy keeps its own IDs and claims, so they are not shared with the click record.

### When a definition changes

- A specification it relies on changes, for example CSSOM View's `scrollend` reaching Recommendation, or HTML changing `pagehide`.
- Chrome or Edge changes how an event fires, as Chrome did with `unload`.
- BRIC sets a different definition for a study.
- Research that BRIC adopts defines the measure differently.

## Cross-tab referral linkage

When a user opens a link in a new tab (middle-click, `target="_blank"`, `window.open`, Ctrl/Cmd-click, "Open link in new tab" context menu), the `tab_open` event carries `opener_tab_id` and — when this module has state for the opener — `opener_url`. `opener_url` is the opener tab's URL **at the moment the new tab was created**. It is recorded once and not revised if the opener subsequently navigates away; that is deliberate, because the referral relationship is defined at the instant of the click.

Known limitations:

- **Cross-profile / incognito openers**: Chrome does not populate `openerTabId` across profile boundaries or from incognito to normal windows (and vice versa). Links opened across that boundary will appear unattributed (no `opener_tab_id`, no `opener_url`). This is a Chrome API constraint and cannot be worked around from within the extension.
- **`rel="noopener"` links**: Chrome's `openerTabId` is still populated even when `rel="noopener"` strips the JavaScript `window.opener` reference. The browser's tab-parent tracking and the page-script opener reference are independent mechanisms, so this module captures `rel="noopener"` links correctly.
- **Opener navigating away**: `opener_url` is captured once at `tab_open` and reflects the opener tab's URL at that instant. If the opener tab navigates away immediately afterward, the recorded `opener_url` is not updated — it remains the URL that actually sent the user to the new tab, which is the analytically correct value.

Cases where `opener_tab_id` will be **absent**: tabs opened from the address bar, bookmarks, the new-tab button, session restore, an external application, or any flow where Chrome itself does not set `openerTabId`.

## Configuration

This module reads from the `page_events` section of the backend config.

### Schema

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `enabled` | boolean | Yes | — | Enable/disable event recording. If false, no events are dispatched. |
| `event_types` | object | No | every type `true` | Maps an `event_type` to `true` or `false`. A type set to `false` is not recorded. Types left out, and values that are not booleans, use the default. |
| `scroll_pause_delay` | number | No | `100` | Shortest gap in milliseconds between `scroll` records made when a scroll ends. In a browser without `scrollend`, how long scrolling must pause before a `scroll` record is made. Values that are not a finite number above 0 use the default. |

### Example

```json
{
  "page_events": {
    "enabled": true,
    "event_types": { "scroll": false }
  }
}
```

This records every event type except `scroll`. Lists that hide addresses are configured in `rex-content-processing-redaction-url`'s own section; see its README.

## Adopting this version

For an extension that updates from an earlier version of this module (before the split into rex-page-events, rex-content-processing-redaction-url and rex-link-follow).

**Addresses.** Records now carry raw addresses and titles. To keep hiding them:

- Add `rex-content-processing-redaction-url`: its service-worker part, `@bric/rex-content-processing`, and a collector that runs content processors before it stores a record, such as `rex-data-collection` (and so `rex-local-download`).
- Move `allow_lists`, `allow_all`, `filter_lists`, `domain_only_lists` and `hidden_link_mode` from `page_events` to `rex-content-processing-redaction-url`'s section, and set `enabled: true` there.
- The processor's `hidden_link_mode` defaults to `text_only`. Set `hidden_link_mode: "show"` when link following is on, to keep the records earlier versions made.

**Link following.**

- Add `rex-link-follow`, both its browser and service-worker parts.
- Move `page_events.event_types.link_follow` to `link_follow.enabled` and `page_events.link_follow_match_window` to `link_follow.match_window`, and copy the allow lists to `link_follow.allow_lists` (or `link_follow.allow_all`).
- Add an `overrides` entry for `@bric/rex-page-events`, so one copy is bundled and `onClickSent` reports clicks from the same copy that records them.
- `link_follow` and `link_follow_end` no longer carry `session_id` or `url_shown_at`; join a follow to its `click` record on `click_id`. `link_follow_end` gains `is_result`.
- `linkFollowTotals` is answered by rex-link-follow.

**rex-history.** This version sends no `pageUrlActive` message, so no module links history visits to tabs through this module. Remove any handler for `pageUrlActive` from an extension's own modules.

**Removed.** The `debug` setting; the `pageUrlActive` message and the `rex-page-url-active` record, and the earlier `__rexPageEventsUrlActive` global and `subscribeUrlActive`; the `timestamp` field, a duplicate of `date`, which keeps the same value.

**An extension that imports only the browser part.** Nothing changes. Its page and click messages reach no service-worker module, before and after this version. To record page events, it would also import the service-worker part, and then the redaction processor.

## Installation

Add to your extension's `package.json` dependencies:

```json
{
  "dependencies": {
    "@bric/rex-page-events": "github:bric-digital/rex-page-events#<commit>"
  }
}
```

Replace `<commit>` with the commit you build against, then run `npm install`.

In your extension's `browser.ts`:

```ts
await import('@bric/rex-page-events/browser')
```

In your extension's `service-worker.ts`:

```ts
await import('@bric/rex-page-events/service-worker')
```

## Module Context Exports

- `./extension` — Extension UI context (empty; no UI)
- `./browser` — Content-script listeners that forward DOM events to the service worker, and `clickIdFor`, `claimClick` and `onClickSent`
- `./service-worker` — Authoritative tab/window lifecycle and event dispatch

## Testing

```
npm install
npm test
```

`pretest` bundles both test extensions; `npm test` then runs two Playwright projects from one configuration:

- `chromium`: the specs under `tests/specs/`, against the test extension in `tests/extension/` with pages served by a local Express server (`tests/scripts/run-server.js`) from `tests/scripts/pages/`. A new page for a test is a new HTML file there.
- `extended`: the specs under `tests/extended/specs/`, against their own test extension in `tests/extended/extension/`, which exposes the recorded events to the tests. Over time these move into `tests/specs/` in that set's style.

Run one set with `npx playwright test --project=chromium` or `--project=extended`.

The `extended` specs:

- `service-worker.spec.ts`: verifies tab_open, tab_url_change (describing the outgoing URL), tab_close lifetime stats, that opening a tab and changing its address sends no `pageUrlActive` message, and that `enabled: false` suppresses events.
- `window-focus.spec.ts`: verifies that focusing another window blurs the tab in the window that lost focus and focuses the active tab of the one that gained it, and that a window regaining focus after the browser lost it restarts its active tab's focus. Playwright's Chromium fires no `windows.onFocusChanged`, so these tests pass the module the event Chrome sends; a real window switch is checked by hand.
- `browser.spec.ts`: loads the browser part through rex-core's own injection and verifies page_hide's `persisted` flag on leaving a page the browser caches and one it does not, `load` when the script arrives before and after load, `scroll` at the start, at each scroll end no closer than `scroll_pause_delay` apart, after a pause where `scrollend` is missing (pages under `/without-scroll-end/`, where the test bundle removes `window.onscrollend`), on leaving and on return from the bfcache, and the order of `scroll`, `page_hide` and `tab_close` when a tab is closed. Tests that need the bfcache set the fixture option `backForwardCache`, because Playwright otherwise starts Chromium with it disabled. It also verifies that moving focus into a frame inside a page and back records no focus change.
- `service-worker-restart.spec.ts`: verifies that tab state survives Chrome stopping and restarting the idle service worker.
- `slow-handler.spec.ts`: verifies that a handler that never finishes logs a warning, and that handlers that finish do not.
- `clicks.spec.ts`: verifies click records, click IDs and claims, and that `onClickSent` reports each click message once, with its claim.
- `unreceived-messages.spec.ts`: verifies that a click made while the service worker is blocked is recorded once, with the time of the click, by the worker that replaces it.
- `configuration.spec.ts`: verifies the event type switches.

Add coverage here when changing behavior.

## Future Considerations

The following signals are intentionally **not** currently captured, to limit payload volume and PII surface:

- **Mouse interactions** (`mousedown`, `mouseup`) — high-frequency, noisy, may need in the future.
- **`DOMContentLoaded` / `readystatechange`**: `load` records when the page finished loading; add these if researchers need the moment parsing finished.
- **`freeze` / `resume` / `visibilitychange`** — partially covered by focus/blur; add if researchers need bfcache-specific signals.

Revisit these when researcher use-cases demand finer-grained signals. If added, keep them behind config flags so existing deployments don't silently grow their payload.

## License

Apache 2.0
