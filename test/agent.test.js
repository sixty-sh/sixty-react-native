/**
 * The agent end to end, with the device faked out.
 *
 * The unit tests cover each piece. What this covers is the wiring, which is
 * where the expensive mistakes are: a metric that is measured correctly and then
 * dropped on the way to the wire produces exactly the failure this product is
 * least able to detect — an install that reports for days into a feed that stays
 * empty, with nothing anywhere saying why.
 */

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { init, getAgent, setRoute } from '../src/index.js'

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
    for (const fn of this.listeners.loadend || []) fn.call(this)
  }
  addEventListener(event, fn) {
    ;(this.listeners[event] ||= []).push(fn)
  }
  getResponseHeader(name) {
    return this.headers[String(name).toLowerCase()] ?? null
  }
}

function fakeStorage() {
  const data = {}
  return {
    data,
    getItem: async (k) => data[k] ?? null,
    setItem: async (k, v) => {
      data[k] = v
    },
    removeItem: async (k) => {
      delete data[k]
    },
  }
}

/** AppState, with a handle to drive the transition by hand. */
function fakeAppState() {
  let handler = null
  return {
    currentState: 'active',
    addEventListener: (_event, fn) => {
      handler = fn
      return { remove: () => { handler = null } }
    },
    background: () => handler?.('background'),
  }
}

let sent
let originalXHR
let originalFetch

beforeEach(() => {
  sent = []
  originalXHR = globalThis.XMLHttpRequest
  originalFetch = globalThis.fetch
  globalThis.XMLHttpRequest = FakeXHR
  globalThis.fetch = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body), headers: opts.headers })
    return { ok: true, status: 202, text: async () => '' }
  }
})

afterEach(async () => {
  await getAgent()?.teardown()
  globalThis.XMLHttpRequest = originalXHR
  globalThis.fetch = originalFetch
})

const start = (options = {}) =>
  init({
    key: 'sixty_pk_test',
    service: 'orders-app',
    release: '3.2.1+417',
    storage: fakeStorage(),
    onWarn: () => {},
    ...options,
  })

test('a request the app made reaches the wire as a request operation', async () => {
  const agent = start()
  setRoute('OrderDetail')

  const xhr = new FakeXHR()
  xhr.open('GET', 'https://api.example.com/v1/orders/4021')
  xhr.send()

  await agent.flush()

  const ops = sent.at(-1).body.ui.operations
  const request = ops.find((o) => o.kind === 'request')

  assert.ok(request, 'the request never made it into the payload')
  assert.equal(request.name, 'GET api.example.com/v1/orders/:id')
  assert.equal(request.route, 'OrderDetail')
  assert.ok(request.metrics.some((m) => m.metric === 'request_calls'))
})

test('the payload is stamped with the release it was recorded under', async () => {
  const agent = start()
  const xhr = new FakeXHR()
  xhr.open('GET', 'https://api.example.com/v1/orders')
  xhr.send()

  await agent.flush()

  assert.equal(sent.at(-1).body.resource.release, '3.2.1+417')
  assert.equal(sent.at(-1).body.resource.service, 'orders-app')
  assert.equal(sent.at(-1).headers.authorization, 'Bearer sixty_pk_test')
})

test('an error from a boundary is grouped by code location', async () => {
  const agent = start()
  setRoute('Checkout')

  const error = new TypeError('Cannot read properties of undefined')
  error.stack = 'TypeError: x\n    at load (/app/src/Checkout.tsx:42:9)'
  agent.reportError(error)

  await agent.flush()

  const ops = sent.at(-1).body.ui.operations
  const found = ops.find((o) => o.kind === 'component')

  assert.ok(found, 'the error never made it into the payload')
  assert.match(found.name, /^TypeError@/)
  assert.match(found.name, /Checkout\.tsx:42$/)
})

test('launches are counted, because a crash count needs a denominator', async () => {
  const agent = start()
  await agent.flush()

  const ops = sent.at(-1).body.ui.operations
  const app = ops.find((o) => o.name === '(app)')
  assert.ok(app.metrics.some((m) => m.metric === 'app_starts'))
})

test('the agent does not measure its own telemetry', async () => {
  const agent = start({ endpoint: 'https://ingest.sixty.sh' })

  const xhr = new FakeXHR()
  xhr.open('POST', 'https://ingest.sixty.sh/v1/ingest')
  xhr.send()

  await agent.flush()

  const ops = sent.at(-1).body.ui.operations
  assert.equal(ops.filter((o) => o.kind === 'request').length, 0)
})

test('backgrounding flushes, because the process may not be alive to do it later', async () => {
  const appState = fakeAppState()
  const agent = start({ appState })
  await agent.ready

  const xhr = new FakeXHR()
  xhr.open('GET', 'https://api.example.com/v1/orders')
  xhr.send()

  const before = sent.length
  appState.background()
  // The flush is fire-and-forget; let its promise chain settle.
  await new Promise((r) => setTimeout(r, 0))

  assert.ok(sent.length > before, 'nothing was sent when the app went to the background')
})

test('a window the last run could not deliver is sent at the next launch', async () => {
  const storage = fakeStorage()

  // A previous run wrote a window and was suspended before it could send it.
  storage.data['sixty.outbox.v1'] = JSON.stringify([
    { id: 'x', body: '{"resource":{"release":"3.2.0+416"},"metrics":null}', at: Date.now() },
  ])

  const agent = start({ storage })
  await agent.ready

  const replayed = sent.find((s) => s.body.resource?.release === '3.2.0+416')
  assert.ok(replayed, 'the held-over window was never delivered')
})

test('a replayed window keeps the release that produced it', async () => {
  // The detector compares one release against the one before it. Restamping a
  // window from the previous build with the current release would file the old
  // build's measurements under the new one — a false negative on any real
  // regression, and a false positive on everything else.
  const storage = fakeStorage()
  storage.data['sixty.outbox.v1'] = JSON.stringify([
    { id: 'x', body: '{"resource":{"release":"3.2.0+416"},"metrics":null}', at: Date.now() },
  ])

  const agent = start({ storage, release: '3.2.1+417' })
  await agent.ready

  const replayed = sent.find((s) => s.body.resource?.release === '3.2.0+416')
  assert.ok(replayed)
  assert.notEqual(replayed.body.resource.release, '3.2.1+417')
})

test('no key means no agent, and a warning rather than an exception', () => {
  const warnings = []
  const agent = init({ service: 'orders-app', onWarn: (m) => warnings.push(m) })

  assert.equal(agent, null)
  assert.match(warnings[0], /no key/)
})

test('a missing release is called out, because the feed would silently stay empty', () => {
  const warnings = []
  start({ release: undefined, onWarn: (m) => warnings.push(m) })

  assert.ok(
    warnings.some((w) => /no release identifier/.test(w)),
    'an agent with no release can never produce a finding and must say so'
  )
})

test('an app that never reports a screen is told once', async () => {
  const warnings = []
  const agent = start({ onWarn: (m) => warnings.push(m) })

  await agent.flush()
  await agent.flush()

  const complaints = warnings.filter((w) => /no screen has been reported/.test(w))
  assert.equal(complaints.length, 1, 'said once, not on every flush')
})

test('tearing down restores the networking stack it patched', async () => {
  const open = FakeXHR.prototype.open
  const agent = start()
  assert.notEqual(FakeXHR.prototype.open, open)

  await agent.teardown()

  assert.equal(FakeXHR.prototype.open, open)
  assert.equal(getAgent(), null)
})
