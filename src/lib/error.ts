// Error wrappers used to preserve upstream HTTP status and response bodies.
import { inspect } from "node:util"

export class ProxyNotImplementedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProxyNotImplementedError"
  }
}

// What an error entry prints for a response. Node's own view adds its url and the state of its body
// stream, which say nothing about the failure.
const describeForLog = (response: Response) => (_depth: number, options: object): string =>
  `Response ${inspect({ status: response.status, headers: response.headers, ok: response.ok }, options)}`

export class HTTPError extends Error {
  detail?: string
  response: Response

  constructor(message: string, response: Response, detail?: string) {
    super(message)
    this.name = "HTTPError"
    this.detail = detail
    this.response = response
    Object.defineProperty(response, inspect.custom, { configurable: true, value: describeForLog(response) })
  }
}

// A prompt over the model's input limit, reported as Anthropic's API reports it. Claude Code
// recognizes the overflow only by this wording, and reads both counts from it.
export class PromptTooLongError extends HTTPError {
  constructor(tokens: number | undefined, limit: number | undefined, detail?: string) {
    const message =
      tokens !== undefined && limit !== undefined ?
        `prompt is too long: ${tokens} tokens > ${limit} maximum`
      : "prompt is too long"

    super(
      message,
      Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 }),
      detail,
    )
    this.name = "PromptTooLongError"
  }
}

// Every try to reach Copilot failed on the network. The message holds nothing from the underlying
// error, so it can be shown to the client; the cause is for the log.
export class CopilotUnreachableError extends HTTPError {
  constructor(attempts: number, cause: unknown) {
    const message = `Could not reach Copilot: network failure after ${attempts} attempts.`
    super(message, Response.json({ type: "error", error: { type: "api_error", message } }, { status: 502 }), message)
    this.name = "CopilotUnreachableError"
    this.cause = cause
  }
}
