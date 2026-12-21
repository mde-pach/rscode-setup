// Starts with the window (activation on `*`), before the test extensions, and only does what must be done by then. devkit
// itself starts once the window is up: it asks questions and may reload the window.
// `*` comes too late when a file is open as the window starts: `onLanguage` is sent before it. So package.json also names
// the test extensions' languages; for one event, rscode starts the extensions in alphabetical order, this one before them.
const vscode = require('vscode');
const { register } = require('./testingfix');
const observer = require('./observer');
const pytestwhere = require('./pytestwhere');

exports.activate = ctx => {
  const log = message => console.error(`devkit-testing: ${message}`);
  register(ctx, vscode, log);
  pytestwhere.register(ctx, vscode, log);
  return observer.api; // devkit's testfixer.js follows the test runs through it
};
