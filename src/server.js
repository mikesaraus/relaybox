import http from 'node:http';
import { isS3Request } from './s3/sigv4.js';
import { handleS3 } from './s3/router.js';
import { handleWeb, createWebState } from './web/api.js';
import { hostAllowed, hostName } from './web/security.js';
import { createCors } from './s3/cors.js';

/** One HTTP server: SigV4-signed requests go to the S3 API, everything else to the web UI. */
export function createServer({ config, storage, backup = null, log = console }) {
  const cors = createCors(config.corsOrigins);
  const web = createWebState({ config, storage });
  const server = http.createServer(async (req, res) => {
    closeIfBodyUnread(req, res);
    try {
      const path = (req.url || '/').split('?')[0];
      if (cors.isPreflight(req, path)) return cors.preflight(req, res);
      if (isS3Request(req)) {
        // No Host check: a signature covers the Host header, so another website's name cannot be used.
        cors.decorate(req, res);
        await handleS3(req, res, { config, storage, log });
      } else if (!hostAllowed(req.headers.host, config.allowedHosts)) {
        const name = hostName(req.headers.host);
        res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
          .end(`Relay Box does not answer to "${name}". If that is this server's name, add it to ALLOWED_HOSTS in .env and restart Relay Box.\n`);
      } else await handleWeb(req, res, { config, storage, log, web, backup });
    } catch (err) {
      log.error?.('Unhandled request error:', err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' }).end('Internal error');
      else res.destroy();
    }
  });
  // Uploads of many gigabytes can take far longer than Node's default 5-minute request timeout, so there is
  // no overall limit. Bodies read before the sender is signed in have their own deadline (see body.js);
  // S3 bodies are only read once the signature is checked.
  server.requestTimeout = 0;
  server.headersTimeout = 20_000;
  return server;
}

/**
 * A response sent before the request body was fully read (a refused upload, a too-large body) must close
 * the connection. Otherwise a client that stops sending the rest of the body and reuses the connection has
 * its next request read as leftover body: that request is never answered.
 * The close lingers (as nginx does): keep reading and discarding what the client is still sending for a
 * moment, so it receives our error response instead of a "broken pipe" when we hang up mid-upload.
 */
const LINGER_MS = 2000;
function closeIfBodyUnread(req, res) {
  const hasBody = Number(req.headers['content-length']) > 0 || 'transfer-encoding' in req.headers;
  if (!hasBody) return;
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    if (!req.complete && !this.headersSent) {
      this.setHeader('Connection', 'close');
      lingerOnClose(req.socket);
    }
    return writeHead.apply(this, args);
  };
}

function lingerOnClose(socket) {
  if (!socket || socket.lingering) return;
  socket.lingering = true;
  // Node calls destroySoon() once a "Connection: close" response is sent; replace the immediate destroy.
  socket.destroySoon = function () {
    if (this.writable) this.end(); // our FIN goes out after the response
    this.resume(); // the remaining request body is read and dropped
    const timer = setTimeout(() => this.destroy(), LINGER_MS).unref();
    this.once('end', () => this.destroy()); // the client finished and closed its side
    this.once('close', () => clearTimeout(timer));
  };
}
