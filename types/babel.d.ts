/**
 * Type declarations for @sixty-sh/react-native/babel.
 *
 * This entry runs in Node, inside Metro's transformer, at build time. It is
 * never part of an app bundle.
 */

export interface DriftBabelOptions {
  /** Directory paths are made relative to. Defaults to the working directory. */
  root?: string;
  /** Only instrument files matching these. Globs or regular expressions. */
  include?: (string | RegExp)[];
  /** Never instrument files matching these. Globs or regular expressions. */
  exclude?: (string | RegExp)[];
  /**
   * Also wrap exported synchronous functions. Off by default: the signals that
   * need a span — fanout, and the latency split — come from work that awaits
   * something, and wrapping every synchronous export costs more than it returns.
   */
  includeSync?: boolean;
  /** Skip the static pass (effect_loop, missing_cleanup). Default true (on). */
  static?: boolean;
  /** Log files that could not be parsed rather than skipping them silently. */
  debug?: boolean;
  /**
   * Which module the injected `wrap` import resolves to.
   *
   * Defaults to `@sixty-sh/react-native` and there is almost never a reason to
   * change it — pointing it at `@sixty-sh/node` would pull `node:async_hooks`
   * into an app bundle.
   */
  runtimeModule?: string;
}

/**
 * The Babel plugin.
 *
 *   // babel.config.js
 *   module.exports = {
 *     presets: ['module:@react-native/babel-preset'],
 *     plugins: ['@sixty-sh/react-native/babel'],
 *   }
 */
export default function driftReactNative(api: object, options?: DriftBabelOptions): object;
