// One stable id per project folder, used to name its files in the runtime
// folder and to tag everything its Claude reports.
//
// It is a hash of the folder path with slashes and capitalisation evened out,
// so "C:/Code/X", "c:\code\x" and "C:\Code\X\" all give the same id. (Windows
// treats those as one folder; Claude Code's memory does not, which is how one
// folder ended up with two memories. See docs/FINDINGS.md.)
//
// extension/claude-autostart/extension.js has a copy of this function, because
// the extension is installed on its own and cannot load files from app/.
// Keep the two in step.
const crypto = require('crypto');

function projectId(folderPath) {
  const normal = folderPath.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return crypto.createHash('sha1').update(normal).digest('hex').slice(0, 16);
}

module.exports = { projectId };
