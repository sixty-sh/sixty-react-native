/**
 * @sixty-sh/react-native — the agent for a React Native app.
 *
 *   import { init } from '@sixty-sh/react-native'
 *
 *   init({
 *     key: 'sixty_pk_…',
 *     service: 'orders-app',
 *     release: '3.2.1+417',
 *   })
 *
 * ── What this measures, and why those things ──────────────────────────────
 *
 * A mobile app is a rendering layer over an API, so the network is where nearly
 * everything that goes wrong shows up first — and the shape of what comes back
 * matters more here than on a server. An endpoint that starts returning ten
 * times the rows costs a server some heap; it costs a phone the user's cellular
 * data, their battery, and eventually the process, because the OS kills an app
 * that grows rather than letting it. `rows` and `payload` are performance
 * signals on a server and reliability signals here.
 *
 * On top of that: client errors grouped by code location, crashes counted
 * separately from errors because one of them closes the app while somebody is
 * holding it, and — with the Babel plugin — `fanout`, `runaway` and `recursion`
 * from the span rollup. `runaway` is the one worth naming: a function called far
 * more often than it used to be, unchanged per call, is what an effect with an
 * unstable dependency looks like from the outside. That is the render loop that
 * flattens a battery, and it is invisible to every crash reporter.
 *
 * ── What this deliberately does not do ────────────────────────────────────
 *
 * No launch time, no frame drops, no jank. Those are the mobile equivalents of
 * web vitals and they cannot be measured from JavaScript — they need a native
 * module reading CADisplayLink or MetricKit on iOS and JankStats on Android.
 * Shipping a half version measured from the JS thread would report the JS
 * thread's opinion of the frame rate, which is precisely the number that is
 * wrong when the app is janking.
 *
 * No crash reporting in the native sense either. A native crash — a bad pointer
 * in a native module — never reaches JavaScript, so what is counted here is a
 * fatal *JavaScript* error. Crashlytics is free and good at the other kind.
 *
 * ── On privacy, and what changes from the browser agent ───────────────────
 *
 * The browser agent's preferred mode holds no credential and posts to the
 * application's own origin, so no request from a user's device ever reaches the
 * collector and there is no visitor IP to discard — a property of the system
 * rather than a promise about conduct.
 *
 * An app has no origin of its own, so that arrangement is unavailable and this
 * agent carries a public key: write-only, pinned to one service. An app whose
 * company already runs an API can point `endpoint` at their own host and proxy
 * from there, which restores the property exactly. An app that cannot, cannot,
 * and it is worth saying that plainly rather than describing the weaker
 * arrangement in the stronger one's language.
 *
 * Everything else is unchanged and is enforced by the same code: there is no
 * session identifier, no user identifier, no URLs, no query strings, no screen
 * contents. Errors are grouped by stack location rather than message, and
 * aggregation happens on the device — what crosses the network is
 * `request_calls: 412, request_refused: 47`, never the events behind it.
 */

import {
  Aggregator,
  Exporter,
  UiAggregator,
  setSpanSink,
  setWrapEnabled,
  configureStack,
} from '@sixty-sh/core'
import { installRequests } from './requests.js'
import { installErrors } from './errors.js'
import { createOutbox } from './outbox.js'
import { createTransport, replayOutbox } from './transport.js'
import { installLifecycle, resolveAppState, resolveStorage } from './lifecycle.js'
import { currentRoute, setRoute, hasRoute, resetRoute } from './route.js'
import { detectRelease, composeRelease, RN_NOT_USER_CODE } from './release.js'

// `wrap` is what the Babel plugin injects into every transformed module, so it
// must be part of this package's public surface even though no human calls it.
// `traceFunction` and `annotate` are the manual escape hatches, identical to the
// Node agent's — the same core implementation, not a mobile reimplementation.
export { wrap, traceFunction, annotate } from '@sixty-sh/core'
export { setRoute }
export { composeRelease, detectRelease }
export { createNavigationTracker, activeRouteName } from './navigation.js'

const INGEST_PATH = '/v1/ingest'

let started = null

/**
 * @param {object} options
 * @param {string} options.key        public key (sixty_pk_…). Safe to commit.
 * @param {string} options.service    which app this is
 * @param {string} [options.release]  see release.js — pass one, and include the
 *   OTA update id if you ship over-the-air updates
 * @param {string} [options.endpoint] collector base URL, or your own proxy
 * @param {object} [options.storage]  an AsyncStorage-shaped store
 * @param {object} [options.appState] React Native's AppState
 */
export function init(options = {}) {
  if (started) return started

  const config = {
    key: options.key ?? options.apiKey ?? null,
    endpoint: (options.endpoint ?? 'https://ingest.sixty.sh').replace(/\/$/, ''),
    service: options.service ?? 'unknown-app',
    environment: options.environment ?? (globalThis.__DEV__ ? 'development' : 'production'),
    release: options.release ?? detectRelease(),
    /*
     * Shorter than the server's interval, and shorter than the browser's.
     *
     * A tab that is discarded can still get a beacon out. A suspended app
     * cannot get anything out, so the only real protection against losing a
     * window is to have made it smaller. Fifteen seconds of buffered
     * measurements is a bearable loss on the rare occasion the outbox is also
     * unavailable; five minutes is not.
     */
    flushIntervalMs: Number(options.flushIntervalMs) || 15_000,
    alpha: Number(options.alpha) || 0.01,
    sampleRate: options.sampleRate === undefined ? 1 : Number(options.sampleRate),
    requests: options.requests !== false,
    errors: options.errors !== false,
    spans: options.spans !== false,
    storage: options.storage ?? undefined,
    appState: options.appState ?? undefined,
    debug: Boolean(options.debug),
    /*
     * Warn by default rather than only under `debug`. The failures that reach
     * here are the ones a developer most needs and is least able to discover —
     * a revoked key, an endpoint that 404s — and every one of them is otherwise
     * indistinguishable from "the tool collects nothing". The Exporter already
     * rate-limits to the first failure and then at most one a minute, so this
     * cannot become noise even during a full outage.
     */
    onWarn: options.onWarn || ((message) => console.warn(message)),
  }

  if (!config.key) {
    config.onWarn('sixty: no key passed to init(). Agent is inactive.')
    return null
  }

  /*
   * A release we could not work out is worth interrupting for.
   *
   * Detection compares one release against the previous one, so an empty release
   * is not a cosmetic gap — every measurement lands in a single nameless bucket
   * and the feed can never show a finding, however much traffic arrives. On this
   * platform it is also the *likely* state, because unlike a browser bundle
   * there is nothing to infer it from, so the warning names the fix.
   */
  if (!config.release) {
    config.onWarn(
      'sixty: no release identifier. Measurements will be recorded but nothing ' +
        'can be compared against a previous build, so no findings will appear. ' +
        'Pass { release } — composeRelease({ version, build, updateId }) builds ' +
        'one, and it must include your OTA update id if you ship OTA updates, or ' +
        'every bundle you push will report as the same release.'
    )
  }

  // Sampling decides per launch, not per measurement. Sampling individual
  // measurements would bias every distribution toward whatever happens most
  // often; dropping whole sessions leaves the shape of what remains intact.
  if (config.sampleRate < 1 && Math.random() >= config.sampleRate) return null

  configureStack({ notUserCode: RN_NOT_USER_CODE })
  // Until this is on, every function the Babel plugin wrapped is a passthrough
  // returning the original identity — which is what makes the plugin safe to
  // leave in a build that never calls init().
  if (config.spans) setWrapEnabled(true)

  const spans = new Aggregator({ onWarn: config.onWarn })
  const ui = new UiAggregator({ alpha: config.alpha, onWarn: config.onWarn })

  const outbox = createOutbox({
    storage: resolveStorage(config.storage),
    onWarn: config.onWarn,
  })

  const exporter = new Exporter({
    endpoint: config.endpoint,
    apiKey: config.key,
    service: config.service,
    environment: config.environment,
    release: config.release,
    path: INGEST_PATH,
    transport: createTransport({ apiKey: config.key, outbox, onWarn: config.onWarn }),
    onWarn: config.onWarn,
  })

  if (config.spans) {
    setSpanSink((span) => {
      try {
        spans.record(span)
      } catch (err) {
        config.onWarn(`sixty: internal error recording span: ${err.message}`)
      }
    })
  }

  const record = {
    distribution: (target, metric, value) => ui.distribution(target, metric, value),
    counter: (target, metric, n) => ui.counter(target, metric, n),
    label: (target, fields) => ui.label(target, fields),
  }

  /*
   * The denominator for everything else.
   *
   * "Fourteen crashes" is not a number anybody can act on; "fourteen crashes in
   * nine thousand launches" is, and it is the one figure that stays comparable
   * as a release rolls out to more people. Recorded against a fixed operation
   * rather than a screen because at this moment no navigator has run and there
   * is no screen to attribute it to.
   */
  record.counter({ kind: 'page', name: '(app)', route: null }, 'app_starts')

  const teardowns = []

  if (config.requests) {
    teardowns.push(
      installRequests({
        record,
        route: currentRoute,
        onWarn: config.onWarn,
        // Watching ourselves report would report the reporting — and a failing
        // flush would generate telemetry about failing to flush, which is the
        // shape of an outage that feeds itself.
        ignore: (url) => isOwnEndpoint(url, config.endpoint),
      })
    )
  }

  let errors = { teardown: () => {}, report: () => {} }
  if (config.errors) {
    errors = installErrors({ record, route: currentRoute, onWarn: config.onWarn })
    teardowns.push(errors.teardown)
  }

  let warnedNoRoute = false
  const flush = (final = false) => {
    /*
     * Said once, at the first flush that has something to send.
     *
     * Not at init(): a navigator mounts after the entry file runs, so warning
     * there would fire for every correctly-configured app in existence. By the
     * time a window is being sent, a navigation should have happened, and if it
     * has not then every operation in this payload is filed under `(no route)`
     * and will stay there.
     */
    if (!warnedNoRoute && !hasRoute()) {
      warnedNoRoute = true
      config.onWarn(
        'sixty: no screen has been reported, so every measurement is being ' +
          'grouped under one route and per-screen findings are impossible. Wire ' +
          'createNavigationTracker() into your NavigationContainer, or call ' +
          'setRoute() when you navigate.'
      )
    }
    return exporter
      .flush(spans.drain(), { final, sections: { ui: ui.drain() } })
      .catch(() => {})
  }

  const timer = setInterval(() => flush(false), config.flushIntervalMs)
  timer?.unref?.()

  /*
   * Everything that could not be resolved synchronously, kicked off and not
   * awaited.
   *
   * `init()` is called from an app's entry file, where making it async would
   * mean either an unawaited promise — the same thing, with a lint warning — or
   * an app that renders nothing until an observability agent has finished
   * loading an optional dependency. Neither is acceptable, and nothing here is
   * needed for the first fifteen seconds: the interval flush covers that window
   * on its own.
   */
  let removeLifecycle = () => {}
  const bootstrap = (async () => {
    const appState = await resolveAppState(config.appState)
    if (started) {
      removeLifecycle = installLifecycle({
        appState,
        onBackground: () => flush(true),
        onWarn: config.onWarn,
      })
    }

    // Whatever the last run could not deliver, before this run starts adding to
    // it. Each record carries its own release, so a window recorded by the
    // previous build stays attributed to the previous build.
    try {
      const delivered = await replayOutbox({
        url: `${config.endpoint}${INGEST_PATH}`,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.key}`,
        },
        outbox,
        onWarn: config.onWarn,
      })
      if (delivered && config.debug) {
        config.onWarn(`sixty: delivered ${delivered} window(s) held over from a previous run`)
      }
    } catch {
      /* a replay that fails leaves the records where they were */
    }
  })()

  started = {
    flush: () => flush(false),
    /** Call from a React error boundary — see errors.js for why it is needed. */
    reportError: errors.report,
    setRoute,
    /** Exported for tests: resolves once the deferred setup has finished. */
    ready: bootstrap,
    teardown() {
      clearInterval(timer)
      removeLifecycle()
      for (const undo of teardowns) {
        try {
          undo()
        } catch {
          /* teardown is best effort */
        }
      }
      if (config.spans) {
        setSpanSink(() => {})
        setWrapEnabled(false)
      }
      const last = flush(true)
      resetRoute()
      started = null
      return last
    },
  }

  if (config.debug) {
    config.onWarn(
      `sixty: react-native agent active — service=${config.service} ` +
        `env=${config.environment} release=${config.release || '(none)'}`
    )
  }

  return started
}

/** Report an error React caught in a boundary and did not rethrow. */
export function reportError(error) {
  started?.reportError?.(error)
}

/** The live agent, or null. Mainly useful for flushing in tests. */
export function getAgent() {
  return started
}

/**
 * Whether a URL points at our own collector.
 *
 * Compared as a resolved origin plus path prefix rather than by substring, so a
 * customer whose own API contains the same words is not quietly excluded from
 * their own telemetry — which matters more here than in a browser, because an
 * app pointing `endpoint` at its own host is the arrangement this package
 * actively recommends.
 */
function isOwnEndpoint(url, endpoint) {
  try {
    const a = new URL(url)
    const b = new URL(endpoint)
    return a.origin === b.origin && a.pathname.startsWith(b.pathname)
  } catch {
    return false
  }
}
