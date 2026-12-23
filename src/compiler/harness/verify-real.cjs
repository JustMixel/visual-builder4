/*
 * M4 - Verificador del round-trip del main.scm REAL del juego.
 *
 * Descompila `main-real.scm` (con `main-real.img` para los scripts externos),
 * recompila el texto con NUESTRO compilador y exige binario (y script.img)
 * byte a byte. No usa sanny.exe.
 *
 * Uso:
 *   node src/compiler/harness/verify-real.cjs
 *
 * Deja los artefactos de trabajo en `main-real-out/` (texto descompilado y
 * binario recompilado) para poder inspeccionar/diff-ear entre iteraciones.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { decompile } = require('../../../dist/decompiler');
const { compile } = require('../core/writer');
const { dataLookup } = require('./sanny.cjs');

const HARNESS = __dirname;
const FIXTURES = path.join(HARNESS, 'fixtures');
const OUT = path.join(HARNESS, 'main-real-out');

const lookup = dataLookup(process.env.SB4_MODE || 'sa_sbl');

const main = fs.readFileSync(path.join(HARNESS, 'main-real.scm'));
const image = fs.readFileSync(path.join(HARNESS, 'main-real.img'));

function hex(bytes, from, to) {
  return bytes
    .slice(from, to)
    .toString('hex')
    .match(/../g)
    .map((b) => b.toUpperCase())
    .join(' ');
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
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

console.log(`verify-real — main.scm real (${main.length} B) + script.img (${image.length} B)\n`);

let text;
try {
  text = decompile(main, { lookup, image, extension: '.scm' });
} catch (err) {
  check('descompila', false, `${err.message}${err.code ? ' [' + err.code + ']' : ''}`);
  console.log(`\nverify-real - ${pass} PASS / ${fail + 1} FAIL`);
  process.exitCode = 1;
  process.exit(0);
}
check('descompila', true, `${text.length} B`);

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'main-real.decompiled.scm'), text, 'latin1');

let result;
try {
  result = compile(text, { lookup, baseDir: FIXTURES });
} catch (err) {
  check('recompila', false, `${err.message}${err.code ? ' [' + err.code + ']' : ''}`);
  console.log(`\nverify-real - ${pass} PASS / ${fail + 1} FAIL`);
  process.exitCode = 1;
  process.exit(0);
}
check(
  'recompila',
  true,
  `formato=${result.format}${result.headerLength ? ' header=' + result.headerLength + 'B' : ''}`
);

fs.writeFileSync(path.join(OUT, 'main-real.rec.scm'), result.buffer);

const at = firstDiff(main, result.buffer);
const same = at === -1;
check(
  'binario byte-exacto',
  same,
  same
    ? `${result.buffer.length} B`
    : `primer byte distinto en ${at} (0x${at.toString(16)}): golden=${hex(main, at, at + 6)} | nuestro=${hex(result.buffer, at, at + 6)} | tamanos ${main.length} vs ${result.buffer.length}`
);

const oursImage = result.image ? result.image.buffer : null;
if (oursImage) {
  const iat = firstDiff(image, oursImage);
  check(
    'script.img byte-exacto',
    iat === -1,
    iat === -1
      ? `${oursImage.length} B`
      : `primer byte distinto en ${iat} (0x${iat.toString(16)}): golden=${hex(image, iat, iat + 6)} | nuestro=${hex(oursImage, iat, iat + 6)} | tamanos ${image.length} vs ${oursImage.length}`
  );
}

console.log(`\nverify-real - ${pass} PASS / ${fail} FAIL`);
if (fail) process.exitCode = 1;
