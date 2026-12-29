import { type BrowserContext, type Page, type Worker } from '@playwright/test'

import { test, expect, BASE_CONFIG, loadConfig, waitForPageEventsConfig, resetCaptured } from './fixtures.js'
import { evaluateInRestartedWorker } from './worker-restart.js'

const PAGE_URL = 'https://pages.test/results'
const PAGE_HTML = '<!doctype html><title>Results</title><button>Show more</button>'
const PAGE_SETTLE_MS = 2000
const WORKER_BLOCKED_MS = 60000
const RESENDS_FINISHED_MS = 4000

interface CapturedEvent {
  event_type?: string
  when?: number
}

async function openResultsPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()

  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: PAGE_HTML }))
  await page.goto(PAGE_URL)
  await page.waitForTimeout(PAGE_SETTLE_MS)

  return page
}

// The worker never finishes this loop: the test stops the worker first, so the evaluation is rejected.
function blockWorker(serviceWorker: Worker) {
  serviceWorker.evaluate(`{ const until = Date.now() + ${WORKER_BLOCKED_MS}; while (Date.now() < until) {} }`)
    .catch(() => undefined)
}

// The page sends again within half a second, which starts a new worker, so this does not wait for a moment with no worker.
async function stopBlockedWorker(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page)

  await cdp.send('ServiceWorker.enable')
  await cdp.send('ServiceWorker.stopAllWorkers')
  await cdp.detach()
}

async function clicksInNewWorker(context: BrowserContext, page: Page): Promise<CapturedEvent[]> {
  const events = await evaluateInRestartedWorker(context, page, 'self.__capturedEvents') as CapturedEvent[] | undefined

  return (events ?? []).filter((event) => event.event_type === 'click')
}

test('a click the worker never received is recorded once by the next worker', async ({ context, serviceWorker }) => {
  await loadConfig(serviceWorker, BASE_CONFIG)
  await waitForPageEventsConfig(serviceWorker)

  const page = await openResultsPage(context)
  await resetCaptured(serviceWorker)
  await serviceWorker.evaluate("self.__workerMarker = 'blocked'")

  blockWorker(serviceWorker)

  const beforeClickMs = Date.now()
  await page.getByRole('button').click()
  const afterClickMs = Date.now()

  await page.waitForTimeout(1000)
  await stopBlockedWorker(context, page)
  await page.waitForTimeout(RESENDS_FINISHED_MS)

  // Wakes the worker if nothing was sent again, so that the test fails on the missing click.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')))

  expect(await evaluateInRestartedWorker(context, page, 'self.__workerMarker')).toBeUndefined()

  const clicks = await clicksInNewWorker(context, page)

  expect(clicks).toHaveLength(1)
  expect(clicks[0].when).toBeGreaterThanOrEqual(beforeClickMs)
  expect(clicks[0].when).toBeLessThanOrEqual(afterClickMs)
})
