/**
 * Errors on a device, grouped by where they happen rather than by what they say.
 *
 * ── Why the stack is the identity and the message is only a label ─────────
 *
 * Every error reporter in existence groups by message, and for this product that
 * is both the leakiest and the least stable choice available.
 *
 * Leakiest, because a message is a string a developer built at the point of
 * failure, and generated code builds them out of whatever was in scope:
 * `throw new Error(\`Checkout failed for ${user.email}\`)`. There is no
 * normalization aggressive enough to be *trusted* on arbitrary interpolation,
 * only normalization good enough to usually work — and "usually" is not a
 * privacy guarantee.
 *
 * Least stable, because one bug produces many messages. The same broken call
 * reports a different string per record it touched, so message-grouping shatters
 * one defect into hundreds of issues.
 *
 * The top application frame has neither problem. `TypeError at src/Orders.tsx:42`
 * is one group for one bug, it is stable until someone edits that file, and it is
 * structurally incapable of containing anything a user typed. So it is the
 * identity, and the normalized message rides along purely as a hint.
 *
 * ── The three doors an error comes through here ───────────────────────────
 *
 * React Native has no `window.onerror` and no `unhandledrejection` event, so
 * none of the browser agent's plumbing transfers. What it has instead:
 *
 *   ErrorUtils            the global handler the runtime calls before it decides
 *                         whether to show a red box or terminate the process
 *   Hermes                a promise rejection tracker, off by default
 *   console.error         where React puts a render error it has already caught
 *
 * The third is not a lesser door. When a component throws and an error boundary
 * catches it, the user is looking at a fallback screen and the runtime considers
 * nothing to have gone wrong — a `console.error` is the only trace that exists.
 *
 * ── Fatal is a different thing from an error ──────────────────────────────
 *
 * On a server, an uncaught exception in a request handler loses one request. On a
 * phone, a fatal error closes the application while somebody is holding it. The
 * two are not degrees of the same measurement and are not counted together: a
 * crash rate that moved after a release is the single most serious thing this
 * agent can report, and averaging it into a general error count is how it would
 * get lost.
 */

import { parseStack, relativise } from '@sixty-sh/core/stack'
import { normalizeMessage, errorKey } from './redact.js'

/**
 * Turn something thrown into a finding, or null if there is nothing usable.
 *
 * Anything can be thrown in JavaScript, including strings, and generated code
 * throws non-Errors more often than most. A thrown string has no stack, so it
 * cannot be located — it still gets counted, under its type, so the rate is not
 * silently wrong.
 */
function describe(thrown, fallbackMessage) {
  const isError = thrown instanceof Error
  const type = String(typeOf(thrown, isError)).slice(0, 80)
  const frames = isError ? relativise(parseStack(thrown.stack, { skip: 1 })) : null

  return {
    type,
    message: normalizeMessage(isError ? thrown.message : fallbackMessage),
    frames,
    key: errorKey(type, frames),
  }
}

function typeOf(thrown, isError) {
  if (isError) return thrown.name || thrown.constructor?.name || 'Error'
  if (thrown === null) return 'ThrownNull'
  if (thrown === undefined) return 'ThrownUndefined'
  if (typeof thrown === 'object') return thrown.constructor?.name || 'ThrownObject'
  return `Thrown${capitalize(typeof thrown)}`
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1)

export function installErrors({ record, route, onWarn = () => {} }) {
  const report = (thrown, fallbackMessage, origin, { fatal = false } = {}) => {
    let described
    try {
      described = describe(thrown, fallbackMessage)
    } catch (err) {
      onWarn(`sixty: could not describe an error: ${err.message}`)
      return
    }

    const currentRoute = route()
    const top = described.frames?.[0]

    // The error is its own operation, because its identity is a code location
    // and that is exactly what a `component` operation is. That also means it
    // links straight to source through the same frames + repo_url + release
    // machinery the server findings use — in a release build, only if source
    // maps were uploaded. See index.js.
    const target = {
      kind: 'component',
      name: described.key,
      route: currentRoute,
      frames: described.frames,
    }
    record.counter(target, fatal ? 'crashes' : 'errors')
    record.label(target, {
      errorType: described.type,
      message: described.message,
      origin,
      file: top?.file || null,
      line: top?.line ?? null,
    })

    // Recorded on the screen as well, so "what fraction of views of this screen
    // error" is answerable without joining across operations.
    const screen = { kind: 'page', name: currentRoute, route: currentRoute }
    record.counter(screen, fatal ? 'crashes' : 'errors')
  }

  const teardowns = []

  /*
   * ErrorUtils, chained rather than replaced.
   *
   * This handler is what stands between an exception and the red box in
   * development or a terminated process in production, and other libraries
   * install one too. Replacing whatever was there would disable somebody else's
   * crash reporter — quietly, and only in production, because in development the
   * red box still appears and everything looks fine.
   *
   * So the previous handler is always called, and it is called even if our own
   * recording throws. An observability agent that turns a caught error into an
   * uncaught one has done more damage than it could ever be worth.
   */
  const errorUtils = globalThis.ErrorUtils
  if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
    const previous =
      typeof errorUtils.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : null

    const handler = (thrown, isFatal) => {
      try {
        report(thrown, 'uncaught', 'ErrorUtils', { fatal: Boolean(isFatal) })
      } catch {
        /* never stand between an error and the runtime's own handling of it */
      }
      if (typeof previous === 'function') previous(thrown, isFatal)
    }

    errorUtils.setGlobalHandler(handler)
    teardowns.push(() => {
      // Only put the old one back if nothing else has installed since. Stomping
      // a handler registered after ours would be the exact damage this whole
      // block is written to avoid.
      const current =
        typeof errorUtils.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : null
      if (current === handler && typeof previous === 'function') {
        errorUtils.setGlobalHandler(previous)
      }
    })
  } else {
    onWarn(
      'sixty: no ErrorUtils on this runtime, so uncaught errors and crashes will ' +
        'not be reported. Handled errors and console.error still are.'
    )
  }

  /*
   * Unhandled promise rejections.
   *
   * The single most common way an async bug reaches a user in a React Native app
   * is a `fetch` inside an effect with no `.catch`, and by default nothing
   * anywhere records it. Hermes can track them but does not unless asked.
   *
   * `allRejections` is on because the alternative — only reporting rejections
   * that stayed unhandled past a timeout — misses the case where something
   * attaches a handler far too late to matter to the user staring at the screen.
   */
  const hermes = globalThis.HermesInternal
  if (hermes && typeof hermes.enablePromiseRejectionTracker === 'function') {
    try {
      hermes.enablePromiseRejectionTracker({
        allRejections: true,
        onUnhandled: (_id, rejection) => {
          report(rejection, 'unhandled rejection', 'promise', { fatal: false })
        },
      })
    } catch (err) {
      onWarn(`sixty: could not install the promise rejection tracker: ${err.message}`)
    }
    // Deliberately not torn down. The tracker is process-wide and has no
    // "restore what was there before" — disabling it on teardown would turn off
    // rejection tracking for anything else that asked for it.
  }

  /*
   * console.error, which is a different signal from an uncaught error.
   *
   * Most of what actually goes wrong in a React app never reaches a global
   * handler. React catches a render error, logs it here, and shows the
   * boundary — so the fallback screen a user is staring at is a console.error and
   * nothing else. The same is true of every `catch (e) { console.error(e) }` in
   * application code, which is the shape generated code produces most.
   *
   * Only `error`. Patching `warn` would swallow React's key/deps advice into the
   * feed as if it were a defect, and this agent's own warnings go to `warn` — so
   * patching it would risk reporting ourselves.
   */
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    const original = console.error
    console.error = function (...args) {
      try {
        // An Error argument is worth far more than the formatted string: it has a
        // stack, which is what groups this with the same bug seen elsewhere.
        const thrown = args.find((a) => a instanceof Error)
        if (thrown) report(thrown, null, 'console.error')
        else {
          // No Error to locate it with, so it is counted on the screen rather
          // than given a component operation it cannot honestly claim a source
          // for.
          const screen = { kind: 'page', name: route(), route: route() }
          record.counter(screen, 'console_errors')
          const first = args.find((a) => typeof a === 'string')
          if (first) record.label(screen, { consoleMessage: normalizeMessage(first) })
        }
      } catch {
        /* never let instrumentation break a log call */
      }
      return original.apply(this, args)
    }
    teardowns.push(() => {
      // Leaving a patched global behind after teardown would mean this agent
      // never really uninstalls — and console.error is the last global anyone
      // would think to check when a later mystery turns up.
      if (console.error !== original) console.error = original
    })
  }

  return {
    /**
     * Report an error a boundary caught and did not rethrow.
     *
     *   componentDidCatch(error) { reportError(error) }
     *
     * React calls the boundary instead of any global handler, so an app with
     * boundaries — which is to say a well-built app — silently reports nothing
     * without this.
     */
    report: (thrown) => report(thrown, 'reported', 'boundary'),
    teardown() {
      for (const undo of teardowns) {
        try {
          undo()
        } catch {
          /* teardown is best effort */
        }
      }
    },
  }
}
