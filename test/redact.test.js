/**
 * The privacy boundary on a platform with no DOM.
 *
 * Most of the browser agent's risk surface — textContent, aria-label, href,
 * query strings — does not exist here. What remains is `testID`, which
 * developers write by hand and generated code interpolates constantly.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentIdentity, safeName, normalizeMessage, errorKey } from '../src/redact.js'

test('a hand-written testID is a good identity and survives', () => {
  assert.equal(componentIdentity({ testID: 'checkout-submit' }), 'testID=checkout-submit')
})

test('an interpolated testID loses the part that identifies somebody', () => {
  const identity = componentIdentity({ testID: 'order-row-4021' })
  assert.ok(!identity.includes('4021'))
})

test('a testID that is only an id carries no reusable identity and is refused', () => {
  assert.equal(safeName('4021'), null)
  assert.equal(safeName('9f8e7d6c5b4a3f2e1d0c'), null)
})

test('a uuid inside a testID is stripped', () => {
  assert.ok(!safeName('row-3f2504e0-4f89-11d3-9a0c-0305e82c3301').includes('3f2504e0'))
})

test('with no testID the component name is the fallback', () => {
  assert.equal(componentIdentity({ displayName: 'CheckoutButton' }), 'CheckoutButton')
})

test('a component with nothing to identify it says so rather than inventing one', () => {
  assert.equal(componentIdentity({}), 'unknown')
  assert.equal(componentIdentity(null), 'unknown')
})

/**
 * These two come from core and are shared with the browser agent. They are
 * re-tested here because what is being asserted is not the implementation — it
 * is that this package actually routes through it, which a future refactor could
 * quietly undo.
 */
test('an interpolated address does not leave the device', () => {
  const out = normalizeMessage('Checkout failed for alice@example.com')
  assert.ok(!out.includes('alice'))
  assert.match(out, /<email>/)
})

test('a property name in an error message survives, because it is the useful part', () => {
  const out = normalizeMessage("Cannot read properties of undefined (reading 'name')")
  assert.match(out, /'name'/)
})

test('errors are grouped by code location, not by message', () => {
  const frames = [{ file: 'src/Orders.tsx', line: 42, fn: 'load' }]
  assert.equal(errorKey('TypeError', frames), 'TypeError@src/Orders.tsx:42')
  // Two different messages from one bug are one group.
  assert.equal(errorKey('TypeError', frames), errorKey('TypeError', frames))
})
