/*
 * M4 - Verificador del descompilador round-trip.
 *
 * Descompila cada golden, vuelve a compilarlo con NUESTRO compilador y exige
 * binario (y script.img cuando exista) byte a byte. No usa sanny.exe.
 *
 * Uso:
 *   node src/compiler/harness/verify-roundtrip.cjs            # todos
 *   node src/compiler/harness/verify-roundtrip.cjs 43         # solo los que contienen "43"
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { decompile } = require('../../../dist/decompiler');
const { compile } = require('../core/writer');
const { dataLookup } = require('./sanny.cjs');

const HARNESS = __dirname;
const GOLDEN = path.join(HARNESS, 'golden');
const FIXTURES = path.join(HARNESS, 'fixtures');
const BINARY = /\.(cs|scm|cm|csa|csi|cs3|cs4)$/i;

const lookup = dataLookup(process.env.SB4_MODE || 'sa_sbl');
const pattern = process.argv[2] || '';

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

const goldens = fs.readdirSync(GOLDEN).filter((f) => BINARY.test(f)).sort();
const selected = goldens.filter((f) => f.includes(pattern));

console.log(`verify-roundtrip - ${selected.length} golden(s) descompilados y recompilados\n`);

for (const goldenName of selected) {
  const stem = goldenName.replace(/\.[^.]+$/, '');
  const extension = path.extname(goldenName).toLowerCase();
  const golden = fs.readFileSync(path.join(GOLDEN, goldenName));
  const imagePath = path.join(GOLDEN, stem + '.img');
  const goldenImage = fs.existsSync(imagePath) ? fs.readFileSync(imagePath) : null;

  console.log(goldenName);

  let text;
  try {
    text = decompile(golden, {
      lookup,
      image: goldenImage,
      extension
    });
  } catch (err) {
    check('  descompila', false, `${err.message}${err.code ? ' [' + err.code + ']' : ''}`);
    console.log('');
    continue;
  }
  check('  descompila', true, `${text.length} B`);

  let result;
  try {
    result = compile(text, { lookup, baseDir: FIXTURES });
  } catch (err) {
    check('  recompila', false, `${err.message}${err.code ? ' [' + err.code + ']' : ''}`);
    console.log('');
    continue;
  }
  check('  recompila', true, `formato=${result.format}${result.headerLength ? ' header=' + result.headerLength + 'B' : ''}`);

  const at = firstDiff(golden, result.buffer);
  const same = at === -1;
  check(
    '  binario byte-exacto',
    same,
    same
      ? `${result.buffer.length} B`
      : `primer byte distinto en ${at} (0x${at.toString(16)}): golden=${hex(golden, at, at + 6)} | nuestro=${hex(result.buffer, at, at + 6)} | tamanos ${golden.length} vs ${result.buffer.length}`
  );

  const oursImage = result.image ? result.image.buffer : null;
  if (goldenImage || oursImage) {
    if (!goldenImage) {
      check('  script.img', false, `generamos ${oursImage.length} B pero el golden no tiene imagen`);
    } else if (!oursImage) {
      check('  script.img', false, `el golden tiene ${goldenImage.length} B pero no generamos imagen`);
    } else {
      const iat = firstDiff(goldenImage, oursImage);
      check(
        '  script.img byte-exacto',
        iat === -1,
        iat === -1
          ? `${oursImage.length} B`
          : `primer byte distinto en ${iat} (0x${iat.toString(16)}): golden=${hex(goldenImage, iat, iat + 6)} | nuestro=${hex(oursImage, iat, iat + 6)} | tamanos ${goldenImage.length} vs ${oursImage.length}`
      );
    }
  }

  // Regresiones concretas de M4 que un round-trip solo no distingue porque el
  // operando codificado es el mismo (slot alto) o porque el modelo cae en 0.
  if (stem === '43_scm_external_bigcode') {
    check(
      '  global alto reconstruido',
      text.includes('$20000') && text.includes('$MYDMA') && !text.includes('$3616'),
      '$20000 + $MYDMA'
    );
  }
  if (stem === '53_scm_object_neg1') {
    check(
      '  model_object resuelto',
      text.includes('Object.Create(#DYNAMITE') && text.includes('Object.Create(#RHINO'),
      '#DYNAMITE + #RHINO'
    );
  }

  console.log('');
}

console.log(`verify-roundtrip - ${pass} PASS / ${fail} FAIL`);
if (fail) process.exitCode = 1;
