import { errorDoc } from './xml.js';

// Response headers a browser app may read from S3 answers (ETag is needed to finish multipart uploads).
const EXPOSE = [
  'ETag', 'Content-Length', 'Content-Range', 'Content-Type', 'Content-Disposition', 'Content-Encoding',
  'Accept-Ranges', 'Last-Modified', 'x-amz-request-id', 'x-amz-version-id', 'x-amz-delete-marker',
].join(', ');
const METHODS = 'GET, HEAD, PUT, POST, DELETE';

/**
 * CORS for the S3 API only, so web pages on the listed websites can upload and read with presigned links.
 * Every request still needs a valid signature: CORS only lets the browser show the answer to the page.
 * The Relay Box web interface (/api/*) is never included.
 */
export function createCors(origins = []) {
  const any = origins.includes('*');
  const allowed = new Set(origins.filter((o) => o !== '*'));
  const allowFor = (origin) => {
    if (!origin || !origins.length) return null;
    if (any) return '*';
    try { return allowed.has(new URL(origin).origin) ? origin : null; } catch { return null; }
  };

  return {
    isPreflight: (req, path) => req.method === 'OPTIONS' && Boolean(req.headers['access-control-request-method'])
      && !path.startsWith('/api/'),

    preflight(req, res) {
      res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
      const allow = allowFor(req.headers.origin);
      if (!allow) {
        const body = errorDoc('AccessForbidden', 'CORSResponse: This website is not allowed. Add it to CORS_ORIGINS in Relay Box\'s .env.', '', '');
        res.writeHead(403, { 'Content-Type': 'application/xml' }).end(body);
        return;
      }
      const headers = { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Methods': METHODS, 'Access-Control-Max-Age': '3600' };
      // Echo what the browser asks to send (the SDK's x-amz-* and content-type headers), minus anything malformed.
      const asked = String(req.headers['access-control-request-headers'] || '').replace(/[^A-Za-z0-9_\-, ]/g, '');
      if (asked) headers['Access-Control-Allow-Headers'] = asked;
      res.writeHead(204, headers).end();
    },

    decorate(req, res) {
      if (!origins.length) return;
      res.setHeader('Vary', 'Origin');
      const allow = allowFor(req.headers.origin);
      if (!allow) return;
      res.setHeader('Access-Control-Allow-Origin', allow);
      res.setHeader('Access-Control-Expose-Headers', EXPOSE);
    },
  };
}
