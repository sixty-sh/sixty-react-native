/**
 * The privacy boundary, for a runtime with no document.
 *
 * ── What is different here ────────────────────────────────────────────────
 *
 * The browser agent's hard problem is that a DOM node carries user content in a
 * dozen attributes, so its redactor is mostly a list of fields never to read.
 * React Native has no such surface — there is no `textContent`, no `innerHTML`,
 * no `aria-label`, and no query string — which removes most of that risk by
 * construction rather than by discipline.
 *
 * What replaces it is smaller and sharper. The only identity a React Native
 * component offers is `testID`, which developers write by hand, and the
 * component's own display name. Both are developer-authored, and both are
 * interpolated by generated code constantly:
 *
 *   <Pressable testID={`row-${order.id}`}>
 *
 * So neither is trusted for being developer-authored. They get the same
 * templating a URL path gets, for the same two reasons: a value that carries an
 * identifier is a leak, and it is also unbounded cardinality, which kills the
 * signal just as surely.
 *
 * The message normalizer and the error grouping key live in
 * `@sixty-sh/core/redact` — they have nothing to do with a DOM, so the browser
 * agent and this one share exactly one copy. There is no version of this
 * function that is allowed to be weaker on one platform than the other.
 */

export { normalizeMessage, errorKey } from '@sixty-sh/core/redact'

/** Longest string we will emit for any single identity. */
const MAX_IDENTITY = 120

/**
 * Strip anything that looks like an identifier out of a developer-authored
 * string, and reject the result if there is no reusable identity left.
 *
 * Identical in spirit to the browser's `safeAttr`, and deliberately so: a
 * `testID` and a `data-testid` are the same field with different spelling, and
 * a rule that is stricter on one platform than the other is a rule nobody can
 * state.
 */
export function safeName(value) {
  if (typeof value !== 'string' || !value) return null
  const cleaned = value
    .trim()
    .slice(0, 40)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '?')
    .replace(/\b[0-9a-f]{12,}\b/gi, '?')
    .replace(/\d{2,}/g, '?')
  // A value that is now mostly redaction markers carried no reusable identity
  // to begin with, and keeping it would only fragment cardinality.
  return /[A-Za-z]/.test(cleaned) ? cleaned : null
}

/**
 * A stable, content-free identity for a component.
 *
 * Prefers `testID`, because it is the one thing in a React Native tree a
 * developer named deliberately and the one thing that survives a refactor of
 * the surrounding layout. Falls back to the component's display name, which is
 * stable but far less specific — twelve `Pressable`s on a screen are one
 * identity, and that is honest rather than useful.
 *
 * @param {{testID?: string, displayName?: string, name?: string}} [props]
 */
export function componentIdentity(props) {
  if (!props || typeof props !== 'object') return 'unknown'

  const testID = safeName(props.testID)
  if (testID) return truncate(`testID=${testID}`)

  const display = safeName(props.displayName || props.name)
  if (display) return truncate(display)

  return 'unknown'
}

function truncate(s) {
  return s.length > MAX_IDENTITY ? `${s.slice(0, MAX_IDENTITY - 1)}…` : s
}
