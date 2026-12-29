import { REXClientModule, registerREXModule } from '@bric/rex-core/browser'
import {
  type REXConfiguration,
  type REXMessageResponse,
  type REXWaitForConfigurationMessage,
  type REXWaitForConfigurationMessageResponse,
} from '@bric/rex-core/types'

import { watchClicks } from './clicks.mjs'
import { sendUntilReceived } from './send.mjs'
import { type ClickMessage, type PageEventMessage, type REXPageEventsConfiguration, type ScrollPosition } from './types.mjs'

export { claimClick, clickIdFor, onClickSent } from './clicks.mjs'
export { type ClickMessage } from './types.mjs'

const DEFAULT_SCROLL_PAUSE_MS = 100
const CONFIGURATION_TIMEOUT_MS = 10000

function loadStartTime(): number {
  const [navigation] = window.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]

  return Math.round(window.performance.timeOrigin + navigation.loadEventStart)
}

function scrollPosition(): ScrollPosition {
  return {
    top: window.scrollY,
    left: window.scrollX,
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
    document_height: document.documentElement.scrollHeight,
    document_width: document.documentElement.scrollWidth,
  }
}

function browserSignalsScrollEnd(): boolean {
  return 'onscrollend' in window
}

function waitForConfiguration(): Promise<REXConfiguration> {
  const message: REXWaitForConfigurationMessage = {
    messageType: 'waitForConfiguration',
    timeoutMs: CONFIGURATION_TIMEOUT_MS,
  }

  return chrome.runtime.sendMessage(message)
    .then((responses: REXMessageResponse[] | undefined) => {
      const reply = responses?.find((response) => response.messageType === 'waitForConfiguration')

      if (reply?.outcome !== 'success') {
        throw new Error(reply?.error?.message ?? 'no waitForConfiguration reply')
      }

      return (reply as REXWaitForConfigurationMessageResponse).configuration
    })
}

function readScrollPauseMs(configuration: REXConfiguration): number {
  const pageEvents = configuration.page_events as REXPageEventsConfiguration | undefined
  const pauseMs = pageEvents?.scroll_pause_delay

  if (typeof pauseMs === 'number' && Number.isFinite(pauseMs) && pauseMs > 0) {
    return pauseMs
  }

  return DEFAULT_SCROLL_PAUSE_MS
}

class REXPageEventsModule extends REXClientModule {
  private scrollTimer: ReturnType<typeof setTimeout> | null = null
  private scrollPauseMs: number | null = null
  private lastScrollRecordAt = 0
  toString(): string {
    return 'REXPageEventsModule'
  }

  setup() {
    this.watchScroll()
    watchClicks((message) => this.send(message), document)

    window.addEventListener('pageshow', (event: PageTransitionEvent) => {
      this.send({
        messageType: 'pageEvent',
        event_type: 'page_show',
        url: location.href,
        title: document.title,
        timestamp: Date.now(),
        persisted: event.persisted,
      })
    })

    window.addEventListener('pagehide', (event: PageTransitionEvent) => {
      this.send({
        messageType: 'pageEvent',
        event_type: 'page_hide',
        url: location.href,
        title: document.title,
        timestamp: Date.now(),
        persisted: event.persisted,
      })
    })

    waitForConfiguration()
      .then((configuration) => {
        this.scrollPauseMs = readScrollPauseMs(configuration)
        this.recordLoad()
        this.recordScroll()
      })
      .catch((error: unknown) => {
        console.debug('[rex-page-events] no configuration', error)
      })
  }

  private recordLoad(): void {
    const sendLoad = () => {
      this.send({
        messageType: 'pageEvent',
        event_type: 'load',
        url: location.href,
        title: document.title,
        timestamp: loadStartTime(),
      })
    }

    if (document.readyState === 'complete') {
      sendLoad()
    } else {
      window.addEventListener('load', sendLoad, { once: true })
    }
  }

  private watchScroll(): void {
    if (browserSignalsScrollEnd()) {
      window.addEventListener('scrollend', () => {
        if (this.scrollPauseMs !== null) {
          this.scheduleScroll(this.msUntilScrollRecordAllowed(this.scrollPauseMs))
        }
      })
    } else {
      window.addEventListener('scroll', () => {
        if (this.scrollPauseMs !== null) {
          this.scheduleScroll(this.scrollPauseMs)
        }
      })
    }

    window.addEventListener('pagehide', () => {
      this.flushScroll()
    })

    window.addEventListener('pageshow', (event: PageTransitionEvent) => {
      if (event.persisted === true && this.scrollPauseMs !== null) {
        this.recordScroll()
      }
    })
  }

  private scheduleScroll(pauseMs: number): void {
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer)
    }

    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null
      this.recordScroll()
    }, pauseMs)
  }

  private msUntilScrollRecordAllowed(minGapMs: number): number {
    return Math.max(0, this.lastScrollRecordAt + minGapMs - Date.now())
  }

  private flushScroll(): void {
    if (this.scrollTimer === null) {
      return
    }

    clearTimeout(this.scrollTimer)
    this.scrollTimer = null
    this.recordScroll()
  }

  private recordScroll(): void {
    this.lastScrollRecordAt = Date.now()
    this.send({
      messageType: 'pageEvent',
      event_type: 'scroll',
      url: location.href,
      title: document.title,
      timestamp: this.lastScrollRecordAt,
      scroll_position: scrollPosition(),
    })
  }

  private send(message: PageEventMessage | ClickMessage): void {
    sendUntilReceived(message).catch((error: unknown) => {
      console.debug('[rex-page-events] sendMessage failed', error)
    })
  }
}

const plugin = new REXPageEventsModule()

registerREXModule(plugin)

export default plugin
