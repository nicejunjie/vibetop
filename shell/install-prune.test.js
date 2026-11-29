// shell/install.sh removes pages it deployed before and no longer does.
//
// The installer only ever added and overwrote, so a page deleted from the repo
// stayed in the web root and kept answering at its URL (stack.html, slice.html
// and mergedrop.html were still served after v1.38.194 removed those games).
// This runs the REAL installer into a scratch web root.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
function install(dst, args = []) {
  return execFileSync('bash', [path.join(ROOT, 'shell', 'install.sh'), ...args], {
    env: Object.assign({}, process.env, { DST_DIR: dst, RTS_WAR_DIR: path.join(dst, 'no-such-rts'), DRY_RUN: '0' }),
    encoding: 'utf8',
  });
}
function scratch() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vt-prune-')); }
const has = (dst, f) => fs.existsSync(path.join(dst, f));

test('a page the installer deployed last time and no longer has is removed', () => {
  const dst = scratch();
  try {
    install(dst);
    const names = fs.readFileSync(path.join(dst, '.shell-deployed'), 'utf8').split('\n').filter(Boolean);
    assert.ok(names.includes('index.html') && names.includes('sw.js'), 'the record lists what was deployed');
    // Simulate "the repo used to have ghost.html": on the record, in the root.
    fs.writeFileSync(path.join(dst, 'ghost.html'), 'old page');
    fs.appendFileSync(path.join(dst, '.shell-deployed'), 'ghost.html\n');
    const dry = install(dst, ['--dry-run']);
    assert.match(dry, /ghost\.html/, 'a dry run says what it would remove');
    assert.ok(has(dst, 'ghost.html'), 'and removes nothing');
    install(dst);
    assert.ok(!has(dst, 'ghost.html'), 'the orphaned page is gone');
    assert.ok(has(dst, 'index.html') && has(dst, 'game2048.html'), 'current pages stay');
    const after = fs.readFileSync(path.join(dst, '.shell-deployed'), 'utf8');
    assert.ok(!/ghost/.test(after), 'and it is off the record');
  } finally { fs.rmSync(dst, { recursive: true, force: true }); }
});

test('files this installer never wrote are left alone', () => {
  const dst = scratch();
  try {
    install(dst);
    // User data and another installer's page: in the root, never on the record.
    fs.writeFileSync(path.join(dst, 'services.json'), '{"mine":true}');
    fs.writeFileSync(path.join(dst, 'someone-elses.html'), 'x');
    // A hostile or damaged record must not reach outside plain web-root names.
    const outside = path.join(dst, 'sub'); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.html'), 'x');
    fs.writeFileSync(path.join(dst, '.hidden'), 'x');
    fs.appendFileSync(path.join(dst, '.shell-deployed'), 'sub/keep.html\n../escape\n.hidden\n');
    install(dst);
    assert.strictEqual(fs.readFileSync(path.join(dst, 'services.json'), 'utf8'), '{"mine":true}');
    assert.ok(has(dst, 'someone-elses.html'));
    assert.ok(has(dst, 'sub/keep.html') && has(dst, '.hidden'), 'names with a slash or a leading dot are ignored');
  } finally { fs.rmSync(dst, { recursive: true, force: true }); }
});

test('a web root from before the record loses the three removed game pages', () => {
  const dst = scratch();
  try {
    for (const f of ['stack.html', 'slice.html', 'mergedrop.html']) fs.writeFileSync(path.join(dst, f), 'old');
    install(dst);
    for (const f of ['stack.html', 'slice.html', 'mergedrop.html']) assert.ok(!has(dst, f), f + ' is gone');
  } finally { fs.rmSync(dst, { recursive: true, force: true }); }
});
