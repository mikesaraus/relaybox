// Finds the names a web server or tunnel on this machine uses to pass requests on to Relay Box, so the
// installers can add them to ALLOWED_HOSTS: node scripts/find-proxy-hosts.js PORT prints one name per line.
// Looks at Caddy (its running config, else its Caddyfile; also Caddy in Docker), nginx (also in Docker),
// Apache and Cloudflare Tunnel. It only reads their settings: the programs it runs are caddy, nginx and docker
// from the command path, never one named in a config file or by another process.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostAllowed } from '../src/web/security.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** A name worth adding to ALLOWED_HOSTS: lower-case, no scheme, port or path; null for wildcards, IPs and the like. */
export function cleanHost(raw) {
  let h = String(raw ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '').replace(/^[a-z]+:\/\//, '');
  h = h.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (h.startsWith('.')) h = h.slice(1); // nginx ".example.com": example.com and its subdomains
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h)) return null; // wildcards, regexes, variables, "_"
  if (hostAllowed(h, [])) return null; // IP addresses, localhost and *.ts.net work anyway
  return h;
}

/** Addresses that mean "this machine": loopback, every interface address (Docker's bridge too) and the host name. */
export function localAddresses() {
  const set = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::', 'host.docker.internal', hostname().toLowerCase()]);
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) set.add(a.address.toLowerCase().replace(/%.*$/, ''));
  return set;
}

/**
 * isTarget(address): whether an upstream address (localhost:8080, [::1]:8080, :8080, http://127.0.0.1:8080/x)
 * points at Relay Box: the given port on one of the given local addresses.
 */
export function makeTarget(port, local = localAddresses()) {
  const want = String(port);
  return (address) => {
    let s = String(address ?? '').trim().toLowerCase();
    let host;
    let p;
    const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/.exec(s);
    if (url) {
      s = url[2].replace(/^.*@/, '');
      p = { http: '80', https: '443', ws: '80', wss: '443' }[url[1]];
    }
    const m = /^(?:\[([^\]]*)\]|([^:[\]]*))(?::(\d+))?$/.exec(s);
    if (!m) return false;
    host = m[1] ?? m[2];
    p = m[3] ?? p;
    return p === want && (host === '' || local.has(host) || /^127\./.test(host));
  };
}

/** Caddy's JSON config (from its admin API or caddy adapt): the host matchers of routes that proxy to Relay Box. */
export function hostsFromCaddy(config, isTarget) {
  const out = [];
  const walk = (node, hosts) => {
    if (Array.isArray(node)) { for (const n of node) walk(n, hosts); return; }
    if (!node || typeof node !== 'object') return;
    let here = hosts;
    if (Array.isArray(node.match)) {
      const found = node.match.flatMap((m) => (Array.isArray(m?.host) ? m.host : []));
      if (found.length) here = found;
    }
    if (node.handler === 'reverse_proxy' && (node.upstreams ?? []).some((u) => isTarget(u?.dial))) out.push(...here);
    for (const [key, value] of Object.entries(node)) if (key !== 'match' && value && typeof value === 'object') walk(value, here);
  };
  walk(config, []);
  return out;
}

// nginx config as a tree of { name, args, children } directives.
function nginxTree(text) {
  const root = [];
  const stack = [root];
  let current = null;
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|#[^\n]*|([{};])|([^\s{};"'#][^\s{};]*)/g;
  for (const m of text.matchAll(re)) {
    const [, dq, sq, punct, word] = m;
    if (dq === undefined && sq === undefined && punct === undefined && word === undefined) continue; // comment
    if (punct === ';') { current = null; continue; }
    if (punct === '{') {
      const d = current ?? { name: '', args: [] };
      if (!current) stack.at(-1).push(d);
      d.children = [];
      stack.push(d.children);
      current = null;
      continue;
    }
    if (punct === '}') { if (stack.length > 1) stack.pop(); current = null; continue; }
    const value = dq ?? sq ?? word;
    if (current) current.args.push(value);
    else { current = { name: value, args: [] }; stack.at(-1).push(current); }
  }
  return root;
}

function* allDirectives(list) {
  for (const d of list) { yield d; if (d.children) yield* allDirectives(d.children); }
}

/** nginx -T output: the server_name of every server block with a proxy_pass to Relay Box (directly or via an upstream). */
export function hostsFromNginx(text, isTarget) {
  const tree = nginxTree(text);
  const upstreams = new Set();
  for (const d of allDirectives(tree)) {
    if (d.name === 'upstream' && d.children?.some((s) => s.name === 'server' && isTarget(s.args[0]))) upstreams.add(d.args[0]);
  }
  const passes = (url) => {
    const name = /^[a-z]+:\/\/([^/:]+)\/?$/i.exec(url ?? '')?.[1];
    return isTarget(url) || (name !== undefined && upstreams.has(name));
  };
  const out = [];
  for (const d of allDirectives(tree)) {
    if (d.name !== 'server' || !d.children) continue;
    if (![...allDirectives(d.children)].some((x) => x.name === 'proxy_pass' && passes(x.args[0]))) continue;
    for (const x of d.children) if (x.name === 'server_name') out.push(...x.args);
  }
  return out;
}

/** Apache config: ServerName and ServerAlias of every VirtualHost with a ProxyPass to Relay Box. */
export function hostsFromApache(text, isTarget) {
  const out = [];
  const clean = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  for (const [, body] of clean.matchAll(/<VirtualHost\b[^>]*>([\s\S]*?)<\/VirtualHost>/gi)) {
    const proxied = [...body.matchAll(/^\s*ProxyPass(?:Match)?\s+(.+)$/gmi)]
      .some(([, args]) => args.split(/\s+/).some((a) => a.includes('://') && isTarget(a.replace(/^["']|["']$/g, ''))));
    if (!proxied) continue;
    for (const [, names] of body.matchAll(/^\s*Server(?:Name|Alias)\s+(.+)$/gmi)) out.push(...names.trim().split(/\s+/));
  }
  return out;
}

/** Cloudflare Tunnel config.yml: the hostname of every ingress rule whose service is Relay Box. */
export function hostsFromCloudflared(text, isTarget) {
  const out = [];
  let name = null;
  for (const line of text.split('\n')) {
    const item = /^\s*-\s/.test(line);
    const host = /^\s*(?:-\s+)?hostname:\s*["']?([^"'\s#]+)/.exec(line);
    const service = /^\s*(?:-\s+)?service:\s*["']?([^"'\s#]+)/.exec(line);
    if (item) name = null;
    if (host) name = host[1];
    if (service && name && isTarget(service[1])) out.push(name);
  }
  return out;
}

// ----- Gathering the configs. Every source is optional: what is missing or fails is skipped.

function run(cmd, args) {
  try {
    // cwd: this folder, so Windows does not pick up a program of the same name from wherever the installer runs.
    return execFileSync(cmd, args, { cwd: HERE, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 32 << 20 });
  } catch (err) {
    return typeof err.stdout === 'string' && err.stdout.trim() ? err.stdout : null; // nginx -T prints the config even with warnings
  }
}

const read = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const json = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
const filesIn = (dir, re = /./) => { try { return readdirSync(dir).filter((f) => re.test(f)).map((f) => join(dir, f)); } catch { return []; } };

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return res.ok ? json(await res.text()) : null;
  } catch { return null; }
}

// Linux: the --config file of running caddy and cloudflared processes (a Caddyfile in their folder otherwise).
function processConfigs(program) {
  const out = [];
  for (const pid of filesIn('/proc', /^\d+$/).map((p) => p.slice(6))) {
    const argv = (read(`/proc/${pid}/cmdline`) ?? '').split('\0').filter(Boolean);
    if (!argv.length || argv[0].split('/').pop() !== program) continue;
    let cwd = '/';
    try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch { /* gone */ }
    const i = argv.findIndex((a) => a === '--config' || a.startsWith('--config='));
    const file = i < 0 ? (program === 'caddy' && argv[1] === 'run' ? 'Caddyfile' : null)
      : argv[i].includes('=') ? argv[i].slice(9) : argv[i + 1];
    if (file) out.push(isAbsolute(file) ? file : resolve(cwd, file));
  }
  return out;
}

function caddyAdapt(file, exec = (args) => run('caddy', args)) {
  if (/\.json$/i.test(file)) return json(read(file));
  return json(exec(['adapt', '--config', file, '--adapter', 'caddyfile']));
}

function homes() {
  const list = [process.env.HOME, process.env.USERPROFILE, '/root', ...filesIn('/home')];
  if (process.env.SystemRoot) list.push(join(process.env.SystemRoot, 'System32', 'config', 'systemprofile'));
  return [...new Set(list.filter(Boolean))];
}

/** All names found for Relay Box on `port`, sorted. */
export async function findProxyHosts(port, { isTarget = makeTarget(port) } = {}) {
  const found = [];
  const add = (list) => found.push(...list);

  // Caddy: the config it is running now (admin API), and its Caddyfiles (also when it is stopped).
  for (const url of ['http://127.0.0.1:2019/config/', 'http://[::1]:2019/config/']) {
    const config = await getJson(url);
    if (config) { add(hostsFromCaddy(config, isTarget)); break; }
  }
  const caddyfiles = ['/etc/caddy/Caddyfile', '/usr/local/etc/caddy/Caddyfile', '/opt/homebrew/etc/Caddyfile', ...processConfigs('caddy')];
  for (const file of new Set(caddyfiles)) if (existsSync(file)) add(hostsFromCaddy(caddyAdapt(file), isTarget));

  // nginx: its whole config, includes resolved.
  const nginx = run('nginx', ['-T']);
  if (nginx) add(hostsFromNginx(nginx, isTarget));

  // Apache: Debian/Ubuntu and Red Hat layouts.
  const apache = ['/etc/apache2/apache2.conf', '/etc/apache2/httpd.conf', '/etc/httpd/conf/httpd.conf',
    ...filesIn('/etc/apache2/sites-enabled'), ...filesIn('/etc/apache2/conf-enabled'), ...filesIn('/etc/httpd/conf.d', /\.conf$/)];
  for (const file of apache) { const text = read(file); if (text) add(hostsFromApache(text, isTarget)); }

  // Cloudflare Tunnel with a local config file (tunnels managed only in the Cloudflare dashboard have none).
  const tunnels = ['/etc/cloudflared/config.yml', '/etc/cloudflared/config.yaml', '/usr/local/etc/cloudflared/config.yml',
    ...homes().flatMap((h) => filesIn(join(h, '.cloudflared'), /\.ya?ml$/)), ...processConfigs('cloudflared')];
  for (const file of new Set(tunnels)) { const text = read(file); if (text) add(hostsFromCloudflared(text, isTarget)); }

  // Caddy or nginx running in Docker on this machine.
  const containers = (run('docker', ['ps', '--format', '{{.ID}}\t{{.Image}}']) ?? '').trim().split('\n').filter(Boolean);
  for (const [id, image] of containers.map((l) => l.split('\t'))) {
    if (/caddy/i.test(image ?? '')) {
      const config = json(run('docker', ['exec', id, 'wget', '-qO-', 'http://127.0.0.1:2019/config/']))
        ?? caddyAdapt('/etc/caddy/Caddyfile', (args) => run('docker', ['exec', id, 'caddy', ...args]));
      if (config) add(hostsFromCaddy(config, isTarget));
    } else if (/nginx/i.test(image ?? '')) {
      const text = run('docker', ['exec', id, 'nginx', '-T']);
      if (text) add(hostsFromNginx(text, isTarget));
    }
  }

  return [...new Set(found.map(cleanHost).filter(Boolean))].sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('Usage: node scripts/find-proxy-hosts.js PORT');
    process.exitCode = 2;
  } else {
    for (const name of await findProxyHosts(port)) console.log(name);
  }
}
