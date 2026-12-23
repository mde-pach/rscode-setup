// Extensions look for the project's own copy of their tool with `require.resolve(name, { paths: [folder] })`, and use their
// bundled one, or none, when that throws. FIXME(docs/rscode-issues.md #21): in rscode it doesn't throw for a package the
// project doesn't have: Bun downloads it from npm, and the extension runs that. Here such a lookup throws, as in VS Code.
const Module = require('module');
const fs = require('fs');
const path = require('path');

/** The package a bare name belongs to: `a` of `a/b.js`, `@a/b` of `@a/b/c.js`; null for a path or a built-in. */
function packageOf(request) {
  if (/^(\.{0,2}[\\/]|\.{1,2}$|[a-z]:|#|[a-z]+:)/i.test(request) || Module.isBuiltin(request)) return null;
  return request.split('/').slice(0, request.startsWith('@') ? 2 : 1).join('/');
}

/** Is it in a `node_modules` of the folder, or of one above? */
function installed(name, folder) {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', name))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

exports.register = ctx => {
  const original = Module._resolveFilename;
  function resolve(request, parent, isMain, options) {
    const name = options?.paths && !process.versions.pnp && typeof request === 'string' ? packageOf(request) : null;
    if (name && !options.paths.some(folder => installed(name, folder))) {
      throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND', requireStack: [] });
    }
    return original.apply(this, arguments);
  }
  Module._resolveFilename = resolve;
  ctx.subscriptions.push({ dispose() { if (Module._resolveFilename === resolve) Module._resolveFilename = original; } });
};
