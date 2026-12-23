'use strict';
// Comprueba, SIN tocar golden/, que el sanny instalado reproduce los goldens.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { findSanny, compileSource, includeFragments } = require('./sanny.cjs');

const HARNESS = __dirname;
const FIXTURES_DIR = path.join(HARNESS, 'fixtures');
const GOLDEN_DIR = path.join(HARNESS, 'golden');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function goldenNameFor(fixture) {
  const text = fs.readFileSync(path.join(FIXTURES_DIR, fixture), 'utf-8');
  const base = fixture.replace(/\.script$/i, '');
  const cleo = /\{\s*\$CLEO\s+(\.\w+)/i.exec(text);
  if (cleo) return base + cleo[1].toLowerCase();
  if (/^\s*DEFINE\s+MISSIONS/im.test(text)) return base + '.scm';
  if (/\$EXTERNAL/i.test(text)) return base + '.scm';
  return base + '.cs';
}

(async () => {
  const sanny = findSanny();
  const fixtures = fs.readdirSync(FIXTURES_DIR).filter((n) => /\.script$/i.test(n)).sort();
  const extraFiles = includeFragments(FIXTURES_DIR);
  let same = 0;
  const diffs = [];
  for (const fixture of fixtures) {
    const outName = goldenNameFor(fixture);
    const golden = path.join(GOLDEN_DIR, outName);
    const r = await compileSource({
      exe: sanny,
      source: fs.readFileSync(path.join(FIXTURES_DIR, fixture)),
      outExt: path.extname(outName).replace(/^\./, ''),
      extraFiles,
    });
    if (!r.ok) { diffs.push([fixture, r.reason]); continue; }
    const goldenBytes = fs.readFileSync(golden);
    if (sha(r.bytes) === sha(goldenBytes)) same++;
    else diffs.push([fixture, `bytes ${r.bytes.length} vs golden ${goldenBytes.length}`]);
    console.log(`  ${diffs.length && diffs[diffs.length - 1][0] === fixture ? 'DIFF' : 'same'}  ${fixture} -> ${outName} (${r.bytes.length}B)`);
  }
  console.log(`\n${same}/${fixtures.length} goldens reproducidos byte-exacto por el sanny de G:`);
  for (const [f, why] of diffs) console.log(`  DIFF ${f}: ${why}`);
})();
