const RESEND_DELAY_MS = 500
const MAX_RESENDS = 3

// Chrome rejects a message with this error when no service worker took it, so sending it again cannot record it twice.
// Its other errors can follow a message the worker did take.
const NOT_RECEIVED_ERROR = 'Receiving end does not exist'

function wasNotReceived(error: unknown): boolean {
  return error instanceof Error && error.message.includes(NOT_RECEIVED_ERROR)
}

export function sendUntilReceived(message: object, resendsLeft = MAX_RESENDS): Promise<unknown> {
  return chrome.runtime.sendMessage(message)
    .catch((error: unknown) => {
      if (resendsLeft === 0 || !wasNotReceived(error)) {
        throw error
      }

      return new Promise((resolve) => setTimeout(resolve, RESEND_DELAY_MS))
        .then(() => sendUntilReceived(message, resendsLeft - 1))
    })
}
