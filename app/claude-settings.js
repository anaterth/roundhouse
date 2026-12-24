// Writes the settings file that app-started Claudes get via `claude --settings`.
//
// `--settings` ADDS to your own Claude Code settings; it does not replace them
// and nothing in ~/.claude is modified. It carries two things:
//   - hooks that tell the app what Claude is doing (for the sidebar status);
//   - a status line command that passes model/context/cost to the app and then
//     shows your normal status line (see hooks/report.js).
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { claudeDir } = require('./paths');

// Only the events the sidebar needs. Every hook starts a small program and
// Claude waits for it, so "all tools, every time" would slow Claude down.
// AskUserQuestion is the one tool we watch: it is how Claude asks you something.
const EVENTS = [
  { event: 'SessionStart' },                             // Claude started          -> Idle
  { event: 'UserPromptSubmit' },                         // you sent a prompt       -> Working
  { event: 'PreToolUse', matcher: 'AskUserQuestion' },   // Claude asks a question  -> Has a question
  { event: 'PostToolUse', matcher: 'AskUserQuestion' },  // you answered            -> Working
  { event: 'PermissionRequest' },                        // Claude needs permission -> Needs permission (at once)
  { event: 'Notification' },                             // permission needed (about 6 s late) / idle
  { event: 'Stop' },                                     // reply finished          -> Done
  { event: 'StopFailure' },                              // reply ended by an error -> Stopped: ...
  { event: 'Interrupt' },                                // you stopped the reply   -> Interrupted
  { event: 'PreCompact' },                               // compacting begins       -> Compacting
  { event: 'PostCompact' },                              // compacting is done      -> what it was before
  { event: 'SessionEnd' },                               // Claude exited           -> Not running
];

function writeClaudeSettings(runtimeDir) {
  // Forward slashes work in every shell Claude Code might use to run the command.
  const reporter = path.join(__dirname, 'hooks', 'report.js').replace(/\\/g, '/');
  const run = kind => ({ type: 'command', command: `${config.nodeCommand} "${reporter}" ${kind}` });

  const hooks = {};
  for (const { event, matcher } of EVENTS) {
    hooks[event] = [matcher ? { matcher, hooks: [run(event)] } : { hooks: [run(event)] }];
  }

  // Keep the spacing you chose for your own status line, if any.
  let padding;
  try { padding = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8')).statusLine.padding; } catch {}

  const file = path.join(runtimeDir, 'claude-settings.json');
  fs.writeFileSync(file, JSON.stringify({ statusLine: { ...run('statusline'), padding }, hooks }, null, 2));
  return file;
}

module.exports = { writeClaudeSettings };
