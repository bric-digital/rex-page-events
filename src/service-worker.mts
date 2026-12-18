import {
  DateString,
  type REXConfiguration,
  type REXMessage,
  type REXMessageResponse,
  type REXPersistentEventMessage,
  type REXWaitForConfigurationMessage,
  type REXWaitForConfigurationMessageResponse,
} from '@bric/rex-core/types'
import rexCorePlugin, {
  REXServiceWorkerModule,
  registerREXModule,
} from '@bric/rex-core/service-worker'

import { type TabState, loadTabState, newTabState, saveTabState } from './tab-state.mjs'
import {
  type ClickMessage,
  type PageEventMessage,
  type PageEventType,
  type REXPageEventsConfiguration,
} from './types.mjs'

const EVENT_NAME = 'rex-page-event'
const MODULE_NAME = 'rex-page-events'
const LOG_PREFIX = '[rex-page-events]'
const CONFIGURATION_TIMEOUT_MS = 10000
const SLOW_HANDLER_WARNING_MS = 10000

const DEFAULT_EVENT_TYPES: Record<PageEventType, boolean> = {
  page_show: true,
  page_hide: true,
  load: true,
  scroll: true,
  tab_open: true,
  tab_url_change: true,
  tab_focus: true,
  tab_blur: true,
  tab_close: true,
  window_close: true,
  click: true,
}

interface EmittedRecord {
  eventType: PageEventType
  state: TabState
  tabId?: number
  url: string
  title?: string
  dateMs: number
  extras?: Record<string, unknown>
  urlShownAtMs?: number
}

function shownAtMsOfPage(state: TabState, pageUrl: string): number {
  if (state.previousUrlShownAtMs !== null && pageUrl === state.previousUrl) {
    return state.previousUrlShownAtMs
  }

  return state.currentUrlShownAtMs
}

class REXPageEventsServiceWorkerModule extends REXServiceWorkerModule {
  config: REXPageEventsConfiguration | null = null
  tabState: Map<number, TabState> = new Map()
  listenersRegistered: boolean = false
  handlerQueue: Promise<void> = Promise.resolve()

  moduleName() {
    return 'PageEventsModule'
  }

  setup() {
    this.refreshConfiguration()

    this.handlerQueue = Promise.all([this.loadSavedTabState(), this.loadStoredConfiguration()])
      .then(() => undefined)
    this.registerChromeListeners()
  }

  private enqueue(handler: () => Promise<void>) {
    this.handlerQueue = this.handlerQueue
      .then(() => this.runWarningWhenSlow(handler))
      .catch((error: unknown) => {
        console.warn(`${LOG_PREFIX} handler failed`, error)
      })
  }

  private runWarningWhenSlow(handler: () => Promise<void>): Promise<void> {
    const slowWarning = self.setTimeout(() => {
      console.warn(`${LOG_PREFIX} handler still running after ${SLOW_HANDLER_WARNING_MS} ms`)
    }, SLOW_HANDLER_WARNING_MS)

    return handler()
      .finally(() => {
        self.clearTimeout(slowWarning)
      })
  }

  private loadStoredConfiguration(): Promise<void> {
    return rexCorePlugin.fetchConfiguration()
      .then((configuration: REXConfiguration) => {
        this.applyConfiguration(configuration)
      })
      .catch((error: unknown) => {
        console.debug(`${LOG_PREFIX} could not read stored configuration`, error)
      })
  }

  refreshConfiguration() {
    const waitMessage: REXWaitForConfigurationMessage = {
      messageType: 'waitForConfiguration',
      timeoutMs: CONFIGURATION_TIMEOUT_MS,
    }

    rexCorePlugin.handleMessage(waitMessage, null, (responses: REXMessageResponse[]) => {
      const reply = responses.find((response) => response.messageType === 'waitForConfiguration')

      if (reply?.outcome === 'success') {
        this.applyConfiguration((reply as REXWaitForConfigurationMessageResponse).configuration)
      } else {
        console.debug(`${LOG_PREFIX} no configuration`, reply?.error)
      }
    })
  }

  private applyConfiguration(configuration: REXConfiguration | undefined) {
    const pageEventsConfig = configuration?.['page_events'] as REXPageEventsConfiguration | undefined

    if (pageEventsConfig !== undefined) {
      this.config = pageEventsConfig
    }
  }

  handleMessage(
    message: REXMessage,
    sender: chrome.runtime.MessageSender | null,
    sendResponse: (response: REXMessageResponse) => void
  ): boolean {
    if (message.messageType === 'pageClick') {
      const clickMessage = message as ClickMessage

      if (sender !== null) {
        this.enqueue(() => this.recordClick(clickMessage, sender))
      }
      sendResponse(successReplyTo(message))
      return true
    }
    if (message.messageType === 'pageEvent') {
      const pageEventMessage = message as PageEventMessage

      if (sender !== null) {
        this.enqueue(() => this.recordPageEvent(pageEventMessage, sender))
      }
      sendResponse(successReplyTo(message))
      return true
    }
    return false
  }

  private registerChromeListeners() {
    if (this.listenersRegistered) {
      return
    }
    this.listenersRegistered = true

    chrome.tabs.onCreated.addListener((tab) => {
      this.enqueue(() => this.onTabCreated(tab))
    })

    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.url !== undefined) {
        const url = changeInfo.url

        this.enqueue(() => this.onTabUrlChanged(tabId, url, tab))
      }
    })

    chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
      this.enqueue(() => this.onTabRemoved(tabId, removeInfo))
    })

    chrome.tabs.onActivated.addListener((activeInfo) => {
      this.enqueue(() => this.onTabActivated(activeInfo.tabId, activeInfo.windowId))
    })

    chrome.windows.onRemoved.addListener((windowId) => {
      this.enqueue(() => this.onWindowRemoved(windowId))
    })

    chrome.windows.onFocusChanged.addListener((windowId) => {
      this.enqueue(() => this.onWindowFocusChanged(windowId))
    })
  }

  private async onTabCreated(tab: chrome.tabs.Tab) {
    if (!this.isEnabled() || tab.id === undefined) {
      return
    }
    const nowMs = Date.now()
    const url = tab.url || tab.pendingUrl || ''
    const title = tab.title || ''

    const state = newTabState({
      sessionId: crypto.randomUUID(),
      windowId: tab.windowId,
      shownAtMs: nowMs,
      focused: tab.active,
      url,
      title,
    })
    this.tabState.set(tab.id, state)

    const extras: Record<string, unknown> = {}
    if (tab.openerTabId !== undefined) {
      extras.opener_tab_id = tab.openerTabId
      const openerState = this.tabState.get(tab.openerTabId)
      if (openerState !== undefined && openerState.currentUrl !== '') {
        extras.opener_url = openerState.currentUrl
      }
    }

    await this.emit({ eventType: 'tab_open', state, tabId: tab.id, url, title, dateMs: nowMs, extras })

    await this.storeTabState()
  }

  private async onTabUrlChanged(tabId: number, newUrl: string, tab: chrome.tabs.Tab) {
    if (!this.isEnabled()) {
      return
    }
    const nowMs = Date.now()
    const state = this.tabState.get(tabId) ?? this.backfillTabState(tabId, tab, nowMs)

    if (state.lastFocusAtMs !== null) {
      const focusFragment = nowMs - state.lastFocusAtMs
      state.focusDurationMs += focusFragment
      state.currentUrlFocusMs += focusFragment
      state.lastFocusAtMs = nowMs
    }

    const outgoingUrl = state.currentUrl
    const outgoingTitle = state.lastTitle
    const urlFocusDurationMs = state.currentUrlFocusMs
    const urlDwellMs = nowMs - state.currentUrlShownAtMs

    await this.emit({
      eventType: 'tab_url_change',
      state,
      tabId,
      url: outgoingUrl,
      title: outgoingTitle,
      dateMs: nowMs,
      extras: {
        url_focus_duration_ms: urlFocusDurationMs,
        url_dwell_ms: urlDwellMs,
        previous_url: state.previousUrl ?? undefined,
      },
      urlShownAtMs: state.currentUrlShownAtMs,
    })

    state.previousUrl = outgoingUrl
    state.previousUrlShownAtMs = state.currentUrlShownAtMs
    state.currentUrl = newUrl
    state.currentUrlShownAtMs = nowMs
    state.currentUrlFocusMs = 0
    state.lastTitle = tab.title || ''

    await this.storeTabState()
  }

  private async onTabRemoved(tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) {
    if (!this.isEnabled()) {
      this.tabState.delete(tabId)
      await this.storeTabState()
      return
    }
    const nowMs = Date.now()
    const state = this.tabState.get(tabId)
    if (state === undefined) {
      return
    }

    if (state.lastFocusAtMs !== null) {
      const fragment = nowMs - state.lastFocusAtMs
      state.focusDurationMs += fragment
      state.currentUrlFocusMs += fragment
      state.lastFocusAtMs = null
    }

    const tabLifetimeMs = nowMs - state.openedAtMs
    const urlDwellMs = nowMs - state.currentUrlShownAtMs

    await this.emit({
      eventType: 'tab_close',
      state,
      tabId,
      url: state.currentUrl,
      title: state.lastTitle,
      dateMs: nowMs,
      extras: {
        tab_lifetime_ms: tabLifetimeMs,
        focus_duration_ms: state.focusDurationMs,
        url_focus_duration_ms: state.currentUrlFocusMs,
        url_dwell_ms: urlDwellMs,
        is_window_closing: removeInfo.isWindowClosing,
      },
    })

    this.tabState.delete(tabId)
    await this.storeTabState()
  }

  private async onTabActivated(tabId: number, windowId: number) {
    if (!this.isEnabled()) {
      return
    }
    const nowMs = Date.now()

    for (const [otherTabId, otherState] of this.tabState.entries()) {
      if (otherTabId !== tabId && otherState.windowId === windowId && otherState.lastFocusAtMs !== null) {
        const fragment = nowMs - otherState.lastFocusAtMs
        otherState.focusDurationMs += fragment
        otherState.currentUrlFocusMs += fragment
        otherState.lastFocusAtMs = null
        await this.emit({ eventType: 'tab_blur', state: otherState, tabId: otherTabId, url: otherState.currentUrl, title: otherState.lastTitle, dateMs: nowMs })
      }
    }

    const state = this.tabState.get(tabId)
    if (state !== undefined && state.lastFocusAtMs === null) {
      state.lastFocusAtMs = nowMs
      await this.emit({ eventType: 'tab_focus', state, tabId, url: state.currentUrl, title: state.lastTitle, dateMs: nowMs })
    }

    await this.storeTabState()
  }

  private async onWindowFocusChanged(windowId: number) {
    if (!this.isEnabled()) {
      return
    }
    const nowMs = Date.now()
    const windowLost = windowId === chrome.windows.WINDOW_ID_NONE

    for (const [tabId, state] of this.tabState.entries()) {
      if (state.lastFocusAtMs !== null && (windowLost || state.windowId !== windowId)) {
        const fragment = nowMs - state.lastFocusAtMs
        state.focusDurationMs += fragment
        state.currentUrlFocusMs += fragment
        state.lastFocusAtMs = null
        await this.emit({ eventType: 'tab_blur', state, tabId, url: state.currentUrl, title: state.lastTitle, dateMs: nowMs })
      }
    }

    if (windowLost === false) {
      const [activeTab] = await chrome.tabs.query({ active: true, windowId })
      const state = activeTab?.id === undefined ? undefined : this.tabState.get(activeTab.id)

      if (activeTab?.id !== undefined && state !== undefined && state.lastFocusAtMs === null) {
        state.lastFocusAtMs = nowMs
        await this.emit({ eventType: 'tab_focus', state, tabId: activeTab.id, url: state.currentUrl, title: state.lastTitle, dateMs: nowMs })
      }
    }

    await this.storeTabState()
  }

  private async onWindowRemoved(windowId: number) {
    if (!this.isEnabled()) {
      return
    }
    const nowMs = Date.now()
    const synthetic = newTabState({ sessionId: crypto.randomUUID(), windowId, shownAtMs: nowMs, focused: false, url: '', title: '' })
    await this.emit({ eventType: 'window_close', state: synthetic, url: '', title: '', dateMs: nowMs, extras: { window_id: windowId } })
  }

  private async recordPageEvent(
    message: PageEventMessage,
    sender: chrome.runtime.MessageSender
  ) {
    if (!this.isEnabled() || !message.event_type || sender.tab?.id === undefined) {
      return
    }
    const tabId = sender.tab.id
    const nowMs = typeof message.timestamp === 'number' ? message.timestamp : Date.now()
    const url = message.url ?? sender.tab.url ?? ''
    const title = message.title ?? sender.tab.title ?? ''

    const state = this.tabState.get(tabId) ?? this.backfillTabState(tabId, sender.tab, nowMs)

    state.lastTitle = title

    const extras: Record<string, unknown> = {}
    if (typeof message.persisted === 'boolean') {
      extras.persisted = message.persisted
    }

    if (message.scroll_position !== undefined) {
      extras.scroll_position = message.scroll_position
    }

    await this.emit({ eventType: message.event_type, state, tabId, url, title, dateMs: nowMs, extras })

    await this.storeTabState()
  }

  private async recordClick(message: ClickMessage, sender: chrome.runtime.MessageSender) {
    if (!this.isEnabled() || sender.tab?.id === undefined) {
      return
    }
    const tabId = sender.tab.id
    const dateMs = typeof message.timestamp === 'number' ? message.timestamp : Date.now()
    const url = message.url ?? sender.tab.url ?? ''
    const title = message.title ?? sender.tab.title ?? ''
    const state = this.tabState.get(tabId) ?? this.backfillTabState(tabId, sender.tab, dateMs)
    const pageShownAtMs = shownAtMsOfPage(state, url)

    state.lastTitle = title

    await this.emit({
      eventType: 'click',
      state,
      tabId,
      url,
      title,
      dateMs,
      extras: clickExtrasOf(message),
      urlShownAtMs: pageShownAtMs,
    })

    await this.storeTabState()
  }

  private async emit(record: EmittedRecord) {
    const { eventType, state, tabId, url, title, dateMs, extras = {}, urlShownAtMs } = record

    if (!this.isEventTypeOn(eventType)) {
      return
    }

    const payload: Record<string, unknown> = {
      event_type: eventType,
      session_id: state.sessionId,
      window_id: state.windowId,
      url,
      url_shown_at: urlShownAtMs ?? state.currentUrlShownAtMs,
    }
    if (tabId !== undefined) {
      payload.tab_id = tabId
    }
    if (title !== undefined) {
      payload.title = title
    }
    for (const [k, v] of Object.entries(extras)) {
      if (v !== undefined) {
        payload[k] = v
      }
    }

    persist(payload, dateMs)
  }

  private isEnabled(): boolean {
    return this.config !== null && this.config.enabled === true
  }

  private isEventTypeOn(eventType: PageEventType): boolean {
    const configured = this.config?.event_types?.[eventType]
    return typeof configured === 'boolean' ? configured : DEFAULT_EVENT_TYPES[eventType]
  }

  private storeTabState(): Promise<void> {
    return saveTabState(this.tabState)
      .catch((error: unknown) => {
        console.debug(`${LOG_PREFIX} could not save tab state`, error)
      })
  }

  private loadSavedTabState(): Promise<void> {
    return loadTabState()
      .then((saved) => {
        if (saved !== null) {
          this.tabState = saved
        }
      })
      .catch((error: unknown) => {
        console.debug(`${LOG_PREFIX} could not load saved tab state`, error)
      })
  }

  private backfillTabState(tabId: number, tab: chrome.tabs.Tab | undefined, nowMs: number): TabState {
    const state = newTabState({
      sessionId: crypto.randomUUID(),
      windowId: tab?.windowId ?? -1,
      shownAtMs: nowMs,
      focused: tab?.active === true,
      url: tab?.url ?? '',
      title: tab?.title ?? '',
    })
    this.tabState.set(tabId, state)
    return state
  }
}

function successReplyTo(message: REXMessage): REXMessageResponse {
  return {
    messageType: message.messageType,
    handler: MODULE_NAME,
    outcome: 'success',
  }
}

function persist(payload: Record<string, unknown>, dateMs: number): void {
  const message: REXPersistentEventMessage = {
    messageType: 'persistEvent',
    name: EVENT_NAME,
    source: MODULE_NAME,
    when: new DateString(new Date(dateMs)),
    payload,
  }

  rexCorePlugin.handleMessage(message, null, (responses: REXMessageResponse[]) => {
    for (const response of responses) {
      if (response.outcome === 'error') {
        console.warn(`${LOG_PREFIX} ${response.handler} could not persist a record`, response.error)
      }
    }
  })
}

function clickExtrasOf(message: ClickMessage): Record<string, unknown> {
  return {
    click_id: message.click_id,
    click_type: message.click_type,
    button: message.button,
    modifier_keys: message.modifier_keys,
    click_count: message.click_count,
    on_link: message.on_link,
    link_url: linkAddressOf(message),
    link_text: message.link_text,
    link_label: message.link_label,
    link_target: message.link_target,
    claimed: message.claim === undefined ? undefined : true,
  }
}

function linkAddressOf(message: ClickMessage): string | undefined {
  if (message.link_url === undefined) {
    return undefined
  }

  return message.claim?.destination_url ?? message.link_url
}

const plugin = new REXPageEventsServiceWorkerModule()

registerREXModule(plugin)

export default plugin
