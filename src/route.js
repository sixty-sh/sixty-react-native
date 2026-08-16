/**
 * What screen is this.
 *
 * ── Why this file is so much smaller than the browser's, and so much louder ──
 *
 * A route is the primary key for everything a client agent measures, and the
 * browser can always work one out: `location.pathname` exists, and templating it
 * gives something stable and bounded even when the app never says a word.
 *
 * React Native has no such fallback. There is no URL, no `location`, and no
 * ambient notion of where the user is — a navigator holds that state and nothing
 * else does. So this module cannot derive a route. It can only be told one.
 *
 * That changes the failure mode from "slightly worse names" to "every
 * measurement in the app lands in one bucket", which is the same invisible
 * catastrophe as a missing release: the agent reports for days, the collector
 * accepts everything, and the feed can never produce a finding because there is
 * nothing to compare against anything. Silence is not an option here, so an
 * agent that has never been given a route says so once, loudly.
 *
 * ── Templating still applies ──────────────────────────────────────────────
 *
 * A navigator gives you a route *name* (`OrderDetail`), which is already
 * bounded and identifier-free — that is the good case and it passes through
 * untouched. But deep links and some routers hand over a path, and
 * `/orders/8f2c-alice` is both a new route for every order and a user
 * identifier. So whatever arrives goes through the same templating the browser
 * uses, which is not a privacy afterthought: it is what makes the data usable
 * at all.
 */

import { templatePath } from '@sixty-sh/core/sql'

const MAX_SEGMENTS = 8
const MAX_LENGTH = 120

/** What a route reads as before anybody has supplied one. */
export const UNKNOWN_ROUTE = '(no route)'

let supplied = null
let everSupplied = false

/**
 * Tell the agent which screen the user is on.
 *
 *   setRoute('OrderDetail')
 *
 * Wire this to your navigator — see `@sixty-sh/react-native/navigation` for the
 * React Navigation binding, which is three lines and does it for you.
 *
 * Passing null returns to the unknown route rather than keeping the last one,
 * because a stale route is worse than an absent one: it silently attributes
 * measurements to a screen the user has left.
 */
export function setRoute(pattern) {
  if (typeof pattern === 'string' && pattern) {
    supplied = clamp(templatePath(pattern))
    everSupplied = true
  } else {
    supplied = null
  }
}

/** The current screen, or `(no route)` if nothing has ever told us. */
export function currentRoute() {
  return supplied || UNKNOWN_ROUTE
}

/** Whether a route has ever been supplied. Read by init() to decide to warn. */
export function hasRoute() {
  return everSupplied
}

/**
 * A path deep enough to have eight meaningful segments is almost always a path
 * whose tail is data. Truncating bounds the identity length and collapses those
 * into one operation rather than thousands.
 */
function clamp(route) {
  const segments = route.split('/')
  const bounded =
    segments.length <= MAX_SEGMENTS ? route : `${segments.slice(0, MAX_SEGMENTS).join('/')}/*`
  return bounded.length > MAX_LENGTH ? `${bounded.slice(0, MAX_LENGTH - 1)}…` : bounded
}

/** Exported for tests: forget what has been supplied. */
export function resetRoute() {
  supplied = null
  everSupplied = false
}
