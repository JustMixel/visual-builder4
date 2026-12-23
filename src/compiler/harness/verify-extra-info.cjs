'use strict';

const fs = require('fs');
const path = require('path');
const { readExtraInfo, extractEmbeddedSource } = require('./extra-info.cjs');

const HARNESS = __dirname;
const GOLDEN = path.join(HARNESS, 'golden');
const FIXTURES = path.join(HARNESS, 'fixtures');

function normalize(text) {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

let pass = 0;
let fail = 0;

function check(label, ok, detail) {
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}${detail ? '  (' + detail + ')' : ''}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}${detail ? '  (' + detail + ')' : ''}`);
  }
}

const manifestPath = path.join(GOLDEN, 'manifest.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;

const goldens = fs
  .readdirSync(GOLDEN)
  .filter((f) => /\.(cs|scm|cm|csa|csi|s)$/i.test(f))
  .sort();

console.log(`extra-info verifier — ${goldens.length} goldens\n`);

for (const name of goldens) {
  const file = path.join(GOLDEN, name);
  const buf = fs.readFileSync(file);
  const info = readExtraInfo(buf);
  const raw = buf.toString('latin1');
  const flagOffset = raw.indexOf('FLAG\0');
  const varOffset = raw.indexOf('VAR\0');
  const srcOffset = raw.indexOf('SRC\0');
  const fixtureName = name.replace(/\.[^.]+$/, '.script');
  const fixturePath = path.join(FIXTURES, fixtureName);

  console.log(`${name} (${buf.length} B)`);

  check(
    '  extra info presente y parsea',
    !!info,
    info ? `tableStart=${info.tableStart} V=${info.version} codeLength=${info.codeLength}` : 'sin bloque'
  );
  if (!info) {
    console.log('');
    continue;
  }

  check('  el puntero abre la tabla (VAR o FLAG)', [varOffset, flagOffset].includes(info.tableStart), `@${info.tableStart}`);
  check('  codeLength == tableStart', info.codeLength === info.tableStart);
  check('  orden VAR -> FLAG -> SRC', varOffset < flagOffset && (srcOffset < 0 || flagOffset < srcOffset), `VAR@${varOffset} FLAG@${flagOffset} SRC@${srcOffset}`);

  const hasSrc = info.source !== null;
  console.log(`  SRC=${hasSrc ? info.sourceLength + ' B' : 'ausente'} | VAR=${info.variables.length}`);

  if (hasSrc && fs.existsSync(fixturePath)) {
    const source = extractEmbeddedSource(buf);
    const fixture = fs.readFileSync(fixturePath, 'utf8');
    check('  looksLikeScriptSource()', source !== null);
    check(
      '  SRC == fixture (EOL normalizado)',
      source !== null && normalize(source) === normalize(fixture),
      source === null ? 'rechazado' : `${source.length} B vs ${fixture.length} B`
    );
  } else if (hasSrc) {
    check('  extrae el fuente', extractEmbeddedSource(buf) !== null);
  }

  if (info.variables.length) {
    console.log('        vars: ' + info.variables.map((v) => `${v.name}@slot${v.slot}`).join(', '));
  }

  // El manifest se indexa por NOMBRE DE FIXTURE, no por nombre de golden:
  // { fixtures: { "01_cleo_min.script": { golden, size, sha256 } } }.
  const entry = manifest && manifest.fixtures ? manifest.fixtures[fixtureName] : null;
  if (entry && entry.sha256) {
    const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
    check(
      '  golden == manifest (nombre, tamaño, sha256)',
      entry.golden === name && entry.size === buf.length && entry.sha256 === sha,
      sha.slice(0, 12)
    );
  }

  console.log('');
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
