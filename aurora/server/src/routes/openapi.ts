// The API describes itself: the authored OpenAPI document and the interactive reference page, both
// served by this process and both public.
//
// They are files, not templates, and they are read once at import. That is deliberate: the server is
// the only host (there is no separate static site), a missing or unreadable document is a defect in
// the build rather than a request-time condition, and failing at import makes it a boot failure that
// names the file instead of a 500 that hides it. Nothing here reads a database or a secret, so the
// two artifacts are reachable before anyone logs in — which is the point of serving them.
//
// Mounted under /api by app.ts, before the catch-all 404, so the paths are:
//
//   GET /api/openapi.json   the document, byte for byte what is committed
//   GET /api/docs           the reference page, which reads the document above
//
// Both paths are themselves described in the document, so the conformance test sees them as part of
// the API rather than as an exemption from it.
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';

/** Where the committed artifacts live: aurora/server/openapi, next to src and test. */
export const openapiDirectory = path.resolve(import.meta.dirname, '../../openapi');
export const documentPath = path.join(openapiDirectory, 'openapi.json');
export const referencePath = path.join(openapiDirectory, 'reference.html');

const document = fs.readFileSync(documentPath, 'utf8');
const reference = fs.readFileSync(referencePath, 'utf8');

const router = Router();

router.get('/openapi.json', (_req, res) => {
  res.type('application/json').send(document);
});

router.get('/docs', (_req, res) => {
  res.type('html').send(reference);
});

export default router;
