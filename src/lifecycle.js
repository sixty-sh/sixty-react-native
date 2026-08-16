/**
 * Knowing the app is about to stop running.
 *
 * ── Why the optional dependencies are resolved and not imported ───────────
 *
 * This package needs two things that live outside it: `AppState`, to hear that
 * the app is being backgrounded, and a persistent store, to write down the
 * window that backgrounding is about to strand.
 *
 * Neither is imported at the top of a module, for two different reasons.
 *
 * `react-native` cannot be statically imported by a package that also has to
 * load under plain Node, which is where this package's tests run. A static
 * import would make every module in the package unloadable outside a device,
 * and a signal that can only be tested on a device is a signal that stops being
 * tested.
 *
 * A persistent store is genuinely optional. An app that has not installed
 * AsyncStorage still gets every measurement this agent collects and loses only
 * the windows that were in flight when the OS suspended it. Making it a hard
 * dependency would mean an install step that fails, for a feature the developer
 * did not ask about, in exchange for something they already have most of.
 *
 * So both are resolved at runtime, both degrade to a warning, and both can be
 * passed in explicitly by an app that would rather be sure — which is also how
 * the tests supply them.
 */

/** Resolve a module that may not be installed. Never throws. */
async function optional(specifier) {
  try {
    return await import(/* @vite-ignore */ specifier)
  } catch {
    return null
  }
}

/**
 * `AppState`, or null outside React Native.
 *
 * @param {object} [provided] pass `AppState` directly to skip resolution
 */
export async function resolveAppState(provided) {
  if (provided) return provided
  const rn = await optional('react-native')
  return rn?.AppState ?? rn?.default?.AppState ?? null
}

/**
 * An AsyncStorage-shaped store, or null if none is installed.
 *
 * `@react-native-async-storage/async-storage` is the one the community
 * standardised on. Anything with the same three methods works, which is why the
 * option exists — an app already carrying MMKV has no reason to install a second
 * store for this.
 */
export async function resolveStorage(provided) {
  if (provided) return provided
  const mod = await optional('@react-native-async-storage/async-storage')
  return mod?.default ?? mod ?? null
}

/**
 * Call `onBackground` when the app stops being visible.
 *
 * ── Which transitions count ───────────────────────────────────────────────
 *
 * Only `background`. iOS also emits `inactive`, and it emits it constantly: a
 * notification banner sliding down, the control centre being pulled, a call
 * arriving, the app switcher being summoned and dismissed again. Flushing on all
 * of those would mean an app in normal use sends a window every few seconds, in
 * short bursts, on somebody's cellular connection — the agent becoming a battery
 * and data problem in order to observe one.
 *
 * The transition that matters is reliably preceded by `background`: an app being
 * force-quit from the app switcher goes active → inactive → background before it
 * is terminated, so nothing is lost by ignoring the intermediate state.
 *
 * Android emits `background` directly and has no `inactive`.
 */
export function installLifecycle({ appState, onBackground, onForeground = () => {}, onWarn = () => {} }) {
  if (!appState || typeof appState.addEventListener !== 'function') {
    onWarn(
      'sixty: no AppState available, so telemetry is only sent on the flush ' +
        'interval. Windows recorded between the last flush and the app being ' +
        'backgrounded will be delivered at the next launch if a storage adapter ' +
        'is configured, and lost otherwise.'
    )
    return () => {}
  }

  let previous = appState.currentState ?? 'active'

  const handler = (next) => {
    try {
      const wasVisible = previous === 'active' || previous === 'inactive'
      if (next === 'background' && wasVisible) onBackground()
      else if (next === 'active' && previous === 'background') onForeground()
    } catch {
      /* a lifecycle callback must never throw into the runtime's event emitter */
    }
    previous = next
  }

  const subscription = appState.addEventListener('change', handler)

  return () => {
    try {
      // React Native 0.65 moved to a subscription object and deprecated
      // `removeEventListener`; 0.71 removed it. Both shapes are still in the
      // wild across the versions this package supports.
      if (subscription && typeof subscription.remove === 'function') subscription.remove()
      else if (typeof appState.removeEventListener === 'function') {
        appState.removeEventListener('change', handler)
      }
    } catch {
      /* teardown is best effort */
    }
  }
}
