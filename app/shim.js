// Makes every `claude` typed in a project's terminal report to the app, not
// only the one the app starts itself.
//
// Why: the sidebar learns what Claude is doing from hooks passed with
// `claude --settings <file>`. A Claude you start by hand (for example
// `claude --resume <id>` after exiting the first one) has no such hooks, so the
// app could not see it and showed "Not running" while it was plainly running.
//
// How: a tiny launcher named `claude` is written to a folder that is put FIRST
// on the PATH of the app's VS Code server, and so of every terminal in every
// project view. Typing `claude` finds the launcher, which runs the real Claude
// with `--settings` added. Your own PATH and Claude install are not changed.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('./config');

// Full path of the real Claude program. `where` is Windows' "which": it lists
// every match on the PATH, best first. (This runs in the app, whose PATH does
// not include our launcher folder, so it can only find the real one.)
function findClaude() {
  if (path.isAbsolute(config.claudeCommand)) return config.claudeCommand;
  const found = execFileSync('where', [config.claudeCommand], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  // Prefer a real program over a script wrapper if both exist.
  return found.find(f => /\.exe$/i.test(f)) || found[0];
}

// Writes the launchers and returns the folder to put first on PATH.
function writeClaudeShim(runtimeDir, settingsFile) {
  const real = findClaude();
  const binDir = path.join(runtimeDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const name = path.parse(config.claudeCommand).name; // the word you type, e.g. "claude"

  // For PowerShell and cmd. `%*` passes along everything you typed after `claude`.
  fs.writeFileSync(path.join(binDir, `${name}.cmd`),
    `@echo off\r\n"${real}" --settings "${settingsFile}" %*\r\n`);

  // For Git Bash and similar shells, which ignore .cmd files. `exec` replaces
  // the script with Claude, so there is no extra process; "$@" passes the arguments.
  const fwd = p => p.replace(/\\/g, '/');
  fs.writeFileSync(path.join(binDir, name),
    `#!/bin/sh\nexec "${fwd(real)}" --settings "${fwd(settingsFile)}" "$@"\n`);

  return binDir;
}

module.exports = { writeClaudeShim, findClaude };
