import { Errors } from './errors.js';

/**
 * Read a small request body, refusing (without buffering) anything over max bytes.
 * On refusal the stream is paused, not destroyed: destroying a request resets the connection before the
 * error response reaches the client. The server drains or closes it after responding (see server.js).
 * timeoutMs: give up (RequestTimeout) when the whole body has not arrived by then. Bodies read before the
 * sender is signed in need it, or anyone could hold connections open forever by sending a byte at a time.
 */
export async function readLimited(stream, max, declaredLength, { timeoutMs = 0 } = {}) {
  if (declaredLength !== undefined && Number(declaredLength) > max) throw Errors.EntityTooLarge('Request body is too large.');
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      stream.pause();
      finish(Errors.RequestTimeout());
    }, timeoutMs) : null;
    const finish = (err, value) => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > max) {
        stream.pause();
        finish(Errors.EntityTooLarge('Request body is too large.'));
        return;
      }
      parts.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(parts, total));
    const onError = (err) => finish(err);
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}
