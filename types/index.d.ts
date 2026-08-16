/**
 * Type declarations for @sixty-sh/react-native.
 *
 * Hand-written for the same reason as the other packages': the source is plain
 * JavaScript on purpose, because it is loaded into other people's applications
 * and a build step between what is reviewed and what runs there is a liability.
 *
 * Free of any dependency on `@types/node` and on `react-native`'s own types, so
 * this compiles in an app that has neither installed.
 */

export interface Frame {
  file: string;
  line: number;
  fn: string;
}

/** An AsyncStorage-shaped store. Anything with these three methods works. */
export interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

/** The parts of React Native's `AppState` this package uses. */
export interface AppStateLike {
  currentState?: string | null;
  addEventListener(type: 'change', handler: (state: string) => void): { remove(): void } | void;
  removeEventListener?(type: 'change', handler: (state: string) => void): void;
}

export interface InitOptions {
  /**
   * A public key (`sixty_pk_…`). Safe to commit: write-only, pinned to one
   * service, and useless for reading anything.
   *
   * Unlike the browser agent there is no credential-free mode, because an app
   * has no origin of its own to proxy through. Point `endpoint` at your own API
   * host if you have one and you get that property back.
   */
  key: string;
  /** Which app this is. Billing counts an app as a service name, not a build. */
  service: string;
  /**
   * Which build this is.
   *
   * Pass one. There is no global on this platform carrying an app version, so
   * without it every measurement lands in a single nameless bucket and no
   * finding can ever be produced.
   *
   * It must change when the JavaScript changes, which means including your OTA
   * update id if you ship over-the-air updates — a native version alone reports
   * every bundle you push as the same release. `composeRelease` builds one.
   */
  release?: string;
  /** Collector base URL, or your own proxy. Default `https://ingest.sixty.sh`. */
  endpoint?: string;
  /** Defaults to `development` under `__DEV__`, `production` otherwise. */
  environment?: string;
  /**
   * How often a window is flushed, in ms. Default 15000.
   *
   * Shorter than the server agent's and the browser's. A suspended app cannot
   * get anything out at all, so the only protection against losing a window is
   * to have made it smaller.
   */
  flushIntervalMs?: number;
  /** DDSketch relative error. Default 0.01. */
  alpha?: number;
  /**
   * Fraction of *launches* kept, 0..1. Default 1.
   *
   * Sampling decides per launch rather than per measurement: dropping individual
   * measurements biases every distribution toward whatever happens most often,
   * while dropping whole sessions leaves the shape of what remains intact.
   */
  sampleRate?: number;
  /** Instrument the network. Default true. This is the main signal here. */
  requests?: boolean;
  /** Capture errors, crashes and console.error. Default true. */
  errors?: boolean;
  /** Record spans from the Babel plugin. Default true. */
  spans?: boolean;
  /**
   * Where to hold windows that could not be sent before the OS suspended the
   * app. Resolved from `@react-native-async-storage/async-storage` if installed.
   *
   * Without one the agent still collects everything and simply loses whatever
   * was buffered when the app was backgrounded — which, on this platform, is how
   * most sessions end.
   */
  storage?: StorageAdapter;
  /** React Native's `AppState`. Resolved automatically; pass it to be sure. */
  appState?: AppStateLike;
  debug?: boolean;
  onWarn?: (message: string) => void;
}

export interface Agent {
  /** Send what has been buffered. Returns when the request settles. */
  flush(): Promise<void>;
  /** Report an error a boundary caught and did not rethrow. */
  reportError(error: unknown): void;
  setRoute(pattern: string | null): void;
  /** Resolves once optional dependencies have loaded and any held-over windows sent. */
  ready: Promise<void>;
  /** Uninstall everything this agent patched, and flush one last time. */
  teardown(): Promise<void> | void;
}

/**
 * Start the agent. Call once, from your entry file.
 *
 * Returns null when there is no key, or when this launch was not sampled.
 */
export function init(options: InitOptions): Agent | null;

/** The live agent, or null. */
export function getAgent(): Agent | null;

/** Report an error React caught in a boundary and did not rethrow. */
export function reportError(error: unknown): void;

/**
 * Tell the agent which screen the user is on.
 *
 * Prefer `createNavigationTracker` from `@sixty-sh/react-native/navigation`,
 * which wires this to React Navigation in three lines.
 */
export function setRoute(pattern: string | null): void;

/**
 * Build a release identifier out of what the app knows about itself.
 *
 *   composeRelease({ version: '3.2.1', build: '417', updateId: updateId })
 *   // '3.2.1+417@a3f9c1b2'
 */
export function composeRelease(parts: {
  version?: string | number;
  build?: string | number;
  updateId?: string;
}): string;

/** A best effort at the release with nothing supplied. Usually empty. */
export function detectRelease(): string;

export { createNavigationTracker, activeRouteName } from './navigation.js';

/**
 * Injected by the Babel plugin into every module it transforms. Not called by
 * hand — exported because the generated import needs it to resolve.
 */
export function wrap<T extends Function>(name: string, meta: object, fn: T): T;

/** Trace a function the plugin did not reach. */
export function traceFunction<T extends Function>(name: string, fn: T): T;

/** Attach metadata to the current span. */
export function annotate(fields: Record<string, string | number>): void;
