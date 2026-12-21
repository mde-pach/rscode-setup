// Which formatter a Python project uses, from its own setup. No editor code here: `detect(folder)` only
// reads files. (formatly does this for JS/TS; nothing existing does it for Python, researched 2026-12-21.)
//
// A tool counts when the project configures it: a file of its own, or its section in a shared file. Failing that, when
// the project declares it as a dependency. What is merely installed doesn't count: other packages bring formatters in.
const fs = require('fs');
const path = require('path');

// Ruff counts with a `format` section of its own: [tool.ruff] alone often means linting, next to Black.
const FORMATTERS = {
  ruff: { toml: ['pyproject.toml#tool.ruff.format', 'ruff.toml#format', '.ruff.toml#format'] },
  black: { toml: ['pyproject.toml#tool.black'] },
  yapf: { files: ['.style.yapf'], toml: ['pyproject.toml#tool.yapf'], ini: ['setup.cfg#yapf'] },
  autopep8: { files: ['.pep8'], toml: ['pyproject.toml#tool.autopep8'], ini: ['setup.cfg#pep8', 'tox.ini#pep8'] },
};

function read(folder, name) {
  try { return fs.readFileSync(path.join(folder, name), 'utf8'); } catch { return null; }
}

function toml(folder, name) {
  try { return Bun.TOML.parse(read(folder, name) || ''); } catch { return {}; } // being edited: no answer rather than an error
}

const at = (data, keys) => keys.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), data);

/** The signal that configures the tool, as shown to the user ("pyproject.toml [tool.black]"), or null. */
function configured(folder, { files = [], toml: keys = [], ini = [] }) {
  for (const name of files) if (fs.existsSync(path.join(folder, name))) return name;
  for (const signal of keys) {
    const [name, key] = signal.split('#');
    if (at(toml(folder, name), key) !== undefined) return `${name} [${key}]`;
  }
  for (const signal of ini) {
    const [name, section] = signal.split('#');
    if ((read(folder, name) || '').split('\n').some(line => line.trim() === `[${section}]`)) return `${name} [${section}]`;
  }
  return null;
}

/** Names of the packages the project declares, by the file that declares them. */
function dependencies(folder) {
  const found = {};
  const add = (file, entries) => {
    for (const entry of entries) {
      const name = typeof entry === 'string' && entry.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/)?.[1];
      if (name) found[name.toLowerCase()] ??= file;
    }
  };
  const lists = tables => Object.values(tables || {}).filter(Array.isArray).flat();
  const { project = {}, 'dependency-groups': groups, tool = {} } = toml(folder, 'pyproject.toml');
  add('pyproject.toml', [...(project.dependencies || []), ...lists(project['optional-dependencies']), ...lists(groups),
    ...(tool.uv?.['dev-dependencies'] || []), ...lists(tool.pdm?.['dev-dependencies']),
    ...Object.values(tool.hatch?.envs || {}).flatMap(env => env.dependencies || [])]);
  const poetry = tool.poetry || {};
  add('pyproject.toml', [poetry, { dependencies: poetry['dev-dependencies'] }, ...Object.values(poetry.group || {})].flatMap(t => Object.keys(t.dependencies || {})));
  const pipfile = toml(folder, 'Pipfile');
  add('Pipfile', [...Object.keys(pipfile.packages || {}), ...Object.keys(pipfile['dev-packages'] || {})]);
  let names = [];
  try { names = fs.readdirSync(folder).filter(name => /^(dev-|test-)?requirements.*\.(txt|in)$/.test(name)); } catch { /* unreadable */ }
  for (const name of names) add(name, read(folder, name).split('\n'));
  return found;
}

/** The project's formatters as [{ name, source }]: more than one when it configures several, which can't all run. */
function detect(folder) {
  const own = Object.entries(FORMATTERS).map(([name, signals]) => ({ name, source: configured(folder, signals) })).filter(f => f.source);
  if (own.length) return own;
  const declared = dependencies(folder);
  const among = names => names.filter(name => declared[name]).map(name => ({ name, source: declared[name] }));
  const formatters = among(['black', 'yapf', 'autopep8']);
  return formatters.length ? formatters : among(['ruff']); // next to another formatter, Ruff is the linter
}

module.exports = { detect };
