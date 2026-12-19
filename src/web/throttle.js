// Login throttle. Without it, guesses sent in parallel are not slowed down at all.
//  - Each address may get 5 passwords wrong; after that it must wait 1 s, then 2 s, 4 s… up to 15 minutes
//    between tries. A right password clears its count.
//  - All addresses together may get at most 100 passwords wrong an hour, so guessing from many machines
//    is limited too. While that limit is reached, nobody can sign in (S3 and the drive keep working).
// While an address (or everyone) must wait, even the right password is refused: otherwise the wait would
// not slow down guessing.

const MAX_CLIENTS = 10_000;

export function createLoginThrottle({
  freeFailures = 5, maxDelayMs = 15 * 60_000, globalLimit = 100, globalWindowMs = 3600_000, now = Date.now,
} = {}) {
  const clients = new Map(); // address -> { fails, until, seen }
  let recent = []; // times of wrong passwords, from every address, within globalWindowMs

  const prune = (t) => {
    recent = recent.filter((x) => x > t - globalWindowMs);
    if (clients.size > MAX_CLIENTS) {
      for (const [k, v] of clients) if (v.until <= t && v.seen < t - maxDelayMs) clients.delete(k);
      // Still too many (addresses made up to fill memory): forget the oldest.
      for (const k of clients.keys()) { if (clients.size <= MAX_CLIENTS) break; clients.delete(k); }
    }
  };

  return {
    /** Milliseconds this address must still wait before it may try a password; 0 when it may try now. */
    wait(client) {
      const t = now();
      prune(t);
      const own = Math.max(0, (clients.get(client)?.until ?? 0) - t);
      const all = recent.length >= globalLimit ? recent[0] + globalWindowMs - t : 0;
      return Math.max(own, all);
    },
    failed(client) {
      const t = now();
      recent.push(t);
      const c = clients.get(client) || { fails: 0, until: 0, seen: t };
      clients.delete(client); // re-insert, so Map order stays oldest-first
      c.fails += 1;
      c.seen = t;
      if (c.fails >= freeFailures) c.until = t + Math.min(1000 * 2 ** (c.fails - freeFailures), maxDelayMs);
      clients.set(client, c);
    },
    succeeded(client) { clients.delete(client); },
  };
}
