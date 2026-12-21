// Runs devkit's formatter detection and its question outside the editor, for tests/test_formatters.py:
// `bun formatters.js <folder> <user and project settings, JSON> <answers, JSON>` prints what was asked and written.
const { mock } = require('bun:test');
// As in rscode's extension host, which hides this global (docs/rscode-issues.md #14).
Object.defineProperty(globalThis, 'navigator', { get: () => undefined, configurable: true });
const [folder, settings, answers] = process.argv.slice(2).map((arg, i) => (i ? JSON.parse(arg) : arg));
const languages = ['javascript', 'typescript', 'json', 'css', 'markdown', 'yaml', 'python'];
const asked = [];
const buttons = [];
const written = {};
const stored = {};
const answer = async (message, ...items) => { asked.push(message); buttons.push(items); return items[answers.shift()]; };
mock.module('vscode', () => ({
  ConfigurationTarget: { WorkspaceFolder: 3 },
  languages: { getLanguages: async () => languages },
  window: { showInformationMessage: answer, showWarningMessage: answer },
  workspace: {
    getConfiguration: (_, { languageId }) => ({
      inspect: () => ({ globalLanguageValue: settings.user[languageId], workspaceFolderLanguageValue: settings.project[languageId] }),
      update: async (_key, value) => { written[languageId] = value; },
    }),
  },
}));
const formatters = require('../extension/src/formatters');
const ctx = { workspaceState: { get: (key, fallback) => stored[key] ?? fallback, update: async (key, value) => { stored[key] = value; } } };
const root = { name: 'project', uri: { fsPath: folder } };
(async () => {
  const open = async () => formatters.propose(root, await formatters.differing(root), ctx, () => {});
  const changed = await open();
  const first = asked.length;
  await open(); // the folder opened again
  console.log(JSON.stringify({ asked: asked.slice(0, first), askedAgain: asked.slice(first), written, changed, buttons: buttons.slice(0, first) }));
})();
