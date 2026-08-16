/**
 * Which build is this.
 *
 * ── Why this is harder on mobile than anywhere else ───────────────────────
 *
 * Everything this product does is anchored to a release. "Last 30 minutes vs the
 * 30 before" fires constantly because traffic is seasonal; "release A vs release
 * B" answers the question a developer actually has, which is *did my change do
 * this*. On a server that comparison is clean, because a deploy replaces what was
 * running.
 *
 * A mobile release does not replace anything. It rolls out over days, old
 * versions keep running indefinitely, and the users who update first are not a
 * random sample of the users who update at all — they skew toward newer devices
 * and better connections. So a naive A-versus-B on a mobile app compares a
 * change against a shifting population as much as against itself.
 *
 * That is a detector problem rather than an agent problem, and it is not solved
 * here. What this file is responsible for is the half the agent owns: reporting
 * a release identifier that changes exactly when the code changes, so the
 * comparison has something honest to work with.
 *
 * ── Why the native version alone is wrong ─────────────────────────────────
 *
 * The obvious identifier is the app version — `3.2.1`, or `3.2.1 (417)` with the
 * build number. It is also the one that quietly breaks this product for a large
 * share of its audience.
 *
 * An over-the-air update — Expo Updates, CodePush — replaces the JavaScript
 * bundle without changing the native version. That is the whole point of it, and
 * it is how teams shipping React Native ship most of their changes. Under a
 * version-only release identifier, every one of those is invisible: the bundle
 * that introduced an N+1 reports under the same release as the bundle that did
 * not, both land in one bucket, and the detector has nothing to compare.
 *
 * The other direction fails too. An OTA id alone loses the native build, so a
 * regression that came from a native upgrade looks like no change at all.
 *
 * So a release is both, joined — and because an OTA update *does* replace what
 * is running the way a server deploy does, the OTA half is the part that behaves
 * well. It is the one place where mobile release anchoring is as clean as the
 * web's.
 */

/**
 * Build a release identifier from whatever the app knows about itself.
 *
 *   composeRelease({ version: '3.2.1', build: '417', updateId: 'a3f9…' })
 *   // '3.2.1+417@a3f9c1b2'
 *
 * Every part is optional and the result is stable for a given combination. The
 * update id is truncated because it is a UUID and only needs to be distinct
 * among the handful of bundles a given version ever ships.
 */
export function composeRelease({ version, build, updateId } = {}) {
  const base = [clean(version), clean(build)].filter(Boolean).join('+')
  const ota = clean(updateId)
  const shortOta = ota ? ota.replace(/-/g, '').slice(0, 8) : ''
  if (base && shortOta) return `${base}@${shortOta}`
  return base || (shortOta ? `ota@${shortOta}` : '')
}

function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return String(value).trim().replace(/\s+/g, '-').slice(0, 60)
}

/**
 * A best effort at working the release out with nothing supplied.
 *
 * Deliberately small. There is no global on this platform that reliably carries
 * an app version — the value lives in native code, reachable only through a
 * module this package will not take a dependency on — so most apps will get
 * nothing here and must pass `release` themselves.
 *
 * What it does catch is the Expo case, where the update id is on a global
 * because the updates client put it there. That is worth having precisely
 * because it is the identifier the app author is least likely to think of.
 */
export function detectRelease() {
  try {
    const expo = globalThis.__expo ?? globalThis.expo
    const updates = expo?.modules?.ExpoUpdates
    if (updates) {
      return composeRelease({
        version: updates.runtimeVersion,
        updateId: updates.updateId,
      })
    }
  } catch {
    /* a global that is not shaped the way we guessed is not an error */
  }
  return ''
}

/**
 * Frames that are never the answer.
 *
 * The default in core covers `node_modules` and the agent's own packages. React
 * Native adds two of its own: the framework's `Libraries` tree, which sits above
 * every callback in the app, and `[native code]`, which is what the runtime
 * writes for a frame that has no JavaScript source at all.
 *
 * ── What this cannot fix ──────────────────────────────────────────────────
 *
 * In a release build the bundle is minified and, under Hermes, compiled to
 * bytecode. Frames come back as offsets into `index.android.bundle` rather than
 * as files in the repository, and no regular expression can turn one into the
 * other — that needs the source map, uploaded at build time and applied by the
 * collector.
 *
 * Until that exists, findings from a release build group correctly and locate
 * badly: `TypeError@index.android.bundle:1` is one stable identity for one bug,
 * which is the property that matters most, but it will not link to a line of
 * anybody's code. A development build has real paths and behaves the way the
 * browser agent does.
 */
export const RN_NOT_USER_CODE =
  /[/\\]node_modules[/\\]|^node:|[/\\]@sixty-sh[/\\]|[/\\]react-native[/\\]Libraries[/\\]|\[native code\]|^\[native/
