// Starts with the window (activation on `*`), before the extensions it corrects, and only does what must be done by then.
// devkit itself starts once the window is up: it asks questions and may reload the window.
// `*` comes too late when a file is open as the window starts: `onLanguage` is sent before it. So package.json also names
// those extensions' languages; for one event, rscode starts extensions in alphabetical order: hence the id, a-devkit.early.
const vscode = require('vscode');
const { register } = require('./testingfix');
const observer = require('./observer');
const pytestwhere = require('./pytestwhere');
const lazytests = require('./lazytests');
const runlenses = require('./runlenses');
const explorerselection = require('./explorerselection');
const statusitems = require('./statusitems');
const toggles = require('./toggles');
const resources = require('./resources');
const fixturehover = require('./fixturehover');
const typeerrors = require('./typeerrors');
const manifests = require('./manifests');
const ownpackages = require('./ownpackages');
const drivecase = require('./drivecase');

exports.activate = ctx => {
  const log = message => console.error(`devkit-early: ${message}`);
  ownpackages.register(ctx);
  drivecase.register(ctx);
  register(ctx, vscode, log);
  lazytests.register(ctx, vscode);
  runlenses.register(ctx, vscode);
  explorerselection.register(ctx, vscode);
  statusitems.register(vscode);
  const switches = toggles.register(ctx, vscode);
  const usage = resources.register(ctx, vscode);
  fixturehover.register(ctx, vscode);
  pytestwhere.register(ctx, vscode, log);
  typeerrors.register(vscode);
  manifests.register(vscode);
  // devkit's testfixer.js follows the test runs through `failures`; the tests read what is underlined.
  return { ...observer.api, underlined: runlenses.underlined, toggles: switches, resources: usage };
};
