// Publish the built installer, blockmap and latest.yml to the GitHub Release
// for RELEASE_TAG, creating the release first if needed. Safe to --clobber:
// scripts/release-guard.js already refused to run when this version's release
// is complete, so this only completes an incomplete release or publishes a
// brand-new one.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const tag = process.env.RELEASE_TAG || `v${version}`;
const repo = process.env.GITHUB_REPOSITORY;
if (!repo) { console.error('GITHUB_REPOSITORY is not set.'); process.exit(1); }

function gh(args) {
  const r = spawnSync('gh', args, { cwd: root, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const dist = path.join(root, 'dist');
const files = fs.readdirSync(dist);
const exe = files.find(n => n.endsWith('.exe') && !n.includes('uninstaller'));
const blockmap = files.find(n => n.endsWith('.exe.blockmap'));
if (!exe || !blockmap || !files.includes('latest.yml')) {
  console.error(`Build outputs incomplete in dist/: ${files.join(', ')}`);
  process.exit(1);
}

if (gh(['release', 'view', tag, '--repo', repo]).status !== 0) {
  const created = gh(['release', 'create', tag, '--repo', repo, '--title', version, '--notes', `智联手机店进销存管理系统 ${version}`]);
  if (created.status !== 0) { console.error(`Failed to create GitHub Release ${tag}: ${created.stderr}`); process.exit(1); }
}

const uploaded = gh(['release', 'upload', tag, path.join(dist, exe), path.join(dist, blockmap), path.join(dist, 'latest.yml'), '--repo', repo, '--clobber']);
if (uploaded.status !== 0) { console.error(`Failed to upload release assets: ${uploaded.stderr}`); process.exit(1); }

const view = gh(['release', 'view', tag, '--repo', repo, '--json', 'assets']);
if (view.status !== 0) { console.error(`Failed to verify release assets: ${view.stderr}`); process.exit(1); }
const names = (JSON.parse(view.stdout).assets || []).map(a => a.name);
const latestYml = fs.readFileSync(path.join(dist, 'latest.yml'), 'utf8');
const ymlPath = (latestYml.match(/^path:\s*(.+)$/m) || [])[1]?.trim();
const checks = [
  [!!ymlPath && names.includes(ymlPath), `latest.yml path ${ymlPath} does not match any release asset; auto-update download would 404.`],
  [!!ymlPath && names.includes(ymlPath + '.blockmap'), `Blockmap for ${ymlPath} is missing from release assets.`],
  [names.some(n => n.endsWith('.exe') && !n.includes('uninstaller')), 'Release installer EXE is missing.'],
  [names.some(n => n.endsWith('.exe.blockmap')), 'Release EXE blockmap is missing.'],
  [names.includes('latest.yml'), 'Release latest.yml is missing.']
];
for (const [ok, message] of checks) {
  if (!ok) { console.error(`${message} Assets: ${names.join(', ')}`); process.exit(1); }
}
console.log(`Release assets verified: ${names.join(', ')}`);
