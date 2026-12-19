// Brings this computer's copy of the bridge up to date:
//   1. git pull --ff-only (stops if the working tree has changes: someone may be editing),
//   2. npm ci when package-lock.json changed or a dependency is missing,
//   3. copies the skill to the agents' skill folders that exist
//      (~/.claude/skills/web-bridge, ~/.codex/skills/web-bridge).
// Run: npm run update   (or: node scripts/update.mjs --no-pull after a local fix)
// Running MCP sessions keep the code they started with; new sessions get the update.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pull = !process.argv.includes('--no-pull');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' && cmd === 'npm', ...opts }).trim();
const say = (s) => console.log(s);

const lockHash = () => {
  try {
    return run('git', ['hash-object', 'package-lock.json']);
  } catch {
    return null;
  }
};

if (pull) {
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).replace(/\s+$/, '');
  if (dirty) {
    say('Not pulled: the working tree has uncommitted changes (another agent may be working here):');
    say(dirty);
    say('Commit or finish that work first, or run with --no-pull.');
    process.exit(1);
  }
  const before = run('git', ['rev-parse', 'HEAD']);
  const lockBefore = lockHash();
  run('git', ['pull', '--ff-only', '--quiet']);
  const after = run('git', ['rev-parse', 'HEAD']);
  say(before === after ? `Already up to date (${after.slice(0, 7)}).` : `Updated ${before.slice(0, 7)} -> ${after.slice(0, 7)}:\n${run('git', ['log', '--oneline', `${before}..${after}`])}`);
  if (lockHash() !== lockBefore) process.env.WEB_BRIDGE_NEEDS_CI = '1';
}

// Dependencies: after a lock change, or when one is missing.
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const missing = Object.keys(pkg.dependencies || {}).filter((d) => !fs.existsSync(path.join(root, 'node_modules', ...d.split('/'), 'package.json')));
if (process.env.WEB_BRIDGE_NEEDS_CI === '1' || missing.length) {
  say(`Installing dependencies${missing.length ? ` (missing: ${missing.join(', ')})` : ' (package-lock.json changed)'}...`);
  run('npm', ['ci', '--no-fund', '--no-audit']);
  say('Dependencies installed.');
} else {
  say('Dependencies are current.');
}

// Skill copies.
const skill = path.join(root, 'skill', 'web-bridge', 'SKILL.md');
const src = fs.readFileSync(skill);
for (const home of [path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.codex')]) {
  const dir = path.join(home, 'skills', 'web-bridge');
  if (!fs.existsSync(home)) continue;
  const dest = path.join(dir, 'SKILL.md');
  if (fs.existsSync(dest) && Buffer.compare(fs.readFileSync(dest), src) === 0) {
    say(`Skill already current: ${dest}`);
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dest, src);
  say(`Skill copied: ${dest}`);
}

say(`claude-web-bridge ${pkg.version} is ready. Sessions that are already running use the old code until they restart.`);
