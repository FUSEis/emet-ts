/**
 * The SDK's log lines. Every message starts with "Emet" so it can be found in an app's logs. None ever holds the key,
 * the tenant, the user, content, or an endpoint value.
 */
export const log = {
  info: (message: string): void => console.info(message),
  warn: (message: string): void => console.warn(message),
  /** An unexpected failure inside the SDK, with the error that caused it. */
  error: (message: string, error?: unknown): void =>
    error === undefined ? console.error(message) : console.error(message, error),
};
