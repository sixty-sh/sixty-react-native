/**
 * The network instrumentation, and the one mistake it exists to avoid.
 *
 * The double-counting test is the important one here. React Native's `fetch` is
 * a polyfill implemented on top of `XMLHttpRequest`, so an agent that patches
 * both — which is correct in a browser, where they are independent — records
 * every call twice. Nothing errors, no count is obviously wrong, and the
 * detector's ratios still look fine because the baseline is doubled by the same
 * factor. It would survive to production and be found by somebody reading raw
 * numbers months later.
 */

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  installRequests,
  describe as describeRequest,
  countJsonRows,
  rowsFromContentRange,
  inspectHeaders,
} from '../src/requests.js'

/** Row counting is deferred off the response path; let it run. */
const settle = () => new Promise((r) => setImmediate(r))

/** Enough of XMLHttpRequest to drive the code under test. */
class FakeXHR {
  constructor() {
    this.listeners = {}
    this.status = 200
    this.responseType = ''
    this.responseText = ''
    this.headers = {}
  }
  open(method, url) {
    this.method = method
    this.url = url
  }
  send() {
    // Real XHR is async; firing synchronously keeps the tests free of timers and
    // changes nothing about the code path being exercised.
    this.finish()
  }
  finish() {
    for (const fn of this.listeners.loadend || []) fn.call(this)
  }
  addEventListener(event, fn) {
    ;(this.listeners[event] ||= []).push(fn)
  }
  getResponseHeader(name) {
    return this.headers[String(name).toLowerCase()] ?? null
  }
}

function recorder() {
  const distributions = []
  const counters = []
  return {
    distributions,
    counters,
    record: {
      distribution: (target, metric, value) => distributions.push([target.name, metric, value]),
      counter: (target, metric, n = 1) => counters.push([target.name, metric, n]),
      label: () => {},
    },
    countOf(metric) {
      return this.counters.filter(([, m]) => m === metric).length
    },
  }
}

let originalXHR
let originalFetch
let teardown = () => {}

beforeEach(() => {
  originalXHR = globalThis.XMLHttpRequest
  originalFetch = globalThis.fetch
  globalThis.XMLHttpRequest = FakeXHR
})

afterEach(() => {
  teardown()
  teardown = () => {}
  globalThis.XMLHttpRequest = originalXHR
  globalThis.fetch = originalFetch
})

test('a request is recorded once, with its duration and a call count', () => {
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  const xhr = new FakeXHR()
  xhr.open('GET', 'https://api.example.com/v1/orders/4021')
  xhr.send()

  assert.equal(r.countOf('request_calls'), 1)
  assert.equal(r.distributions.filter(([, m]) => m === 'request_ms').length, 1)
})

test('fetch is left alone, because on this platform fetch IS XMLHttpRequest', () => {
  const sentinel = () => Promise.resolve()
  globalThis.fetch = sentinel

  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  assert.equal(
    globalThis.fetch,
    sentinel,
    'patching fetch as well as XHR would record every call twice'
  )
})

test('a fetch implemented over XHR produces exactly one record, not two', async () => {
  // The polyfill, in miniature: this is what React Native's fetch actually does.
  globalThis.fetch = (url, opts = {}) => {
    const xhr = new FakeXHR()
    xhr.open(opts.method || 'GET', url)
    xhr.send()
    return Promise.resolve({ ok: true, status: 200 })
  }

  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  await globalThis.fetch('https://api.example.com/v1/orders')

  assert.equal(r.countOf('request_calls'), 1)
})

test('a refused request is counted as refused, not as a failure', () => {
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  for (const status of [401, 403]) {
    const xhr = new FakeXHR()
    xhr.status = status
    xhr.open('GET', 'https://api.example.com/v1/orders')
    xhr.send()
  }

  assert.equal(r.countOf('request_refused'), 2)
  assert.equal(r.countOf('request_failed'), 0)
  assert.equal(r.countOf('request_rejected'), 0)
})

test('a request that never left the device is unreachable, not a 200', () => {
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  const xhr = new FakeXHR()
  xhr.status = 0 // no connectivity, DNS, TLS, timeout
  xhr.open('GET', 'https://api.example.com/v1/orders')
  xhr.send()

  assert.equal(r.countOf('request_unreachable'), 1)
  assert.equal(r.countOf('request_calls'), 1)
})

test('our own collector is not measured', () => {
  const r = recorder()
  teardown = installRequests({
    record: r.record,
    route: () => 'Orders',
    ignore: (url) => url.startsWith('https://ingest.sixty.sh'),
  })

  const xhr = new FakeXHR()
  xhr.open('POST', 'https://ingest.sixty.sh/v1/ingest')
  xhr.send()

  assert.equal(r.countOf('request_calls'), 0)
})

test('uninstalling puts the original XHR methods back', () => {
  const open = FakeXHR.prototype.open
  const send = FakeXHR.prototype.send

  const r = recorder()
  const undo = installRequests({ record: r.record, route: () => 'Orders' })
  assert.notEqual(FakeXHR.prototype.open, open)
  undo()

  assert.equal(FakeXHR.prototype.open, open)
  assert.equal(FakeXHR.prototype.send, send)
})

// ---------------------------------------------------------------- naming

test('identifiers in the path are templated away', () => {
  const target = describeRequest('GET', 'https://api.example.com/v1/orders/4021', 'Orders')
  assert.equal(target.name, 'GET api.example.com/v1/orders/:id')
})

test('the query string never survives, because it says which rows', () => {
  const target = describeRequest(
    'GET',
    'https://api.example.com/v1/orders?email=alice@example.com',
    'Orders'
  )
  assert.ok(!target.name.includes('alice'))
  assert.ok(!target.name.includes('?email'))
})

test('a relative URL cannot be named here, because there is no origin', () => {
  assert.equal(describeRequest('GET', '/v1/orders', 'Orders'), null)
})

test('non-http schemes are not requests we can say anything about', () => {
  assert.equal(describeRequest('GET', 'file:///var/mobile/thing.json', 'Orders'), null)
})

// ---------------------------------------------------------------- measurement

test('content-range is read as a row count', () => {
  assert.equal(rowsFromContentRange('0-24/100'), 25)
  assert.equal(rowsFromContentRange('*/0'), 0)
  assert.equal(rowsFromContentRange('nonsense'), null)
})

test('rows are counted from a JSON array without parsing it', () => {
  assert.equal(countJsonRows('[]'), 0)
  assert.equal(countJsonRows('[1,2,3]'), 3)
  assert.equal(countJsonRows('[{"a":1},{"a":2}]'), 2)
})

test('a comma inside a string is not a row boundary', () => {
  assert.equal(countJsonRows('[{"name":"Sola, Sergio"},{"name":"B"}]'), 2)
})

test('an escaped quote does not end the string it is inside', () => {
  assert.equal(countJsonRows('[{"name":"say \\"hi\\", then go"},{"name":"B"}]'), 2)
})

test('a single object counts as one row, not as none', () => {
  // A detail screen fetching one record still has a payload shape worth
  // watching. Calling it zero would report every one of them as permanently
  // empty, which is a finding that fires on healthy apps forever.
  assert.equal(countJsonRows('{"id":1,"name":"x"}'), 1)
})

test('a truncated body reports no row count rather than a short one', () => {
  assert.equal(countJsonRows('[{"a":1},{"a":2}'), null)
})

test('an empty response is noticed from the header alone', () => {
  const xhr = new FakeXHR()
  xhr.headers['content-range'] = '*/0'
  const info = inspectHeaders(xhr)
  assert.equal(info.rows, 0)
  assert.equal(info.empty, true)
})

test('a binary response is measured by its headers and never read', () => {
  const xhr = new FakeXHR()
  xhr.responseType = 'arraybuffer'
  xhr.headers['content-type'] = 'application/json'
  xhr.headers['content-length'] = '2048'
  // Reading responseText on an arraybuffer XHR throws in a real runtime.
  Object.defineProperty(xhr, 'responseText', {
    get() {
      throw new Error('InvalidStateError')
    },
  })

  const info = inspectHeaders(xhr)
  assert.equal(info.bytes, 2048)
  assert.equal(info.rows, -1)
})

// ---------------------------------------------------------------- reuse

test('a reused XHR records one entry per request, under the right endpoint', async () => {
  // An XMLHttpRequest can be reopened and reused, and some HTTP clients do.
  // Registering the listener inside send() added one per call, so three requests
  // produced six records — half of them filed under a URL from an earlier send,
  // because each listener had closed over whichever was current at the time.
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  const xhr = new FakeXHR()
  for (const path of ['a', 'b', 'c']) {
    xhr.open('GET', `https://api.example.com/${path}`)
    xhr.send()
  }

  const names = r.counters.filter(([, m]) => m === 'request_calls').map(([n]) => n)
  assert.equal(names.length, 3)
  assert.deepEqual(names, [
    'GET api.example.com/a',
    'GET api.example.com/b',
    'GET api.example.com/c',
  ])
})

// ---------------------------------------------------------------- deferral

test('rows are counted, but not while the app is waiting for its response', async () => {
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  const xhr = new FakeXHR()
  xhr.headers['content-type'] = 'application/json'
  xhr.responseText = '[{"a":1},{"a":2},{"a":3}]'
  xhr.open('GET', 'https://api.example.com/v1/orders')
  xhr.send()

  const rowsNow = r.distributions.filter(([, m]) => m === 'response_rows')
  assert.equal(rowsNow.length, 0, 'the body scan must not run inside the loadend handler')

  await settle()

  const rowsAfter = r.distributions.filter(([, m]) => m === 'response_rows')
  assert.equal(rowsAfter.length, 1)
  assert.equal(rowsAfter[0][2], 3)
})

test('a content-range makes the body scan unnecessary at any size', async () => {
  const r = recorder()
  teardown = installRequests({ record: r.record, route: () => 'Orders' })

  const xhr = new FakeXHR()
  xhr.headers['content-type'] = 'application/json'
  xhr.headers['content-range'] = '0-24/900'
  // Would be counted as 3 if it were scanned; the header says 25.
  xhr.responseText = '[{"a":1},{"a":2},{"a":3}]'
  xhr.open('GET', 'https://api.example.com/v1/orders')
  xhr.send()
  await settle()

  const rows = r.distributions.filter(([, m]) => m === 'response_rows')
  assert.equal(rows.length, 1)
  assert.equal(rows[0][2], 25)
})

// ---------------------------------------------------------------- big bodies

test('a response too large to walk is still counted, approximately', () => {
  // The signal this product is named for is 30 rows becoming 30,000, and 30,000
  // rows is far past any budget worth spending inside a response handler. A hard
  // cap would switch the row count off for exactly that case — silently, since a
  // missing metric is indistinguishable from a healthy one.
  const row = JSON.stringify({ id: 'ord_0', total: 1234, status: 'shipped' })
  const body = `[${Array.from({ length: 5000 }, () => row).join(',')}]`

  const counted = countJsonRows(body)

  assert.ok(counted !== null, 'a large list must still produce a count')
  const error = Math.abs(counted - 5000) / 5000
  assert.ok(error < 0.05, `expected within 5% of 5000, got ${counted}`)
})

test('the estimate preserves the ratio the detector actually compares', () => {
  const row = JSON.stringify({ id: 'ord_0', total: 1234, status: 'shipped' })
  const small = `[${Array.from({ length: 30 }, () => row).join(',')}]`
  const huge = `[${Array.from({ length: 30_000 }, () => row).join(',')}]`

  const ratio = countJsonRows(huge) / countJsonRows(small)
  assert.ok(ratio > 900 && ratio < 1100, `expected roughly 1000x, got ${ratio}`)
})

test('a truncated body is still refused, because that error is unbounded', () => {
  // Distinct from the estimate above: an over-budget scan is wrong by a few
  // percent, while a body that stopped arriving could be missing all of itself.
  assert.equal(countJsonRows('[{"a":1},{"a":2}'), null)
})

test('scanning is bounded no matter how large the body is', () => {
  /*
   * Counts characters read, not milliseconds elapsed.
   *
   * This began as a timing assertion and was flaky, which is worse than no test:
   * the suite runs ten packages at once, so an 8MB fixture plus a garbage
   * collection at the wrong moment took 78ms against a 20ms bound on a machine
   * that was simply busy. A test that fails for reasons unrelated to the code is
   * one people learn to re-run.
   *
   * The scanner only ever touches `length` and `charCodeAt`, so a counting stand
   * in measures the thing the budget actually promises — how much of the body is
   * walked — with no dependence on how fast the machine is.
   */
  const row = JSON.stringify({ id: 'ord_0', total: 1234, status: 'shipped' })
  const huge = `[${Array.from({ length: 200_000 }, () => row).join(',')}]`
  assert.ok(huge.length > 5_000_000, 'the fixture should dwarf the budget')

  let reads = 0
  const counted = countJsonRows({
    length: huge.length,
    charCodeAt(i) {
      reads++
      return huge.charCodeAt(i)
    },
  })

  assert.ok(counted > 0, 'a huge list still produces a count')
  assert.ok(
    reads < 70_000,
    `read ${reads} characters of a ${huge.length}-character body; the 64KB budget is not holding`
  )
})
