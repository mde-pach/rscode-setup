// A Python project opened without an environment gets one: created with the project's own tool and the Python the
// project pins, then selected. No package is installed: that stays the user's call (`uv sync`, `pdm install`...).
//
// Glue because nothing existing does it (researched 2026-12-21): the Python extension's create prompt only fires for
// requirements files on run/debug, python-envs' Quick Create installs the project and ignores its pin, and rscode has
// no folder-open tasks. So the logic here is only the tool table below; each tool picks the Python itself:
// - uv (also for projects that use no tool): `uv venv` reads .python-version and requires-python, downloads a missing
//   Python, and installs nothing.
// - pdm: `pdm venv create` reads the same pins and installs nothing.
// - poetry: `poetry env use <.python-version>` (or `poetry env activate` without one). POETRY_VIRTUALENVS_USE_POETRY_PYTHON
//   stops poetry from asking the `python` on PATH first, which fails under pyenv when .python-version names a version
//   pyenv doesn't have (measured).
// - pipenv: `pipenv --python <[requires] python_version or .python-version>`, as `uv python find` finds it.
// - hatch, conda (environment.yml) and pixi create an environment only together with its packages: a message instead.
// Only in trusted workspaces, only when the active interpreter is a global one (not an environment).

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Files that make a folder a Python project.
const PROJECT_FILES = ['pyproject.toml', 'Pipfile', 'requirements.txt', 'setup.py', 'setup.cfg', 'environment.yml', 'environment.yaml', 'pixi.toml', 'hatch.toml'];

// An environment's interpreter, in the environment's folder.
const PYTHON = path.join(...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));

function read(dir, name) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; }
}

function toml(text) {
  try { return text ? Bun.TOML.parse(text) : {}; } catch { return {}; }
}

/** The project's tool, from its standard signals: lock files first, then the tool's own config. */
function detect(dir) {
  const has = name => fs.existsSync(path.join(dir, name));
  const pyproject = toml(read(dir, 'pyproject.toml'));
  const tool = pyproject.tool || {};
  const backend = pyproject['build-system']?.['build-backend'] || '';
  if (has('pixi.lock') || has('pixi.toml') || tool.pixi) return 'pixi';
  if (has('environment.yml') || has('environment.yaml')) return 'conda';
  if (has('uv.lock')) return 'uv';
  if (has('pdm.lock')) return 'pdm';
  if (has('poetry.lock')) return 'poetry';
  if (has('Pipfile') || has('Pipfile.lock')) return 'pipenv';
  if (has('hatch.toml') || tool.hatch?.envs) return 'hatch';
  if (tool.uv) return 'uv';
  if (tool.pdm) return 'pdm';
  if (tool.poetry || backend.startsWith('poetry.')) return 'poetry';
  return 'uv';
}

function pin(dir) {
  return (read(dir, '.python-version') || '').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#')) || null;
}

function run(cmd, args, cwd, env = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => resolve({ code: -1, out, err: String(e) }));
    child.on('close', code => resolve({ code, out, err }));
  });
}

const POETRY_ENV = { POETRY_VIRTUALENVS_USE_POETRY_PYTHON: 'true' };

/** Creates the environment; returns its interpreter, or throws with the tool's output. */
async function create(tool, dir) {
  const must = async (cmd, args, env) => {
    const r = await run(cmd, args, dir, env);
    if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.err || r.out).trim().split('\n').slice(-3).join(' ')}`);
    return r.out.trim();
  };
  const local = path.join(dir, '.venv', PYTHON);
  switch (tool) {
    case 'uv':
      await must('uv', ['venv', '--quiet']);
      return local;
    case 'pdm':
      await must('pdm', ['venv', 'create']);
      return local;
    case 'poetry': {
      const version = pin(dir);
      await must('poetry', version ? ['env', 'use', version] : ['env', 'activate'], POETRY_ENV);
      return must('poetry', ['env', 'info', '--executable'], POETRY_ENV);
    }
    case 'pipenv': {
      const version = toml(read(dir, 'Pipfile')).requires?.python_version || pin(dir);
      // pipenv finds a version on PATH or through pyenv only: uv knows those it installed too.
      const found = await run('uv', ['python', 'find', '--no-project', version || '3'], dir);
      await must('pipenv', ['--python', (found.code === 0 && found.out.trim()) || version || '3']);
      return must('pipenv', ['--py']);
    }
  }
  return null;
}

/** The interpreter of an environment the project already has, whatever made it, or null. The Python extension may not have
 *  found it yet (a slow machine): creating one then would add a second, and pipenv would empty the one that is there. */
async function existing(tool, dir) {
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  const local = ['.venv', ...names.filter(name => name !== '.venv').sort()]
    .find(name => fs.existsSync(path.join(dir, name, 'pyvenv.cfg')) && fs.existsSync(path.join(dir, name, PYTHON)));
  if (local) return path.join(dir, local, PYTHON);
  const ask = { poetry: ['poetry', 'env', 'info', '--executable'], pipenv: ['pipenv', '--py'] }[tool];
  if (!ask) return null;
  const { code, out } = await run(ask[0], ask.slice(1), dir, tool === 'poetry' ? POETRY_ENV : {});
  const python = out.trim();
  return code === 0 && path.isAbsolute(python) && fs.existsSync(path.join(python, '..', '..', 'pyvenv.cfg')) ? python : null;
}

const MANUAL = {
  hatch: '`hatch env create`',
  conda: '`conda env create`',
  pixi: '`pixi install`',
};

async function ensure(folder, api, log) {
  const dir = folder.uri.fsPath;
  if (!PROJECT_FILES.some(name => fs.existsSync(path.join(dir, name)))) return;
  const active = api.environments.getActiveEnvironmentPath(folder.uri);
  const env = active && await api.environments.resolveEnvironment(active);
  // An environment (venv, poetry, pipenv, conda...) is selected: nothing to do.
  if (env?.environment) return;
  const tool = detect(dir);
  if (MANUAL[tool]) {
    vscode.window.showInformationMessage(`devkit: this ${tool} project has no environment. ${tool} creates it with its packages: run ${MANUAL[tool]}, then select it.`);
    return;
  }
  const python = await existing(tool, dir);
  if (python) {
    await api.environments.updateActiveEnvironmentPath(python, folder.uri);
    log(`${folder.name}: selected the existing ${python}`);
    return;
  }
  log(`${folder.name}: no environment (active: ${env?.executable?.uri?.fsPath || 'none'}), creating it with ${tool}`);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `devkit: creating the Python environment with ${tool}` },
    async () => {
      try {
        const python = await create(tool, dir);
        await api.environments.updateActiveEnvironmentPath(python, folder.uri);
        log(`${folder.name}: selected ${python}`);
        vscode.window.setStatusBarMessage(`devkit: created and selected the ${tool} environment`, 8000);
      } catch (err) {
        log(`${folder.name}: ${err.message}`);
        vscode.window.showErrorMessage(`devkit: couldn't create the Python environment: ${err.message}`);
      }
    },
  );
}

exports.run = async log => {
  if (!vscode.workspace.isTrusted) return;
  const folders = vscode.workspace.workspaceFolders || [];
  const python = vscode.extensions.getExtension('ms-python.python');
  if (!python || !folders.some(f => PROJECT_FILES.some(name => fs.existsSync(path.join(f.uri.fsPath, name))))) return;
  const api = python.isActive ? python.exports : await python.activate();
  await api.environments.refreshEnvironments();
  for (const folder of folders) await ensure(folder, api, log);
};
