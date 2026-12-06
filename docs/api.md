# API

The API is **described by the running process**, not by this page. Two public routes serve the description:

| Route | What it is |
|---|---|
| `GET /api/openapi.json` | The authored OpenAPI 3.1 document, byte for byte what is committed at `aurora/server/openapi/openapi.json`. |
| `GET /api/docs` | The interactive reference page. It renders that document against the instance serving it, so it can never describe an API the server does not serve. Its "Try it" forms send real requests. |

Both are public and need no token, because a client author has no account yet. Both are themselves described in
the document.

**The document is the authority.** It carries the paths, the operations, the parameters, the request and response
shapes, the status codes and the role required by each operation — so this page lists none of them, and any
summary elsewhere is a convenience that the document overrules. A conformance test keeps the two honest in both
directions: a mounted route the document omits fails the suite, and so does a documented route the app no longer
mounts.

## Authentication

One scheme, and only one: a **bearer JWT** in the `Authorization: Bearer <token>` header. The token is signed
**HS256** with the server's `JWT_SECRET` and expires after **8 hours**; there is no refresh and no revocation, so
signing out means discarding the token. Only that header is read — no cookies, no query parameter.

A token carries **exactly one role**, out of `patient`, `dentist`, `admin`, `receptionist` and `assistant`. Each
operation in the document states both its `security` and a non-standard `x-required-roles` extension listing the
roles allowed to call it, because OpenAPI has no way to say "which role"; `security: []` with
`x-required-roles: []` means public. What an unauthenticated or wrong-role request gets back is recorded there,
per operation — this page does not restate it.

A token is obtained by signing in, through the app or through the login operation in the document. In the
reference page you paste it once and the tab keeps it.

## Related reading

| Document | What it answers |
|---|---|
| [architecture.md](architecture.md) | The one Express process, the API surface, the built pages and the Integrations behind their seams. |
| [workflows.md](workflows.md) | What a booking, a reminder and a calendar write do across the database and the providers — the side effects the API's responses do not show. |
| [deployment.md](deployment.md) | The runbook: build, environment, startup, healthcheck and rollback. |
