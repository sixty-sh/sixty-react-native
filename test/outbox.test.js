/**
 * The durable outbox, which is the part of this package with no equivalent
 * anywhere else in the product.
 *
 * A server flushes on exit. A browser flushes with a beacon the browser process
 * finishes on its behalf. A suspended app gets neither, so the disk is the only
 * thing between "the user backgrounded the app" and "that window is gone" — and
 * backgrounding is how nearly every mobile session ends.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOutbox } from '../src/outbox.js'

/** AsyncStorage, in miniature. Async because the real one is. */
function fakeStorage(initial = {}) {
  const data = { ...initial }
  return {
    data,
    getItem: async (k) => (k in data ? data[k] : null),
    setItem: async (k, v) => {
      data[k] = v
    },
    removeItem: async (k) => {
      delete data[k]
    },
  }
}

const KEY = 'sixty.outbox.v1'
const records = (storage) => JSON.parse(storage.data[KEY] || '[]')

test('a window is written down before it is sent', async () => {
  const storage = fakeStorage()
  const outbox = createOutbox({ storage })

  await outbox.keep('{"metrics":1}')

  assert.equal(records(storage).length, 1)
  assert.equal(records(storage)[0].body, '{"metrics":1}')
})

test('a delivered window stops being owed', async () => {
  const storage = fakeStorage()
  const outbox = createOutbox({ storage })

  const id = await outbox.keep('{"metrics":1}')
  await outbox.clear(id)

  assert.equal(records(storage).length, 0)
})

test('an undelivered window survives to the next launch', async () => {
  const storage = fakeStorage()

  // First run: writes a window, is suspended before it can clear it.
  await createOutbox({ storage }).keep('{"metrics":1}')

  // Second run, fresh outbox over the same store.
  const pending = await createOutbox({ storage }).takeAll()

  assert.equal(pending.length, 1)
  assert.equal(pending[0].body, '{"metrics":1}')
})

test('overlapping flushes do not lose each other', async () => {
  // The interval timer firing while a backgrounding flush is still in flight is
  // the normal case, not a race worth ignoring: an unserialized
  // read-modify-write on one key drops one of the two.
  const storage = fakeStorage()
  const outbox = createOutbox({ storage })

  await Promise.all([
    outbox.keep('{"a":1}'),
    outbox.keep('{"b":2}'),
    outbox.keep('{"c":3}'),
  ])

  assert.equal(records(storage).length, 3)
})

test('a window older than the comparison it belongs to is dropped', async () => {
  const storage = fakeStorage()
  let now = 1_000_000
  const outbox = createOutbox({ storage, now: () => now })

  await outbox.keep('{"stale":1}')
  now += 49 * 60 * 60 * 1000 // 49 hours later

  const pending = await outbox.takeAll()
  assert.equal(pending.length, 0, 'a two-day-old window belongs to a finding already reported')
})

test('a device that has been offline keeps the most recent windows, not the first', async () => {
  const storage = fakeStorage()
  let now = 1_000_000
  const outbox = createOutbox({ storage, now: () => now })

  for (let i = 0; i < 25; i++) {
    now += 1000
    await outbox.keep(`{"i":${i}}`)
  }

  const kept = records(storage)
  assert.equal(kept.length, 20)
  assert.equal(kept[kept.length - 1].body, '{"i":24}')
  assert.equal(kept[0].body, '{"i":5}')
})

test('a corrupt store is discarded rather than retried forever', async () => {
  const storage = fakeStorage({ [KEY]: 'not json{{{' })
  const warnings = []
  const outbox = createOutbox({ storage, onWarn: (m) => warnings.push(m) })

  const pending = await outbox.takeAll()

  assert.equal(pending.length, 0)
  assert.equal(warnings.length, 1)
})

test('with no storage installed the agent still runs, and simply holds nothing', async () => {
  const outbox = createOutbox({ storage: null })

  const id = await outbox.keep('{"metrics":1}')
  await outbox.clear(id)

  assert.deepEqual(await outbox.takeAll(), [])
})

test('a storage adapter that resolves later is still used', async () => {
  // init() cannot await the optional dependency it loads, so the outbox is
  // handed a promise and every operation waits on it.
  const storage = fakeStorage()
  const outbox = createOutbox({ storage: Promise.resolve(storage) })

  await outbox.keep('{"metrics":1}')

  assert.equal(records(storage).length, 1)
})

test('a store that throws on write does not throw into the caller', async () => {
  const storage = {
    getItem: async () => null,
    setItem: async () => {
      throw new Error('disk full')
    },
    removeItem: async () => {},
  }
  const warnings = []
  const outbox = createOutbox({ storage, onWarn: (m) => warnings.push(m) })

  await outbox.keep('{"metrics":1}')

  assert.match(warnings[0], /could not persist/)
})
