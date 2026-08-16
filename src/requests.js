/**
 * What the app asked the network for, and what came back.
 *
 * ── Why this is the signal that matters most on a phone ────────────────────
 *
 * A mobile app is a rendering layer over an API. Practically everything a user
 * sees arrived over HTTP, and practically every way the app can be broken shows
 * up here first: an endpoint that started returning ten times the rows, a call
 * that is being refused since the token format changed, a screen that fires
 * fourteen requests where it used to fire one.
 *
 * The last two of those are worth more here than on a server, and not by a small
 * margin. On a server an oversized response costs milliseconds and some heap. On
 * a phone it costs a user's cellular data, their battery, and — when the JSON is
 * large enough — the process, because the OS kills the app rather than let it
 * grow. `payload` and `fanout` are latency signals on a server and reliability
 * signals here.
 *
 * ── Why only XMLHttpRequest is patched ─────────────────────────────────────
 *
 * This is the one place where copying the browser agent would have been wrong.
 *
 * That agent patches `fetch` *and* `XMLHttpRequest`, which is correct in a
 * browser: they are two independent native implementations, and an app might use
 * either. React Native has one. Its `fetch` is the whatwg-fetch polyfill, and
 * that polyfill is implemented *by calling XMLHttpRequest* — so patching both
 * would record every `fetch()` twice.
 *
 * Doubling is a peculiarly bad failure for this product. Nothing errors and
 * nothing looks obviously wrong: request counts are simply twice what they are,
 * every latency distribution has each sample entered twice, and — because the
 * baseline is doubled by exactly the same factor as the current release — the
 * ratios the detector compares still look fine. It would have been invisible
 * until someone read the raw numbers and asked why a screen that makes three
 * calls reports six.
 *
 * So: XHR only, and the polyfill carries `fetch` in for free. If some future
 * version of React Native ships a native `fetch` that does not go through XHR,
 * this stops seeing it, and the symptom is missing data rather than wrong data —
 * which is the right way round for a mistake to be made.
 *
 * ── What is never collected ────────────────────────────────────────────────
 *
 * No URL is transmitted as written. The query string is discarded outright
 * rather than templated, because it is where filters and tokens live, and path
 * segments that look like identifiers are replaced. No request body, no response
 * body, no header, and no cookie is ever read, stored, or sent — the only thing
 * read off a response is its length and, where the server volunteered one, its
 * row count.
 */

import { templatePath } from '@sixty-sh/core/sql'

/**
 * How much of a body will be walked to count its elements.
 *
 * Chosen from measurement rather than taste: a scan costs roughly 2.3µs per KB,
 * so this is about 150µs — an amount worth spending once per response *off* the
 * critical path, and far too much to spend on it. Beyond this the count is
 * extrapolated; see countJsonRows.
 */
const SCAN_BUDGET = 64 * 1024

// Character codes, so the scanner never materialises a one-character string.
const SPACE = 32
const QUOTE = 34
const COMMA = 44
const BACKSLASH = 92
const BRACKET_OPEN = 91
const BRACKET_CLOSE = 93
const BRACE_OPEN = 123
const BRACE_CLOSE = 125

/**
 * Instrument the network.
 *
 * @param {object} opts
 * @param {object} opts.record   the aggregator facade
 * @param {function} opts.route  reads the current screen
 * @param {function} [opts.ignore] returns true for URLs to leave alone —
 *   our own collector, chiefly. Watching ourselves report would report the
 *   reporting, and the recursion is not even the worst part: a failing flush
 *   would generate telemetry about failing to flush.
 */
export function installRequests({ record, route, onWarn = () => {}, ignore = () => false }) {
  if (typeof XMLHttpRequest !== 'function' || !XMLHttpRequest.prototype?.open) {
    onWarn(
      'sixty: no XMLHttpRequest to observe, so no API metrics will be collected. ' +
        'This is the agent\'s main signal on React Native — if you are seeing this ' +
        'outside a test environment, something has replaced the networking stack.'
    )
    return () => {}
  }

  const note = (target, status, ms, info) => {
    try {
      record.distribution(target, 'request_ms', ms)
      record.counter(target, 'request_calls')

      // Refused, not failed. Kept apart from errors because the fix is
      // different in every case: a 5xx is the server breaking, a 401/403 is
      // the server working and saying no — an expired token, a row-level
      // security policy, an account that lost access. On mobile the 401 case is
      // routine and the *rate* of it is the signal, since a token refresh that
      // quietly stopped working looks exactly like this and nothing else.
      if (status === 401 || status === 403) record.counter(target, 'request_refused')
      else if (status >= 500) record.counter(target, 'request_failed')
      else if (status === 429) record.counter(target, 'request_throttled')
      else if (status >= 400) record.counter(target, 'request_rejected')

      if (info?.bytes >= 0) record.distribution(target, 'request_bytes', info.bytes)
      if (info?.rows >= 0) record.distribution(target, 'response_rows', info.rows)
      if (info?.empty) record.counter(target, 'response_empty')
    } catch {
      /* instrumentation must never break the request it is watching */
    }
  }

  const noteUnreachable = (method, url, ms) => {
    try {
      const target = describe(method, url, route)
      if (!target) return
      record.distribution(target, 'request_ms', ms)
      record.counter(target, 'request_calls')
      /*
       * No status at all: DNS, TLS, a timeout, or no connectivity.
       *
       * On a phone this is the common case rather than the edge case, and it is
       * the one number here that is partly about the user's train journey rather
       * than about the app. It is still worth having, because the shape of it
       * moves for app reasons too — a timeout that was raised, an endpoint that
       * moved, a certificate pin that no longer matches — and those are
       * invisible from a server, which never sees the request at all.
       */
      record.counter(target, 'request_unreachable')
    } catch {
      /* as above */
    }
  }

  const open = XMLHttpRequest.prototype.open
  const send = XMLHttpRequest.prototype.send

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      this.__sixtyMethod = String(method || 'GET').toUpperCase()
      this.__sixtyUrl = String(url || '')
    } catch {
      /* a frozen or exotic XHR is skipped rather than fought */
    }
    return open.call(this, method, url, ...rest)
  }

  /*
   * One listener per XHR object, not per send.
   *
   * An XMLHttpRequest can be reopened and reused, which is legal and which some
   * HTTP clients do to avoid reallocating. The obvious implementation — add a
   * `loadend` listener inside `send()` — adds a second listener on the second
   * send, and both of them fire. Three requests on one reused object produced
   * six records, and because each listener had closed over the URL that was
   * current when it was registered, half of them were filed under the wrong
   * endpoint.
   *
   * That is the same double-counting failure the note above describes for
   * `fetch`, arriving through a different door, and with the same property that
   * makes it dangerous: nothing throws, and the inflated counts look plausible.
   *
   * So the listener is bound once and reads the request's state when it fires
   * rather than when it was registered.
   */
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      this.__sixtyStart = nowMs()
      if (!this.__sixtyBound) {
        this.__sixtyBound = true
        this.addEventListener('loadend', () => onLoadEnd(this))
      }
    } catch {
      /* a frozen or exotic XHR is skipped rather than fought */
    }
    return send.apply(this, args)
  }

  function onLoadEnd(xhr) {
    try {
      const url = xhr.__sixtyUrl
      // Checked here rather than at send, so a reused object that is pointed at
      // the collector for one request and at the app's API for the next is
      // judged per request.
      if (!url || ignore(url)) return

      const ms = nowMs() - (xhr.__sixtyStart ?? nowMs())
      const method = xhr.__sixtyMethod

      // status 0 means the request never completed: aborted, timed out, or
      // never left the device.
      if (!xhr.status) {
        noteUnreachable(method, url, ms)
        return
      }

      /*
       * The target is built now, synchronously, because it carries the route —
       * and the route is a property of when the request finished, not of
       * whenever a deferred callback happens to run. A user who navigates while
       * a request is in flight would otherwise have it attributed to the screen
       * they landed on.
       */
      const target = describe(method, url, route)
      if (!target) return

      note(target, xhr.status, ms, inspectHeaders(xhr))

      /*
       * Counting rows means walking the body, and that is the one part of this
       * whole file expensive enough to be worth keeping off the critical path.
       * A 64KB response takes over a hundred microseconds to scan; doing that
       * inside `loadend` puts it between the response arriving and the app's own
       * handler getting to render it.
       *
       * The string itself is read synchronously — it is a property access, not a
       * copy — so nothing depends on the response still being available later.
       */
      const text = bodyText(xhr)
      if (text && needsRowCount(xhr)) {
        defer(() => {
          try {
            const rows = countJsonRows(text)
            if (rows !== null) {
              record.distribution(target, 'response_rows', rows)
              if (rows === 0) record.counter(target, 'response_empty')
            }
          } catch {
            /* a body that cannot be counted is reported without a count */
          }
        })
      }
    } catch {
      /* instrumentation must never break the request it is watching */
    }
  }

  return () => {
    try {
      XMLHttpRequest.prototype.open = open
      XMLHttpRequest.prototype.send = send
    } catch {
      /* teardown is best effort */
    }
  }
}

/**
 * A stable, identifier-free name for the thing being called.
 *
 * The host is kept because "which service is refusing us" is most of the answer,
 * and the path is templated because `/v1/orders` is schema while
 * `/v1/orders/4021` is somebody's order.
 *
 * Unlike the browser there is no base URL to resolve against — a React Native
 * app has no origin — so a relative URL cannot be named and is skipped rather
 * than guessed at.
 */
export function describe(method, rawUrl, route) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol)) return null // file:, data:, custom schemes

  // The query string is dropped rather than templated. For the REST APIs this
  // audience uses it is where the filters live, and a filter is a statement
  // about which rows — that is, about who.
  const name = `${method} ${url.host}${templatePath(url.pathname)}`
  return {
    kind: 'request',
    name,
    route: typeof route === 'function' ? route() : route || null,
    frames: null,
  }
}

/**
 * Everything about a response that costs nothing to find out.
 *
 * Headers only. `content-range` is a row count and nothing else, so it is
 * preferred wherever a server sets it — PostgREST always does — and it makes the
 * body scan unnecessary at any size. `content-length` gives the payload size
 * without touching the body at all.
 */
export function inspectHeaders(xhr) {
  const info = { bytes: -1, rows: -1, empty: false }
  try {
    const rows = rowsFromContentRange(getHeader(xhr, 'content-range'))
    if (rows !== null) {
      info.rows = rows
      info.empty = rows === 0
    }

    const length = Number(getHeader(xhr, 'content-length'))
    if (Number.isFinite(length) && length >= 0) info.bytes = length
    else {
      // No content-length — chunked, or a proxy that dropped it. `.length` on a
      // string already in memory is free, and payload size is the signal that
      // carries the "this response got huge" case on its own.
      const text = bodyText(xhr)
      if (text !== null) info.bytes = text.length
    }
  } catch {
    /* a response that cannot be measured is reported without the measurement */
  }
  return info
}

/**
 * Is walking the body going to tell us anything the headers did not.
 *
 * Only for JSON, and only when the server did not already answer with a
 * `content-range`. Everything else is a scan whose result we already have.
 */
export function needsRowCount(xhr) {
  try {
    if (rowsFromContentRange(getHeader(xhr, 'content-range')) !== null) return false
    return /json/i.test(getHeader(xhr, 'content-type') || '')
  } catch {
    return false
  }
}

/**
 * Run something after the app has had the response.
 *
 * `setImmediate` is a React Native global and runs after the current task, which
 * is what this wants: the app's own `onload` handler, its state update and its
 * render all go first. The microtask fallback is worse — it still runs before
 * paint — but it exists so this module keeps working under a plain Node test.
 */
const defer =
  typeof setImmediate === 'function'
    ? setImmediate
    : (fn) => {
        Promise.resolve().then(fn)
      }

/**
 * Read the body only when it is safe and cheap to do so.
 *
 * `responseText` throws on an XHR whose `responseType` is `blob` or
 * `arraybuffer`, and a binary download is not something we have anything to say
 * about anyway.
 */
function bodyText(xhr) {
  try {
    const type = xhr.responseType
    if (type !== '' && type !== 'text') return null
    const text = xhr.responseText
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

function getHeader(xhr, name) {
  try {
    return xhr.getResponseHeader?.(name) ?? null
  } catch {
    return null
  }
}

/**
 * How many things came back, without parsing what they are.
 *
 * A list endpoint returning `[]` renders an empty screen, and nothing about
 * that is distinguishable from "there is genuinely no data" without knowing what
 * it returned yesterday — which is exactly the comparison this product exists to
 * make. Counting brackets rather than `JSON.parse`ing avoids materialising a
 * response the app is about to parse anyway.
 *
 * A JSON object rather than an array counts as one row: an endpoint that returns
 * a single record still has a payload shape worth watching, and calling it zero
 * would report every detail screen in the app as permanently empty.
 */
export function countJsonRows(text, budget = SCAN_BUDGET) {
  const len = text.length

  // Bounds found by index rather than by `text.trim()`, which would copy the
  // whole body — up to the scan budget — for the sake of a few spaces.
  let i = 0
  let end = len
  while (i < end && text.charCodeAt(i) <= SPACE) i++
  while (end > i && text.charCodeAt(end - 1) <= SPACE) end--
  if (i >= end) return null

  const first = text.charCodeAt(i)
  if (first === BRACE_OPEN) return 1
  if (first !== BRACKET_OPEN) return null

  const start = i
  const limit = Math.min(end, start + budget)

  let depth = 0
  let inString = false
  let escaped = false
  let count = 0

  for (; i < limit; i++) {
    const c = text.charCodeAt(i)
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (c === BACKSLASH) escaped = true
      else if (c === QUOTE) inString = false
      continue
    }
    if (c === QUOTE) inString = true
    else if (c === BRACKET_OPEN || c === BRACE_OPEN) depth++
    else if (c === BRACKET_CLOSE || c === BRACE_CLOSE) {
      depth--
      // The closing bracket of the outermost array: the last element ends here.
      // An empty array closes with no elements counted and no comma seen.
      if (depth === 0) return i === start + 1 ? 0 : count + 1
    } else if (c === COMMA && depth === 1) count++
  }

  if (limit < end) {
    /*
     * Over budget, so the count is extrapolated from the part that was walked.
     *
     * ── Why an estimate rather than nothing ─────────────────────────────────
     *
     * The signal this product is named for is a query that returned 30 rows now
     * returning 30,000. Thirty thousand rows is hundreds of kilobytes, so a hard
     * cap means the row count is switched off for precisely the case it exists
     * to catch — quietly, since a missing metric looks like a healthy one.
     *
     * A list large enough to exceed the budget is a list of similar records, and
     * for that shape elements-per-byte is close to constant, so scaling by
     * length is accurate to a few percent. More to the point, the detector
     * compares a release against the release before it: a bias that applies
     * equally to both cancels, and 30 versus 30,000 survives an error of any
     * size that could plausibly be made here.
     *
     * A truncated body is still refused outright below, because that error is
     * unbounded rather than proportional — the missing part of the response
     * could be all of it.
     */
    const scanned = limit - start
    if (count > 0 && scanned > 0) return Math.round((count + 1) * ((end - start) / scanned))
  }

  // Truncated or malformed. Better to say nothing than to report a row count
  // that is short by however much of the body never arrived.
  return null
}

/**
 * Row count out of a `content-range` header.
 *
 * PostgREST answers ranges like `0-24` over a total, a bare `*` when the result
 * is empty, and an unknown total when it was not asked to count. Only the number
 * of rows actually returned is taken.
 */
export function rowsFromContentRange(value) {
  if (!value || typeof value !== 'string') return null
  const range = value.trim().split('/')[0].trim()
  if (range === '*') return 0
  const m = /^(\d+)-(\d+)$/.exec(range)
  if (!m) return null
  const from = Number(m[1])
  const to = Number(m[2])
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null
  return to - from + 1
}

const nowMs = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now())
