// Syntax-check main process, preload and the inline script in index.html.
// Catches startup-breaking syntax errors before a release is built.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
let failed = false;

function check(label, code) {
  try {
    new vm.Script(code, { filename: label });
    console.log(`ok: ${label}`);
  } catch (error) {
    failed = true;
    console.error(`SYNTAX ERROR in ${label}: ${error.message}`);
  }
}

for (const file of ['main.js', 'preload.js', 'scripts/check-syntax.js', 'scripts/release-guard.js', 'scripts/publish-release.js']) {
  check(file, fs.readFileSync(path.join(root, file), 'utf8'));
}

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
if (inlineScripts.length === 0) {
  failed = true;
  console.error('SYNTAX ERROR: no inline script found in index.html');
}
inlineScripts.forEach((match, index) => check(`index.html inline script #${index + 1}`, match[1]));

if (failed) process.exit(1);
console.log('All syntax checks passed.');
