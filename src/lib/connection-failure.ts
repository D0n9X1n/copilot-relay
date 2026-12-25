// Decides, from the error of a failed fetch, whether Copilot can have received the request.

/**
 * "undelivered" when the whole request cannot have arrived, "unknown" when it may have. A request
 * that may have arrived may also have been billed.
 */
export type ConnectionFailureDelivery = "undelivered" | "unknown"

// Socket errors that mean a connection to Copilot broke or could not be opened. undici's fetch
// rejects with a TypeError whose cause carries one of these codes. A local error, such as a
// blocked port, carries no code and is not a connection failure.
const connectionFailureCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  // A TLS record that failed its integrity check, reported by Copilot or seen locally. The
  // network path damaged the bytes; like a reset, the next send right after often fails too.
  "ERR_SSL_TLS_ALERT_BAD_RECORD_MAC",
  "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
])

type SocketError = Partial<NodeJS.ErrnoException> & { cause?: unknown; errors?: Array<SocketError> }

const failedToConnect = (failure: SocketError): boolean =>
  failure.syscall === "connect"
  || failure.code === "UND_ERR_CONNECT_TIMEOUT"
  // One error per address tried, when a host has several.
  || (failure instanceof AggregateError && failure.errors.every((error: SocketError) => failedToConnect(error)))

/** Undefined when the error is not a connection failure. */
export const connectionFailureDelivery = (error: unknown): ConnectionFailureDelivery | undefined => {
  let current = error
  // The code can sit one or two causes deep, for example under a proxy's own error.
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth++) {
    const failure = current as SocketError
    if (typeof failure.code === "string" && connectionFailureCodes.has(failure.code)) {
      // The other end could not decrypt part of the upload. TLS records are read in order and nothing
      // follows the request on its connection, so that part of the request is missing. The same
      // failure seen on this side, ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC, is about the answer.
      const uploadDamaged = failure.code === "ERR_SSL_TLS_ALERT_BAD_RECORD_MAC"
      return uploadDamaged || failedToConnect(failure) ? "undelivered" : "unknown"
    }

    current = failure.cause
  }

  return undefined
}
