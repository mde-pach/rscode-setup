// Finds a command-line tool the way the user's terminal would, or in mise's shims: started from the Dock or a desktop
// menu, rscode may not have them on its PATH.
const fs = require('fs');
const os = require('os');
const path = require('path');

const WINDOWS = process.platform === 'win32';

/** Where mise puts the programs that stand for its tools. */
function shims() {
  const home = os.homedir();
  const data = process.env.MISE_DATA_DIR
    || (WINDOWS ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'mise')
      : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'mise'));
  return path.join(data, 'shims');
}

/** The full path of a tool, or undefined. */
function find(tool) {
  const folders = [...(process.env.PATH || '').split(path.delimiter), shims(), ...(WINDOWS ? [] : ['/opt/homebrew/bin', '/usr/local/bin'])];
  return folders.filter(Boolean).map(d => path.join(d, WINDOWS ? `${tool}.exe` : tool)).find(p => fs.existsSync(p));
}

module.exports = { find };
