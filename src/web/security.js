// Request checks shared by the web page: which host names it answers to, whether the browser reached it
// over HTTPS, and who is asking (for the login throttle).
import { isIP } from 'node:net';

/** The host name of a Host header, lower-case, without port or IPv6 brackets. */
export function hostName(header) {
  const h = String(header || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined);
  const colon = h.lastIndexOf(':');
  return colon > 0 && h.indexOf(':') === colon ? h.slice(0, colon) : h;
}

/** IP addresses and localhost: names no other website can take over. */
export function isLocalName(name) {
  return isIP(name) !== 0 || name === 'localhost' || name.endsWith('.localhost');
}

/**
 * Whether the web page may answer a request sent to this Host. IP addresses, localhost and Tailscale names
 * (*.ts.net, whose DNS only Tailscale controls) always may, as may the names in allowedHosts
 * (ALLOWED_HOSTS and RELAYBOX_DOMAIN). Other names are refused, so a website cannot point its own name at
 * this server (DNS rebinding) and have the visitor's browser talk to it as that website.
 */
export function hostAllowed(header, allowedHosts = []) {
  if (header === undefined) return true; // HTTP/1.0 without Host: not something a browser sends
  const name = hostName(header);
  if (!name) return false;
  return isLocalName(name) || name.endsWith('.ts.net') || allowedHosts.includes(name);
}

/**
 * Whether the browser reached the page over HTTPS: directly, through a proxy that says so
 * (X-Forwarded-Proto, sent by Caddy), or because SECURE_COOKIES=on says every non-local name is HTTPS.
 */
export function isSecureRequest(req, config = {}) {
  if (config.secureCookies === 'off') return false;
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  return config.secureCookies === 'on' && !isLocalName(hostName(req.headers.host));
}

/** Strict-Transport-Security for pages served over HTTPS on a real host name (browsers ignore it for IPs). */
export function hstsHeaders(req, config) {
  if (!isSecureRequest(req, config) || isLocalName(hostName(req.headers.host))) return {};
  return { 'Strict-Transport-Security': 'max-age=31536000' };
}

/** A proxy in front of Relay Box runs on this machine, in a private network (Docker) or on a tailnet. */
function isTrustedProxy(addr) {
  if (addr === '::1' || /^127\./.test(addr)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(addr)) return true;
  return /^f[cd][0-9a-f]{2}:/i.test(addr);
}

/**
 * The address of whoever sent a request. Behind a proxy on a trusted address, the last X-Forwarded-For
 * entry (the one the proxy added); otherwise the connection's own address.
 */
export function clientAddress(req) {
  const remote = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (isTrustedProxy(remote)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (forwarded.length) return forwarded.at(-1).replace(/^::ffff:/, '');
  }
  return remote || 'unknown';
}
