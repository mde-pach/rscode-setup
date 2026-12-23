// direnv remembers an allowed .envrc by its path, with the drive as Windows writes it (`C:`), and looks it up under the
// folder it is started in. The editor names that one `c:`, so nothing the user allows would ever count.
// FIXME(docs/rscode-issues.md #E9): direnv is started in `C:` here.
const path = require('path');

const DRIVE = /^[a-z]:/;

exports.register = (ctx, platform = process.platform) => {
  if (platform !== 'win32') return;
  const { prototype } = require('child_process').ChildProcess;
  const { spawn: original } = prototype;
  function spawn(options) {
    const direnv = path.win32.basename(options?.file ?? '', '.exe') === 'direnv';
    if (direnv && DRIVE.test(options.cwd)) options.cwd = options.cwd[0].toUpperCase() + options.cwd.slice(1);
    return original.call(this, options);
  }
  prototype.spawn = spawn;
  ctx.subscriptions.push({ dispose() { if (prototype.spawn === spawn) prototype.spawn = original; } });
};
