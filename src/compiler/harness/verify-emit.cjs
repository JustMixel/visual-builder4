/*
 * M1 — Verificador de emision byte-exacta.
 *
 * Compila cada fixture con NUESTRO compilador y compara el binario resultante con el
 * golden de SB 4.2.0 byte a byte. Imprime el primer byte divergente con contexto para
 * que el fallo sea accionable sin abrir un hex viewer.
 *
 * Uso:
 *   node src/compiler/harness/verify-emit.cjs            # todos
 *   node src/compiler/harness/verify-emit.cjs 04         # solo los que contienen "04"
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { compile } = require('../core/writer');
const { readExtraInfo } = require('./extra-info.cjs');
const { dataLookup } = require('./sanny.cjs');

const HARNESS = __dirname;
const GOLDEN = path.join(HARNESS, 'golden');
const FIXTURES = path.join(HARNESS, 'fixtures');

// Indice de datos del install: sin el no se pueden resolver identificadores sueltos en
// posicion de valor (`true`, `false`, ...). Se construye una vez por proceso.
const lookup = dataLookup(process.env.SB4_MODE || 'sa_sbl');

const pattern = process.argv[2] || '';

function hex(bytes, from, to) {
  return bytes.slice(from, to).toString('hex').match(/../g).map((b) => b.toUpperCase()).join(' ');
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

const fixtures = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.script')).sort();
const selected = fixtures.filter((f) => f.includes(pattern));

console.log(`verify-emit — ${selected.length} fixture(s) contra golden byte-exacta\n`);

for (const fixtureName of selected) {
  const stem = fixtureName.replace(/\.script$/, '');
  const goldenName = fs.readdirSync(GOLDEN).find((f) => f.startsWith(stem) && /\.(cs|scm|cm|csa|csi|cs3|cs4|s)$/i.test(f));
  const imageName = fs.readdirSync(GOLDEN).find((f) => f.startsWith(stem) && /\.img$/i.test(f));
  const fixturePath = path.join(FIXTURES, fixtureName);
  const source = fs.readFileSync(fixturePath, 'latin1');
  console.log(`${fixtureName}`);

  if (!goldenName) {
    check('  existe golden', false, 'sin golden');
    console.log('');
    continue;
  }
  const golden = fs.readFileSync(path.join(GOLDEN, goldenName));

  let result;
  try {
    // `baseDir` = carpeta de fixtures: los `{$INCLUDE}` de un fixture resuelven ahi
    // (misma estructura que siembra `gen-goldens.cjs` en su dir temporal).
    result = compile(source, { lookup, baseDir: FIXTURES });
  } catch (err) {
    check('  compila', false, `${err.message}${err.code ? ' [' + err.code + ']' : ''}`);
    console.log('');
    continue;
  }

  check('  compila', true, `formato=${result.format}${result.headerLength ? ' header=' + result.headerLength + 'B' : ''}`);

  const at = firstDiff(golden, result.buffer);
  const same = at === -1;
  check(
    '  byte-exacto vs golden',
    same,
    same
      ? `${result.buffer.length} B`
      : `primer byte distinto en ${at} (0x${at.toString(16)}): golden=${hex(golden, at, at + 6)} | nuestro=${hex(result.buffer, at, at + 6)} | tamanos ${golden.length} vs ${result.buffer.length}`
  );

  // `script.img`: sanny lo escribe junto al `main.scm` con los scripts externos. Si hay
  // golden de imagen, nuestro `result.image` tiene que reproducirlo byte a byte.
  const goldenImage = imageName ? fs.readFileSync(path.join(GOLDEN, imageName)) : null;
  if (goldenImage || result.image) {
    const ours = result.image ? result.image.buffer : null;
    if (!goldenImage) {
      check('  script.img', false, `generamos ${ours.length} B pero el golden no tiene imagen`);
    } else if (!ours) {
      check('  script.img', false, `el golden tiene ${goldenImage.length} B pero no generamos imagen`);
    } else {
      const iat = firstDiff(goldenImage, ours);
      check(
        '  script.img byte-exacto',
        iat === -1,
        iat === -1
          ? `${ours.length} B`
          : `primer byte distinto en ${iat} (0x${iat.toString(16)}): golden=${hex(goldenImage, iat, iat + 6)} | nuestro=${hex(ours, iat, iat + 6)} | tamanos ${goldenImage.length} vs ${ours.length}`
      );
    }
  }

  if (!same) {
    const info = readExtraInfo(golden);
    if (info) console.log(`        (en el golden el bloque extra info arranca en ${info.codeLength})`);
  }

  // El resultado debe releerse con el lector del M0: cierre del contrato leer/escribir.
  const ours = readExtraInfo(result.buffer);
  check('  nuestro binario relee con el lector del M0', !!ours, ours ? `codeLength=${ours.codeLength}` : 'no parsea');
  if (ours) {
    const goldenInfo = readExtraInfo(golden);
    check('  V coincide con el golden', !!goldenInfo && ours.version === goldenInfo.version, `nuestro=0x${ours.version.toString(16)}`);
    check(
      '  slots globales coinciden',
      !!goldenInfo && JSON.stringify(ours.variables) === JSON.stringify(goldenInfo.variables),
      JSON.stringify(ours.variables.map((v) => `${v.name}@${v.slot}`))
    );
  }

  console.log('');
}

console.log(`${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
