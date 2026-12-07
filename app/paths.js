// Where the app keeps its own runtime data: the downloaded VS Code server, the
// server's settings/extensions, the connection secret and logs.
//
// It lives under %LOCALAPPDATA% rather than in this repo because (a) it is
// large and machine-specific, (b) Windows restricts that folder to your user
// account, which protects the connection secret, and (c) the repo folder may
// be cloud-synced, and none of this should be.
const path = require('path');
const os = require('os');

const runtimeDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'vscode-project-shell');

// Where Claude Code keeps your settings. CLAUDE_CONFIG_DIR is Claude Code's own
// way to move that folder; honour it so the app reads the same settings Claude does.
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

module.exports = { runtimeDir, claudeDir };
