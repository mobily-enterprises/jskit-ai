/** A label or title: a message key, `{ key, fallback, params }`, or plain text shown as written. */
export type JskitTextValue =
  | string
  | { key?: string; fallback?: string; params?: Record<string, any> }
  | null
  | undefined;

export type JskitTextOptions = {
  /** Renders in this locale instead of the active one. */
  locale?: string;
};

export type JskitText = {
  t: (key?: string, params?: Record<string, any>, options?: JskitTextOptions) => string;
  text: (value: JskitTextValue, options?: JskitTextOptions) => string;
  hasMessage: (key?: string) => boolean;
  /** The same as serverMessage. */
  errorMessage: (source: any, fallback?: string) => string;
  /** An error's or a success payload's message in the person's language, from its code or messageCode. */
  serverMessage: (source: any, fallback?: string) => string;
  fieldErrorMessages: (error: any) => Record<string, string>;
  formatDate: (value: any, options?: Intl.DateTimeFormatOptions) => string;
  formatTime: (value: any, options?: Intl.DateTimeFormatOptions) => string;
  formatDateTime: (value: any, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: any, options?: Intl.NumberFormatOptions) => string;
  formatRelativeTime: (value: any, options?: Intl.RelativeTimeFormatOptions & { now?: number | Date }) => string;
  /** The active locale, or undefined for the browser's default. */
  readonly locale: string | undefined;
};

/** Adds English messages to JSKIT's catalog; the app's own messages win over them. */
export function registerJskitMessages(catalog?: Record<string, any>): void;

/** Sets the app's vue-i18n instance (created with `legacy: false`), through which JSKIT translates; null removes it. */
export function setJskitI18n(i18n: any | null): void;

export function useJskitText(): JskitText;

/**
 * A client-made error: a registered message key gives its English message and a messageCode the person's language
 * reads; any other text gives a plain Error.
 */
export function createTextError(
  keyOrMessage?: string,
  params?: Record<string, any>
): Error & { messageCode?: string; messageParams?: Record<string, any> };
