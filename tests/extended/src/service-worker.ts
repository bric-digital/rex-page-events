// @ts-nocheck

import './slow-configuration'
import rexCorePlugin, {
  registerREXModule,
  REXServiceWorkerModule,
} from '@bric/rex-core/service-worker'
import { DateString } from '@bric/rex-core/types'
import rexPageEventsPlugin from '@bric/rex-page-events/service-worker'

self['__capturedEvents'] = []
self['__capturedPersistMessages'] = []
self['__capturedUrlActive'] = []

class EventCaptureModule extends REXServiceWorkerModule {
  moduleName() {
    return 'EventCapture'
  }
  setup() { /* no-op */ }
  handleMessage(message, sender, sendResponse) {
    if (message.messageType === 'persistEvent') {
      capturePersistEvent(message)
    } else if (message.messageType === 'pageUrlActive') {
      self['__capturedUrlActive'].push(message.event)
    } else {
      return false
    }

    sendResponse({ messageType: message.messageType, handler: 'EventCapture', outcome: 'success' })
    return true
  }
}

function capturePersistEvent(message) {
  const when = message.when.timestamp()

  self['__capturedPersistMessages'].push({
    name: message.name,
    source: message.source,
    when,
    whenIsDateString: message.when instanceof DateString,
    payload: message.payload,
  })
  self['__capturedEvents'].push({ name: message.name, source: message.source, when, ...message.payload })
}

registerREXModule(new EventCaptureModule())

self['rexCorePlugin'] = rexCorePlugin
self['rexPageEventsPlugin'] = rexPageEventsPlugin

rexCorePlugin.setup()
