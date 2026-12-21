// Preloaded into rscode's extension host by the tests (BUN_OPTIONS=--preload): records each notification an
// extension shows. rscode doesn't log them, and its notification toasts are not in the macOS accessibility tree,
// so this is the one place they can be seen: every one goes out as a `$showMessage` request on the socket to rscode.
// Appends the time, the host's pid and the raw request (printable characters only) to $RSCODE_TEST_NOTIFICATIONS; it changes nothing it sends.
const fs = require('node:fs');
const net = require('node:net');

const out = process.env.RSCODE_TEST_NOTIFICATIONS;
if (out) {
  const write = net.Socket.prototype.write;
  net.Socket.prototype.write = function (chunk, ...rest) {
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const at = bytes.indexOf('$showMessage');
      if (at >= 0) {
        fs.appendFileSync(out, `${new Date().toISOString()} ${process.pid} ${bytes.subarray(at, at + 4000).toString('utf8').replace(/[^\x20-\x7e]+/g, ' ')}\n`);
      }
    } catch {
      // Never break the host's connection over a test hook.
    }
    return write.call(this, chunk, ...rest);
  };
}
