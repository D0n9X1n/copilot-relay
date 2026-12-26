// The one HTTP client every upstream call goes through: the Copilot API and GitHub.
// Calls to the relay's own listener, such as the status probes, use a direct client of their own,
// relayListener in src/lib/relay-probe.ts.
import { HttpClient, type HttpProxy, type HttpRequestInit } from "~/lib/http-client"
import { isLoggingSuppressed, log, registerLogSecret } from "~/lib/log"
import { paths } from "~/lib/paths"

/**
 * A proxy variable the relay cannot use, with upstreamProxy: env. The message names the variable and
 * never its value, which can carry a password: it reaches the terminal and the log.
 */
export class InvalidProxyEnvironmentError extends Error {
  constructor(variable: string) {
    super(`Invalid ${variable}: with upstreamProxy: env, only http:// and https:// proxies work, and the value must be a full URL`)
    this.name = "InvalidProxyEnvironmentError"
  }
}

// Throws on a URL that is not http(s) or has a broken percent escape in its credentials. A user name
// or password alone sends no Proxy-Authorization.
const parseProxy = (proxyUrl: string): HttpProxy => {
  const { hostname, password, port, protocol, username } = new URL(proxyUrl)
  if (protocol !== "http:" && protocol !== "https:") {
    throw new TypeError("Unsupported proxy protocol")
  }

  const secure = protocol === "https:"
  const credentials = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`
  return {
    authorization: username && password ? `Basic ${Buffer.from(credentials).toString("base64")}` : undefined,
    // A URL writes an IPv6 address in brackets; a socket takes it without.
    host: hostname.replace(/^\[(.*)\]$/, "$1"),
    port: Number(port) || (secure ? 443 : 80),
    secure,
  }
}

// Whether NO_PROXY exempts a URL. Entries are split by commas or spaces. Each names a host, which
// covers its subdomains too, and may name a port. "*" alone exempts every host.
const bypassesProxy = (url: URL, noProxy: string): boolean => {
  if (noProxy === "*") {
    return true
  }

  const host = url.host.replace(/:\d+$/, "")
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80)
  return noProxy.toLowerCase().split(/[,\s]/).some((entry) => {
    const [, name, entryPort] = /^(?:\*?\.)?(.+?)(?::(\d+))?$/.exec(entry) ?? []
    return name !== undefined
      && (entryPort === undefined || Number(entryPort) === port)
      && (host === name || host.endsWith(`.${name}`))
  })
}

interface ProxyVariable {
  name: string
  url: string
}

// One proxy variable, the lower-case spelling first. An empty one counts as not set.
const proxyVariable = (lowerName: string): ProxyVariable | undefined => {
  const name = process.env[lowerName] === undefined ? lowerName.toUpperCase() : lowerName
  const url = process.env[name]
  return url ? { name, url } : undefined
}

// HTTP_PROXY also serves https URLs when HTTPS_PROXY is not set.
const proxyEnvironment = (): { http?: ProxyVariable; https?: ProxyVariable } => {
  const http = proxyVariable("http_proxy")
  return { http, https: proxyVariable("https_proxy") ?? http }
}

const parseVariable = (variable: ProxyVariable | undefined): HttpProxy | undefined => {
  try {
    return variable && parseProxy(variable.url)
  } catch {
    throw new InvalidProxyEnvironmentError(variable!.name)
  }
}

const environmentProxies = (): ((url: URL) => HttpProxy | undefined) => {
  const variables = proxyEnvironment()
  const http = parseVariable(variables.http)
  const https = parseVariable(variables.https)

  return (url) => {
    if (bypassesProxy(url, process.env.no_proxy ?? process.env.NO_PROXY ?? "")) {
      return undefined
    }

    return url.protocol === "https:" ? https : http
  }
}

/**
 * Builds the HTTP client for one resolved upstreamProxy value.
 *
 * Empty connects directly. "env" reads HTTPS_PROXY, HTTP_PROXY and NO_PROXY, in upper or lower
 * case. Anything else is a proxy URL that normalizeUpstreamProxy has already validated.
 */
export const buildUpstreamDispatcher = (upstreamProxy: string | undefined): HttpClient => {
  if (upstreamProxy === undefined) {
    return new HttpClient()
  }

  if (upstreamProxy === "env") {
    return new HttpClient({ proxyFor: environmentProxies() })
  }

  const proxy = parseProxy(upstreamProxy)
  return new HttpClient({ proxyFor: () => proxy })
}

let upstreamDispatcher: HttpClient | undefined
let configuredUpstreamProxy: string | undefined

/**
 * The proxy URLs a dispatcher for this upstreamProxy can send through: none when it is empty, the
 * URL itself, or with "env" each proxy variable that is set.
 */
const proxyUrlsFor = (upstreamProxy: string | undefined): Array<string> => {
  if (upstreamProxy === undefined) {
    return []
  }

  if (upstreamProxy !== "env") {
    return [upstreamProxy]
  }

  return Object.values(proxyEnvironment()).flatMap((variable: ProxyVariable | undefined) => variable?.url ?? [])
}

const decodeOrKeep = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const parseProxyUrl = (proxyUrl: string): URL | undefined => {
  try {
    return new URL(proxyUrl)
  } catch {
    return undefined
  }
}

/**
 * The forms a proxy's credentials take together: user:password as written in the URL and decoded,
 * and the Basic value sent in Proxy-Authorization. None when the URL lacks either part, because no
 * Proxy-Authorization is sent then.
 */
const credentialPairForms = (proxyUrl: string): Array<string> => {
  const url = parseProxyUrl(proxyUrl)
  if (url === undefined || url.username === "" || url.password === "") {
    return []
  }

  const decoded = `${decodeOrKeep(url.username)}:${decodeOrKeep(url.password)}`
  return [`${url.username}:${url.password}`, decoded, Buffer.from(decoded).toString("base64")]
}

// Every form of a proxy's credentials, each part alone included, for cleaning one error.
const credentialForms = (proxyUrl: string): Array<string> => {
  const url = parseProxyUrl(proxyUrl)
  if (url === undefined) {
    return []
  }

  return [
    ...credentialPairForms(proxyUrl),
    url.username,
    decodeOrKeep(url.username),
    url.password,
    decodeOrKeep(url.password),
  ].filter((form) => form !== "")
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Every form of the credentials of each proxy the dispatcher can use, longest first, so a form
// that begins with a shorter one is replaced whole. Undefined when no proxy has credentials.
let activeCredentialPattern: RegExp | undefined

// registerLogSecret replaces a form in every log line, so a short one could match ordinary text:
// "a:b" is inside "data:base64".
const minimumRegisteredLength = 8

/**
 * Builds this process's upstream dispatcher from the resolved upstreamProxy, and registers the
 * credentials of each proxy it can use with the log redaction.
 *
 * start, auth, models and usage call it once, after reading the config and before their first
 * upstream call. Until one does, upstream calls connect directly, as they did before the key
 * existed. A config reload never calls it, which is why upstreamProxy, like host and port, takes
 * effect on restart, and why a reload registers no credentials. Calls to the relay itself never
 * use it.
 *
 * Only the user:password pair and the Basic value are registered, never a user name or password
 * alone: registerLogSecret replaces a value in every log line, and a short or common user name such
 * as "copilot" would also cut it out of "copilot-relay".
 */
export const configureUpstreamDispatcher = (upstreamProxy: string | undefined): void => {
  const previous = upstreamDispatcher
  upstreamDispatcher = buildUpstreamDispatcher(upstreamProxy)
  configuredUpstreamProxy = upstreamProxy

  const proxyUrls = proxyUrlsFor(upstreamProxy)
  for (const form of proxyUrls.flatMap((proxyUrl) => credentialPairForms(proxyUrl))) {
    if (form.length >= minimumRegisteredLength) {
      registerLogSecret(form)
    }
  }

  const forms = [...new Set(proxyUrls.flatMap((proxyUrl) => credentialForms(proxyUrl)))]
    .sort((left, right) => right.length - left.length)
  activeCredentialPattern = forms.length === 0
    ? undefined
    : new RegExp(forms.map((form) => escapeRegExp(form)).join("|"), "g")

  // Requests already sent through the previous dispatcher finish before it closes.
  previous?.close()
}

export const getUpstreamDispatcher = (): HttpClient => {
  upstreamDispatcher ??= buildUpstreamDispatcher(undefined)
  return upstreamDispatcher
}

const proxyVariables = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
let proxyHintLogged = false

/**
 * Logs, once per process, that a proxy the environment names was not used.
 *
 * Only for a request that failed without an HTTP response while upstreamProxy is empty: the relay
 * ignored HTTPS_PROXY or HTTP_PROXY and went direct, and those variables suggest the network
 * expects a proxy. A cancelled request or a passed deadline is not that kind of failure.
 *
 * The hint counts as logged only once it is written. Under withoutLogging, where models --deep
 * runs its probes, log.error writes nothing, so a failure there leaves the hint for a later one.
 */
const noteConnectionFailure = (signal: AbortSignal | undefined): void => {
  if (
    proxyHintLogged
    || configuredUpstreamProxy !== undefined
    || signal?.aborted
    || isLoggingSuppressed()
  ) {
    return
  }

  if (!proxyVariables.some((name) => process.env[name])) {
    return
  }

  proxyHintLogged = true
  log.error(
    `Upstream request failed without a response. HTTPS_PROXY or HTTP_PROXY is set, but upstreamProxy is empty, so copilot-relay connected directly. To use that proxy, set upstreamProxy: env in ${paths.configPath}, then run the command again or restart the relay.`,
  )
}

export type UpstreamRequestInit = Omit<HttpRequestInit, "redirect">

const redacted = "[redacted]"

// The field in which Node keeps the raw bytes of a reply it could not parse.
const rawPayloadKey = "rawPacket"

// Replaces an error's message or stack in place. A frozen error keeps its text.
const replaceText = (error: Error, key: "message" | "stack", value: string): void => {
  try {
    Object.defineProperty(error, key, { configurable: true, enumerable: false, value, writable: true })
  } catch {
    // A frozen error cannot be changed.
  }
}

// A stack with the credentials replaced in its first lines, which repeat the message. Frames name
// code locations, never credentials, and a short form such as a one-letter user name could match
// inside a path there.
const scrubStackHead = (stack: string, pattern: RegExp): string => {
  const frames = stack.search(/\n\s+at /)
  if (frames === -1) {
    return stack.replace(pattern, redacted)
  }

  return stack.slice(0, frames).replace(pattern, redacted) + stack.slice(frames)
}

/**
 * Cleans the error of an upstream request that failed without a response, in place, so it keeps
 * its type, code and cause, which callers read.
 *
 * It drops the raw reply Node keeps in an error, anywhere in the cause chain: a proxy can answer
 * CONNECT with a reply that does not parse and that echoes Proxy-Authorization, which would carry
 * the password into every log line that prints the error. It also replaces every form of the active proxy's
 * credentials in each message, short ones and a user name or password alone included: unlike the
 * log redaction, only this error changes.
 */
const sanitizeTransportError = (error: unknown, seen = new Set<unknown>()): void => {
  if (!(error instanceof Error) || seen.has(error)) {
    return
  }

  seen.add(error)

  Reflect.deleteProperty(error, rawPayloadKey)

  if (activeCredentialPattern !== undefined) {
    if (typeof error.message === "string") {
      const message = error.message.replace(activeCredentialPattern, redacted)
      if (message !== error.message) {
        replaceText(error, "message", message)
      }
    }

    if (typeof error.stack === "string") {
      const stack = scrubStackHead(error.stack, activeCredentialPattern)
      if (stack !== error.stack) {
        replaceText(error, "stack", stack)
      }
    }
  }

  sanitizeTransportError(error.cause, seen)

  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      sanitizeTransportError(inner, seen)
    }
  }
}

/**
 * fetch for an upstream call, through this process's upstream dispatcher.
 *
 * A request that fails without a response rejects with its error cleaned by
 * sanitizeTransportError, before any caller can log it.
 */
export const fetchUpstream = async (url: string, init: UpstreamRequestInit): Promise<Response> => {
  try {
    return await getUpstreamDispatcher().fetch(url, init)
  } catch (error) {
    sanitizeTransportError(error)
    noteConnectionFailure(init.signal)
    throw error
  }
}
