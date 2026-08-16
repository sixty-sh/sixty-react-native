/**
 * Type declarations for @sixty-sh/react-native/navigation.
 *
 * Typed against the shape of a React Navigation state rather than importing its
 * types, so this compiles in an app using a different navigator — or none.
 */

export interface NavigationRouteLike {
  name?: string;
  state?: NavigationStateLike;
}

export interface NavigationStateLike {
  index?: number;
  routes?: NavigationRouteLike[];
}

export interface NavigationTracker {
  /**
   * Pass to `<NavigationContainer onReady={…}>`.
   *
   * The first screen matters: `onStateChange` never fires for it, so without
   * this the launch screen — usually the most-viewed screen in the app — is
   * attributed to whatever the user navigated to next.
   */
  onReady(state?: NavigationStateLike): void;
  /** Pass to `<NavigationContainer onStateChange={…}>`. */
  onStateChange(state: NavigationStateLike | undefined): void;
}

/**
 * Handlers for `<NavigationContainer>`.
 *
 *   const tracker = createNavigationTracker()
 *   <NavigationContainer onReady={tracker.onReady} onStateChange={tracker.onStateChange}>
 *
 * @param opts.getState read the state yourself, for the `onReady` callback,
 *   which React Navigation calls with no arguments.
 */
export function createNavigationTracker(opts?: {
  getState?: () => NavigationStateLike | null;
}): NavigationTracker;

/**
 * The deepest active route name in a navigation state tree.
 *
 * Navigators nest, and the outermost name is almost always structural (`Main`,
 * `Tabs`), so the useful identity is at the bottom. Reads `route.name` and
 * never `route.params`, which is where an id or an address is passed between
 * screens.
 */
export function activeRouteName(state: NavigationStateLike | null | undefined): string | null;

export function setRoute(pattern: string | null): void;
