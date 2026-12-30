// Refuse to overwrite an already-published release.
// Runs in CI before building; exits non-zero with a clear message when the
// version in package.json is already fully published (bump the version), or
// when its tag exists but the release is incomplete on a push event (run the
// workflow manually to complete it instead).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

async function main() {
  const root = path.join(__dirname, '..');
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const tag = `v${version}`;
  const repo = process.env.GITHUB_REPOSITORY;
  const eventName = process.env.EVENT_NAME || '';
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set.');

  execFileSync('git', ['fetch', 'origin', '--tags'], { cwd: root, stdio: 'inherit' });
  const tagExists = execFileSync('git', ['tag', '--list', tag], { cwd: root, encoding: 'utf8' }).trim().length > 0;

  let releaseComplete = false;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'phone-shop-inventory-release-guard' };
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, { headers });
  if (res.status === 200) {
    const release = await res.json();
    const names = (release.assets || []).map(a => a.name);
    const hasExe = names.some(n => n.endsWith('.exe') && !n.includes('uninstaller'));
    const hasBlockmap = names.some(n => n.endsWith('.exe.blockmap'));
    releaseComplete = hasExe && hasBlockmap && names.includes('latest.yml');
  } else if (res.status !== 404) {
    throw new Error(`GitHub API check for release ${tag} failed with HTTP ${res.status}.`);
  }

  if (releaseComplete) {
    throw new Error(`Release ${tag} is already published with complete assets. Bump the version in package.json instead of overwriting it.`);
  }
  if (tagExists && eventName === 'push') {
    throw new Error(`Tag ${tag} already exists but its release is incomplete. Bump the version, or run this workflow manually (workflow_dispatch) to complete the existing release.`);
  }
  console.log(`Version guard passed for ${tag} (event: ${eventName || 'unknown'}).`);
}

main().catch(err => { console.error(err.message); process.exit(1); });
