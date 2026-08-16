/**
 * Telling the agent which screen the user is on.
 *
 *   import { NavigationContainer } from '@react-navigation/native'
 *   import { createNavigationTracker } from '@sixty-sh/react-native/navigation'
 *
 *   const tracker = createNavigationTracker()
 *
 *   <NavigationContainer onReady={tracker.onReady} onStateChange={tracker.onStateChange}>
 *
 * ── Why this is not optional ──────────────────────────────────────────────
 *
 * The browser agent can always work out a route from `location.pathname`, so
 * `setRoute` there is an improvement on a decent default. React Native has no
 * default at all — see route.js — so without this binding, or a manual
 * `setRoute` call, every measurement in the app collapses into a single bucket
 * and the feed can never produce a finding.
 *
 * Three lines is the most this should ever cost, which is why it ships here
 * rather than being described in a README.
 *
 * ── What is read out of the navigation state ──────────────────────────────
 *
 * The route *name* — `OrderDetail` — and nothing else. Never `route.params`,
 * which is where an id, an email address, or a whole user object is passed
 * between screens, and which is the single most likely place in a React Native
 * app for user data to be sitting when this function is called.
 */

import { setRoute } from './route.js'

/**
 * The deepest active route in a navigation state tree.
 *
 * Navigators nest: a tab navigator's active route is itself a stack navigator
 * whose active route is the screen the user can actually see. The outermost name
 * is almost always something structural like `Main` or `Tabs`, so walking to the
 * bottom is what turns this into a useful identity.
 */
export function activeRouteName(state) {
  let node = state
  let depth = 0
  // Bounded because a malformed or circular state must not hang a navigation
  // callback, which runs on every screen transition in the app.
  while (node && Array.isArray(node.routes) && depth < 20) {
    const route = node.routes[node.index ?? node.routes.length - 1]
    if (!route) break
    if (route.state) {
      node = route.state
      depth++
      continue
    }
    return typeof route.name === 'string' ? route.name : null
  }
  return null
}

/**
 * Handlers for `<NavigationContainer>`.
 *
 * @param {object} [opts]
 * @param {function} [opts.getState] read the state yourself — for `onReady`,
 *   which is called with no arguments and expects you to ask the ref.
 */
export function createNavigationTracker({ getState = null } = {}) {
  const update = (state) => {
    const name = activeRouteName(state)
    if (name) setRoute(name)
  }

  return {
    /**
     * The first screen, which `onStateChange` never fires for. Missing it means
     * the launch screen — usually the most-viewed screen in the app — is
     * attributed to whatever came after it.
     */
    onReady: (state) => {
      const resolved = state ?? (typeof getState === 'function' ? getState() : null)
      if (resolved) update(resolved)
    },
    onStateChange: (state) => {
      if (state) update(state)
    },
  }
}

export { setRoute }
