/**
 * The Babel plugin, for the fanout, runaway and recursion signals.
 *
 *   // babel.config.js
 *   module.exports = {
 *     presets: ['module:@react-native/babel-preset'],
 *     plugins: ['@sixty-sh/react-native/babel'],
 *   }
 *
 * ── Why this needed almost no new code ────────────────────────────────────
 *
 * Metro's transformer is Babel. The Node agent's instrumentation pass is a Babel
 * plugin, written that way on purpose — the note at the top of it explains that
 * an SWC plugin is version-coupled to whatever bundler ships it and breaks on
 * framework upgrades, while an AST pass runs everywhere and degrades to "did
 * nothing" rather than "build failed". That decision, made for Next.js, is what
 * makes React Native a configuration line instead of a project.
 *
 * So this file is the same transform the server agent uses, pointed at this
 * package's runtime instead of `@sixty-sh/node`. The redirect is the entire
 * reason it exists: the plugin injects an `import { wrap } from …` into every
 * module it touches, and importing `@sixty-sh/node` from a React Native bundle
 * would drag `node:async_hooks` and `node:http` into an app that has neither.
 *
 * ── What it buys ──────────────────────────────────────────────────────────
 *
 * Without it, every network call is a root span: you get `rows`, `payload`,
 * `latency` and `errors` per endpoint, which is most of the value.
 *
 * With it, exported functions — including component bodies and event handlers —
 * become parent spans, and three signals become possible that are not otherwise:
 *
 *   fanout     one screen went from 3 requests to 17. Only meaningful relative
 *              to the render that issued them.
 *   runaway    a function is called far more often than it was, unchanged per
 *              call. This is what an effect with an unstable dependency looks
 *              like from the outside — the infinite loop that renders a screen
 *              four hundred times and flattens the battery.
 *   recursion  a function reaches itself, directly or through a cycle.
 *
 * It also runs the static pass, which reads the code rather than measuring it and
 * finds the defects that emit nothing at runtime: an effect whose dependencies
 * guarantee it re-runs forever, a listener or subscription that is never torn
 * down. Those two are React rules rather than DOM rules, so they apply here
 * exactly as written.
 */

import driftBabelPlugin from '@sixty-sh/node/babel'

const RUNTIME = '@sixty-sh/react-native'

/**
 * @param {object} api    Babel's plugin API
 * @param {object} options see @sixty-sh/node/babel — `include`, `exclude`,
 *   `includeSync`, and the `// @sixty-ignore` escape hatch all behave the same
 */
export default function driftReactNative(api, options = {}) {
  return driftBabelPlugin(api, {
    // Callers can still override, but the default has to be this package or the
    // bundle breaks in a way that only shows up at runtime, on a device.
    runtimeModule: RUNTIME,
    ...options,
  })
}
