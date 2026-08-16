/**
 * Screens, and the navigation binding that supplies them.
 *
 * Unlike the browser there is no fallback here — no `location.pathname` to read
 * — so an app that never reports a screen puts every measurement it takes into
 * one bucket, and the feed can never produce a finding. That failure is silent
 * from inside the app, which is why the agent says so out loud and why it is
 * tested.
 */

import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setRoute, currentRoute, hasRoute, resetRoute, UNKNOWN_ROUTE } from '../src/route.js'
import { activeRouteName, createNavigationTracker } from '../src/navigation.js'

beforeEach(() => resetRoute())

test('with nothing supplied the route is unknown, not a guess', () => {
  assert.equal(currentRoute(), UNKNOWN_ROUTE)
  assert.equal(hasRoute(), false)
})

test('a navigator screen name passes through untouched', () => {
  setRoute('OrderDetail')
  assert.equal(currentRoute(), 'OrderDetail')
  assert.equal(hasRoute(), true)
})

test('a deep link path is templated, because its tail is somebody’s order', () => {
  setRoute('/orders/4021')
  assert.equal(currentRoute(), '/orders/:id')
})

test('a very deep path is truncated rather than becoming its own operation', () => {
  setRoute('/a/b/c/d/e/f/g/h/i/j/k')
  assert.ok(currentRoute().endsWith('/*'))
})

test('clearing the route returns to unknown rather than keeping a stale screen', () => {
  // A stale route is worse than an absent one: it attributes measurements to a
  // screen the user has already left.
  setRoute('OrderDetail')
  setRoute(null)
  assert.equal(currentRoute(), UNKNOWN_ROUTE)
})

// ---------------------------------------------------------------- navigation

test('the deepest active route is the one the user can see', () => {
  // A tab navigator whose active tab is a stack whose active screen is the one
  // on screen. The outermost name is structural and useless as an identity.
  const state = {
    index: 0,
    routes: [
      {
        name: 'Tabs',
        state: {
          index: 1,
          routes: [
            { name: 'Home' },
            { name: 'OrdersStack', state: { index: 1, routes: [{ name: 'Orders' }, { name: 'OrderDetail' }] } },
          ],
        },
      },
    ],
  }

  assert.equal(activeRouteName(state), 'OrderDetail')
})

test('a malformed state returns nothing rather than hanging the navigator', () => {
  assert.equal(activeRouteName(null), null)
  assert.equal(activeRouteName({ routes: [] }), null)
})

test('params are never read, only the name', () => {
  const state = {
    index: 0,
    routes: [{ name: 'OrderDetail', params: { email: 'alice@example.com', orderId: 4021 } }],
  }
  const tracker = createNavigationTracker()
  tracker.onStateChange(state)

  assert.equal(currentRoute(), 'OrderDetail')
  assert.ok(!currentRoute().includes('alice'))
  assert.ok(!currentRoute().includes('4021'))
})

test('the first screen is recorded, which onStateChange never fires for', () => {
  const state = { index: 0, routes: [{ name: 'Splash' }] }
  const tracker = createNavigationTracker({ getState: () => state })

  tracker.onReady()

  assert.equal(currentRoute(), 'Splash')
})
