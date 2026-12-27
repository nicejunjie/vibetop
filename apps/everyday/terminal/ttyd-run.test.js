const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process');

test('the launcher runs vibetop-termweb on the port and path it is given', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-run-'));
  try {
    fs.copyFileSync(path.join(__dirname, 'ttyd-run.sh'), path.join(dir, 'ttyd-run.sh'));
    fs.writeFileSync(path.join(dir, 'vibetop-termweb'), 'import sys\nprint(*sys.argv[1:])\n');
    const run = (args, env) => cp.spawnSync('bash', [path.join(dir, 'ttyd-run.sh'), ...args],
      { env: { ...process.env, ...env }, encoding: 'utf8' });
    const attach = (inst) => ` ${dir}/vibetop-session attach ${inst} --resume`;
    assert.equal(run(['u-3', '17003', '3']).stdout.trim(), '-p 17003 -b /t3' + attach('u-3'));
    assert.equal(run(['4'], { BASE_PORT: '9000' }).stdout.trim(), '-p 9004 -b /t4' + attach('4'));
    assert.equal(run(['u-3', '17003']).status, 2, 'no number');
    assert.equal(run(['u-3', 'x', '3']).status, 2, 'bad port');
  } finally { fs.rmSync(dir, { recursive: true }); }
});

// A lost WebGL context leaves a blank terminal over a live shell, with no way back but a reload.
test('the page draws with the canvas renderer, never WebGL', () => {
  const page = fs.readFileSync(path.join(__dirname, 'terminal-page.src.html'), 'utf8');
  assert.match(page, /loadAddon\(new CanvasAddon\.CanvasAddon\(\)\)/);
  assert.doesNotMatch(page, /WebglAddon|xterm-webgl/i);
});
