// The local models' item in the status bar. Pointing at it opens a card: what runs, start and stop, and which model each
// feature uses. A click opens the same actions as a menu, as an extension can't open a card of its own on a click.
const fs = require('fs');
const vscode = require('vscode');
const browse = require('./browse');
const { cacheFolder, downloaded, gb, models } = require('./server');

// Not a local model: Claude Code's own "Fix with Claude Code", offered where a feature can hand its work over.
const CLAUDE = 'claude';

// feature -> its setting, and what a model must be able to do for it
const USES = {
  completion: { label: 'Tab completion', section: 'devkit.completion', needs: 'infill' },
  fix: { label: 'Fix an error', section: 'devkit.fix', needs: 'infill' },
  fixTest: { label: 'Fix a failing test', section: 'devkit.fixTest', needs: 'tools', claude: true },
};

const candidates = use => [...Object.keys(models()).filter(id => models()[id].can.includes(USES[use].needs)), ...(USES[use].claude ? [CLAUDE] : [])];
const labelOf = id => (id === CLAUDE ? 'Claude' : models()[id].label);

/** The model a feature uses: the user's choice, or the first one able to do it. */
function modelFor(use) {
  const chosen = vscode.workspace.getConfiguration(USES[use].section).get('model');
  return candidates(use).includes(chosen) ? chosen : candidates(use)[0];
}

class Models {
  constructor(ctx, server, log) {
    this.server = server;
    this.log = log;
    this.busy = false; // a completion is being written
    this.status = vscode.window.createStatusBarItem('devkit.models', vscode.StatusBarAlignment.Right, 100);
    this.status.name = 'Local models';
    this.status.command = 'devkit.models';
    server.onChange = () => this.render();
    const command = (id, run) => vscode.commands.registerCommand(id, (...args) => Promise.resolve(run(...args)).catch(err => {
      log(`${id}: ${err && err.stack || err}`);
      vscode.window.showErrorMessage(`devkit: ${err && err.message || err}`);
    }));
    ctx.subscriptions.push(this.status,
      command('devkit.models', () => this.menu()),
      command('devkit.startModel', id => this.start(id)),
      command('devkit.stopModel', () => server.stop()),
      vscode.commands.registerCommand('devkit._models', () => ({ status: this.status.text, card: this.card().value })), // for the tests
      command('devkit.chooseModel', use => this.choose(use)),
      command('devkit.addModel', () => this.add()),
      command('devkit.deleteModel', () => this.delete()),
      vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('devkit')) this.render(); }));
    this.render();
    this.status.show();
  }

  state(id) {
    if (this.server.model !== id || !this.server.ready) return 'stopped';
    return this.server.up ? 'running' : 'starting';
  }

  render() {
    const active = this.server.ready && this.server.spec;
    const starting = active && !this.server.up;
    this.status.text = active ? `$(${this.busy || starting ? 'loading~spin' : 'sparkle'}) ${active.label}` : '$(sparkle) off';
    this.status.tooltip = this.card();
  }

  card() {
    const card = new vscode.MarkdownString('', true);
    card.isTrusted = { enabledCommands: ['devkit.startModel', 'devkit.stopModel', 'devkit.chooseModel', 'devkit.addModel', 'devkit.deleteModel'] };
    const link = (label, command, ...args) => `[${label}](command:${command}?${encodeURIComponent(JSON.stringify(args))})`;
    const lines = ['**Local models**', '', '| | | |', '|:--|:--|:--|'];
    for (const [id, model] of Object.entries(models())) {
      const state = this.state(id);
      const size = downloaded(model.repo);
      const icon = { running: '$(circle-filled)', starting: '$(loading~spin)', stopped: '$(circle-outline)' }[state];
      const action = state !== 'stopped' ? link('$(debug-stop) Stop', 'devkit.stopModel')
        : link(size ? '$(play) Start' : '$(cloud-download) Download and start', 'devkit.startModel', id);
      lines.push(`| ${icon} ${model.label} | ${state === 'stopped' && !size ? 'not downloaded' : `${state} · ${gb(size)}`} | ${action} |`);
    }
    lines.push('', '---', '', '| | | |', '|:--|:--|:--|');
    for (const [use, { label }] of Object.entries(USES)) {
      lines.push(`| ${label} | ${labelOf(modelFor(use))} | ${link('$(edit) Change', 'devkit.chooseModel', use)} |`);
    }
    lines.push('', '---', '', `${link('$(add) Add a model…', 'devkit.addModel')} &nbsp;&nbsp; ${link('$(trash) Delete a model…', 'devkit.deleteModel')}`);
    card.appendMarkdown(lines.join('\n'));
    return card;
  }

  async start(id) {
    const { server, idleMinutes } = this.limits();
    await this.server.ensure(id, server, idleMinutes);
  }

  limits() {
    const c = vscode.workspace.getConfiguration('devkit.completion');
    return { server: c.get('server', ''), idleMinutes: c.get('idleMinutes', 15) };
  }

  async choose(use) {
    const current = modelFor(use);
    const detail = id => {
      if (id === CLAUDE) return 'opens Claude Code with the failure; uses your Claude account';
      const size = downloaded(models()[id].repo);
      return size ? `${gb(size)} on disk` : 'not downloaded yet';
    };
    const items = candidates(use).map(id => ({ id, label: labelOf(id), description: id === current ? 'in use' : '', detail: detail(id) }));
    const picked = await vscode.window.showQuickPick(items, { title: `Model for: ${USES[use].label}` });
    if (picked && picked.id !== current) await vscode.workspace.getConfiguration(USES[use].section).update('model', picked.id, vscode.ConfigurationTarget.Global);
  }

  async add() {
    const added = await browse.add(this.server, this.limits());
    if (!added) return;
    const { id, ...model } = added;
    const uses = Object.values(USES).filter(u => model.can.includes(u.needs)).map(u => u.label);
    if (!uses.length) {
      this.server.stop();
      vscode.window.showWarningMessage(`devkit: ${model.label} can neither complete code nor call tools here, so no feature can use it. It is still on disk: ${gb(downloaded(model.repo))}.`);
      return;
    }
    const config = vscode.workspace.getConfiguration('devkit');
    await config.update('models', { ...config.inspect('models').globalValue, [id]: model }, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`devkit: ${model.label} added. It can be used for: ${uses.join(', ')}.`);
  }

  async delete() {
    const items = Object.entries(models()).filter(([, m]) => downloaded(m.repo)).map(([id, m]) => ({ id, label: m.label, description: gb(downloaded(m.repo)) }));
    const picked = await vscode.window.showQuickPick(items, { title: 'Delete which model from this computer?' });
    if (!picked) return;
    const { repo } = models()[picked.id];
    const shared = Object.values(models()).filter(m => cacheFolder(m.repo) === cacheFolder(repo));
    const detail = `Frees ${picked.description}. Other programs that use the Hugging Face cache lose it too.${shared.length > 1 ? ` Also deletes: ${shared.map(m => m.label).join(', ')}.` : ''}`;
    if (await vscode.window.showWarningMessage(`Delete ${picked.label}?`, { modal: true, detail }, 'Delete') !== 'Delete') return;
    if (this.server.ready && shared.some(m => m === models()[this.server.model] || m.label === models()[this.server.model]?.label)) this.server.stop();
    await fs.promises.rm(cacheFolder(repo), { recursive: true, force: true });
    const config = vscode.workspace.getConfiguration('devkit');
    const kept = Object.entries(config.inspect('models').globalValue || {}).filter(([, m]) => cacheFolder(m.repo) !== cacheFolder(repo));
    await config.update('models', kept.length ? Object.fromEntries(kept) : undefined, vscode.ConfigurationTarget.Global);
    this.render();
  }

  async menu() {
    const items = Object.entries(models()).map(([id, model]) => {
      const on = this.state(id) !== 'stopped';
      return { label: `$(${on ? 'debug-stop' : 'play'}) ${on ? 'Stop' : 'Start'} ${model.label}`, run: () => (on ? this.server.stop() : this.start(id)) };
    });
    items.push({ label: 'Used for', kind: vscode.QuickPickItemKind.Separator });
    for (const [use, { label }] of Object.entries(USES)) items.push({ label: `$(edit) ${label}`, description: labelOf(modelFor(use)), run: () => this.choose(use) });
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: '$(add) Add a model…', run: () => this.add() }, { label: '$(trash) Delete a model…', run: () => this.delete() });
    const picked = await vscode.window.showQuickPick(items, { title: 'Local models' });
    await picked?.run();
  }
}

module.exports = { CLAUDE, Models, modelFor };
