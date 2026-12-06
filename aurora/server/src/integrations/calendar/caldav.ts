// The CalDAV transport: the one place that speaks HTTP, and the only place that holds a time box.
//
// It is separated from the adapter so the adapter's protocol logic (create-once, ETag-guarded writes,
// re-read-and-retry-once) can be exercised against an in-memory fake and no test ever opens a socket.
// Every call carries an AbortSignal.timeout: an unresponsive calendar server must not be able to hold
// a request — or the process — open, which is the constraint this whole integration works under.

/** A request as low-level as it needs to be: method, URL, headers, body. */
export interface CalDavRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The request body, or null for the methods that have none. */
  readonly body: string | null;
}

/** What came back: the status, the ETag header if the server sent one, and the body as text. */
export interface CalDavResponse {
  readonly status: number;
  readonly etag: string | null;
  readonly body: string;
}

/** How a request reaches the server. The adapter depends on this, never on `fetch` directly. */
export type CalDavTransport = (request: CalDavRequest) => Promise<CalDavResponse>;

/** How long one CalDAV call may take before it is abandoned. */
export const CALDAV_TIMEOUT_MS = 8_000;

export interface FetchTransportOptions {
  /** How long a call may take. Default: CALDAV_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** The fetch to use. Default: the global one; tests inject one to prove the time box works. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * The real transport: one HTTP request, time-boxed, with the ETag header lifted out and the body
 * read as text. A call that runs past the time box is abandoned and reported as a timeout, because
 * "the server said nothing for eight seconds" is the reason an operator needs to see.
 */
export function fetchTransport(options: FetchTransportOptions = {}): CalDavTransport {
  const timeoutMs = options.timeoutMs ?? CALDAV_TIMEOUT_MS;
  const send = options.fetch ?? globalThis.fetch;

  return async (request) => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await send(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body ?? undefined,
        redirect: 'follow',
        signal,
      });
      return { status: response.status, etag: response.headers.get('etag'), body: await response.text() };
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`The CalDAV server did not answer within ${timeoutMs}ms (${request.method} ${request.url}).`);
      }
      throw error;
    }
  };
}
