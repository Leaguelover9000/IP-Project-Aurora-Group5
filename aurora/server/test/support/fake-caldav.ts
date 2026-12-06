// A CalDAV server that is not a server: an in-memory calendar object collection behind the
// transport the Baikal adapter takes, so no test reaches the network.
//
// It answers the way the real server was measured doing (see the ticket's probe notes): a create is
// `PUT` with `If-None-Match: *` and answers 201 with an ETag; a second create of the same resource
// answers 412; a conditional write with a stale `If-Match` answers 412; `PROPFIND` returns the ETag
// inside `<d:getetag>&quot;…&quot;</d:getetag>`; `DELETE` answers 204, and 404 afterwards. A stale
// ETag can also be forced (`interfere`), which is how the re-read-and-retry-once path is exercised.
import type { CalDavRequest, CalDavResponse, CalDavTransport } from '../../src/integrations/calendar/caldav.ts';

interface StoredObject {
  body: string;
  etag: string;
}

export interface FakeCalDavServer {
  /** Hand this to the adapter: it records the request and answers from the object collection. */
  readonly transport: CalDavTransport;
  /** Every request the adapter made, in order. */
  readonly requests: readonly CalDavRequest[];
  /** The objects currently on the "server", keyed by URL path. */
  readonly objects: ReadonlyMap<string, StoredObject>;
  /**
   * Make the next conditional write to this path see a changed ETag: the stored object is rewritten
   * behind the adapter's back, so the ETag it recorded a moment ago is now stale.
   */
  interfere(path: string): void;
  /** What a client would GET for this path, or null when the object is not there. */
  bodyAt(path: string): string | null;
  /** Removes the object behind the adapter's back, as another client deleting it would. */
  forget(path: string): void;
}

const ETAG_HEADER = 'etag';

function header(request: CalDavRequest, name: string): string | null {
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return null;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The path of a request URL, without the origin: that is what the adapter records as identity. */
export function pathOf(url: string): string {
  return new URL(url).pathname;
}

export function fakeCalDavServer(): FakeCalDavServer {
  const objects = new Map<string, StoredObject>();
  const requests: CalDavRequest[] = [];
  const stale = new Map<string, number>();
  let sequence = 0;

  function nextEtag(): string {
    sequence += 1;
    return `"fake-etag-${sequence}"`;
  }

  function response(status: number, etag: string | null = null, body = ''): CalDavResponse {
    return { status, etag, body };
  }

  function multiStatus(etag: string): CalDavResponse {
    return response(
      207,
      null,
      `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop>` +
        `<d:getetag>${xmlEscape(etag)}</d:getetag></d:propstat></d:response></d:multistatus>`,
    );
  }

  function answer(request: CalDavRequest): CalDavResponse {
    const path = pathOf(request.url);
    const stored = objects.get(path);

    // A forced stale ETag: the object changed since the adapter read it.
    const pending = stale.get(path) ?? 0;
    if (pending > 0 && request.method !== 'GET' && header(request, 'if-match')) {
      stale.set(path, pending - 1);
      if (stored) objects.set(path, { body: stored.body, etag: nextEtag() });
      return response(412, null, 'Precondition Failed (the object changed)');
    }

    switch (request.method) {
      case 'PUT': {
        const ifNoneMatch = header(request, 'if-none-match');
        const ifMatch = header(request, 'if-match');
        if (ifNoneMatch === '*' && stored) return response(412, null, 'Precondition Failed (already exists)');
        if (ifMatch !== null && (!stored || stored.etag !== ifMatch)) return response(412, null, 'Precondition Failed');
        if (!stored && ifMatch !== null) return response(412, null, 'Precondition Failed (missing)');
        const etag = nextEtag();
        objects.set(path, { body: request.body ?? '', etag });
        return stored ? response(204, etag) : response(201, etag);
      }
      case 'PROPFIND':
        return stored ? multiStatus(stored.etag) : response(404, null, 'Not Found');
      case 'GET':
        return stored ? response(200, stored.etag, stored.body) : response(404, null, 'Not Found');
      case 'DELETE': {
        const ifMatch = header(request, 'if-match');
        if (!stored) return ifMatch === null ? response(404, null, 'Not Found') : response(412, null, 'Precondition Failed');
        if (ifMatch !== null && stored.etag !== ifMatch) return response(412, null, 'Precondition Failed');
        objects.delete(path);
        return response(204);
      }
      default:
        return response(405, null, `Method ${request.method} not allowed`);
    }
  }

  return {
    transport: async (request) => {
      requests.push(request);
      return answer(request);
    },
    requests,
    objects,
    interfere(path) {
      stale.set(path, (stale.get(path) ?? 0) + 1);
    },
    forget(path) {
      objects.delete(path);
    },
    bodyAt(path) {
      return objects.get(path)?.body ?? null;
    },
  };
}

/** The ETag the fake server currently holds for a path, for asserting what an identity should say. */
export function etagAt(server: FakeCalDavServer, path: string): string | null {
  return server.objects.get(path)?.[ETAG_HEADER] ?? null;
}
