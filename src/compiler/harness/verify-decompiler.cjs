'use strict';

/*
 * Verificador de M1b sobre el ARTEFACTO COMPILADO (`dist/decompiler/binreader.js`),
 * no sobre el prototipo del harness. Es el codigo que de verdad ejecuta F7, asi que
 * es el que hay que verificar.
 *
 * Corre los 15 goldens de sanny 4.2.0 y, para cada uno:
 *   - el lector determinista parsea el bloque extra info
 *   - coincide EXACTAMENTE con el prototipo verificado en M0 (`extra-info.cjs`),
 *     que es el oraculo de 86/86
 *   - el `SRC` extraido es el fixture byte a byte (EOL normalizado)
 *   - los goldens sin `SRC` (06 `{$NOSOURCE}` y 07 `main.scm`) devuelven null
 *   - rechaza binarios corruptos: footer roto, bloque truncado, SRC que se sale
 *     de la tabla, chunk con nombre desconocido
 *
 * Uso:  node src/compiler/harness/verify-decompiler.cjs
 * Pre requisite:  npm run compile  (el harness carga dist/, no src/)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readExtraInfo, extractEmbeddedSource } = require('./extra-info.cjs');

const HARNESS = __dirname;
const ROOT = path.join(HARNESS, '..', '..', '..');
const GOLDEN = path.join(HARNESS, 'golden');
const FIXTURES = path.join(HARNESS, 'fixtures');
const BUILT = path.join(ROOT, 'dist', 'decompiler', 'binreader.js');

if (!fs.existsSync(BUILT)) {
  console.error(`falta ${BUILT}\nEjecuta "npm run compile" antes de este harness.`);
  process.exit(1);
}
const reader = require(BUILT);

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

function normalize(text) {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

const manifestPath = path.join(GOLDEN, 'manifest.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;

const goldens = fs.readdirSync(GOLDEN).filter((f) => /\.(cs|scm|cm|csa|csi|s)$/i.test(f)).sort();

console.log(`M1b verifier (dist) — ${goldens.length} goldens contra el prototipo M0\n`);

for (const name of goldens) {
  const buf = fs.readFileSync(path.join(GOLDEN, name));
  const info = reader.readExtraInfo(buf);
  const oracle = readExtraInfo(buf);
  const fixtureName = name.replace(/\.[^.]+$/, '.script');
  const fixturePath = path.join(FIXTURES, fixtureName);
  const hasSrc = info !== null && info.source !== null;

  console.log(`${name} (${buf.length} B)`);

  check('  el lector determinista parsea', info !== null, info ? `tableStart=${info.tableStart} V=${info.version}` : 'sin bloque');
  check(
    '  identico al prototipo M0',
    JSON.stringify(info) === JSON.stringify(oracle),
    info && oracle && info.version !== oracle.version ? `V ${info.version} vs ${oracle.version}` : ''
  );

  if (!info) {
    console.log('');
    continue;
  }

  if (hasSrc && fs.existsSync(fixturePath)) {
    const source = reader.extractEmbeddedSource(buf);
    const fixture = fs.readFileSync(fixturePath, 'utf8');
    check('  extrae el fuente', source !== null);
    check(
      '  SRC == fixture (EOL normalizado)',
      source !== null && normalize(source) === normalize(fixture),
      source === null ? 'rechazado' : `${source.length} B vs ${fixture.length} B`
    );
    check(
      '  sourceLength == longitud del texto',
      source !== null && source.length === info.sourceLength,
      `sourceLength=${info.sourceLength}`
    );
  } else {
    check('  sin SRC -> no inventa un fuente', reader.extractEmbeddedSource(buf) === null, `${name} V=${info.version}`);
  }

  // Guarda contra binarios corruptos: el lector tiene que decir "no" y no devolver basura.
  // El nombre del PRIMER chunk va en `tableStart` (puede ser `VAR` o `FLAG`).
  const brokenFooter = Buffer.from(buf);
  brokenFooter.write('__SBFTR!', brokenFooter.length - 8, 'latin1');
  check('  rechaza footer corrupto', reader.readExtraInfo(brokenFooter) === null);

  const brokenPointer = Buffer.from(buf);
  brokenPointer.writeUInt32LE(buf.length + 16, buf.length - 12);
  check('  rechaza puntero de tabla fuera de rango', reader.readExtraInfo(brokenPointer) === null);

  const brokenChunk = Buffer.from(buf);
  brokenChunk.write('XXXX\0', info.tableStart, 'latin1');
  check('  rechaza chunk con nombre desconocido', reader.readExtraInfo(brokenChunk) === null);

  const brokenFlag = Buffer.from(buf);
  brokenFlag.writeUInt8(0x09, brokenFlag.indexOf('FLAG\0', info.tableStart, 'latin1') + 4);
  check('  rechaza FLAG con byte de tipo != 04', reader.readExtraInfo(brokenFlag) === null);

  if (hasSrc) {
    const brokenSource = Buffer.from(buf);
    brokenSource.writeUInt32LE(info.sourceLength + 1, info.sourceOffset - 4);
    check('  rechaza SRC que se sale de la tabla', reader.readExtraInfo(brokenSource) === null);
  }

  check('  rechaza binario truncado', reader.readExtraInfo(buf.subarray(0, Math.floor(buf.length / 2))) === null);

  if (manifest && manifest.fixtures && manifest.fixtures[fixtureName]) {
    const entry = manifest.fixtures[fixtureName];
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    check('  golden == manifest (nombre, tamaño, sha256)', entry.golden === name && entry.size === buf.length && entry.sha256 === sha, sha.slice(0, 12));
  }

  console.log('');
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
