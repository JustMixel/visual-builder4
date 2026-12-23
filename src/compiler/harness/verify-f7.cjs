/*
 * M1b — Que garantiza exactamente el atajo de F7, verificado contra el oraculo.
 *
 * El lector del bloque extra info devuelve el fuente VERBATIM del binario, sin
 * desensamblar. Eso solo es una ventaja real si el texto que sale de ahi es el
 * que el usuario escribio, y este script lo comprueba en los dos sentidos:
 *
 *   1. `SRC` == el fixture que se compilo (byte a byte tras normalizar EOL).
 *      Esto es la garantia que ofrecemos: lo que F7 devuelve es el fuente.
 *   2. `SRC` == lo que devuelve el F7 REAL de SB4 en la GUI. No se puede
 *      comprobar headless (la GUI abre un dialogo; ver la nota de abajo), asi
 *      que la evidencia es el caso real medido en `compilador-propio.md` §2.1b
 *      (`WeapsOnPlayer.cs`: 13528 B, hash identico al F7 de SB 4.2.0).
 *
 * HALLAZGO (2026-09, sanny 4.2.0): `sanny.exe --decompile` de la CLI SIEMPRE
 * desensambla, incluso con chunk `SRC` presente. No es el mismo camino de codigo
 * que el F7 de la GUI, asi que la salida de la CLI se registra como REFERENCIA
 * (es el punto de partida de M4) y nunca como PASS/FAIL de este test.
 *
 * Uso:  node verify-f7.cjs           solo los goldens con chunk SRC
 *       node verify-f7.cjs --oracle  ademas imprime el F7 de la CLI de cada uno
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { findSanny, decompileBinary } = require('./sanny.cjs');
const { readExtraInfo, extractEmbeddedSource } = require('./extra-info.cjs');

const HARNESS = __dirname;
const GOLDEN_DIR = path.join(HARNESS, 'golden');
const FIXTURES = path.join(HARNESS, 'fixtures');

/** Normaliza EOL y espacio final: el unico cambio que mete sanny al embeber. */
function normalize(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

let pass = 0;
let fail = 0;
let skip = 0;

function check(label, ok, detail) {
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}${detail ? '  (' + detail + ')' : ''}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}${detail ? '  (' + detail + ')' : ''}`);
  }
}

async function main() {
  const withOracle = process.argv.slice(2).includes('--oracle');
  const goldens = fs.readdirSync(GOLDEN_DIR).filter((n) => /\.(cs|scm)$/i.test(n)).sort();
  console.log(`verify-f7 — atajo del extra info en ${goldens.length} goldens\n`);

  for (const name of goldens) {
    const bytes = fs.readFileSync(path.join(GOLDEN_DIR, name));
    const info = readExtraInfo(bytes);
    const fixtureName = name.replace(/\.[^.]+$/, '.script');
    const fixturePath = path.join(FIXTURES, fixtureName);
    console.log(`${name} (${bytes.length} B)`);

    if (!info || info.source === null) {
      skip++;
      console.log('  SKIP  sin chunk SRC: aqui F7 tiene que desensamblar (M4)\n');
      continue;
    }

    // 1. La garantia: el payload es el fuente que se compilo, intacto.
    const source = extractEmbeddedSource(bytes);
    check('  el lector devuelve el fuente', source !== null, source === null ? 'rechazado' : `${source.length} B`);
    if (source === null) {
      console.log('');
      continue;
    }
    check(
      '  el fuente no lleva NUL ni basura',
      !source.includes('\0') && source.trim().length > 0
    );
    if (fs.existsSync(fixturePath)) {
      const fixture = fs.readFileSync(fixturePath, 'utf8');
      check('  SRC == el fixture que se compilo', normalize(source) === normalize(fixture),
        `${source.length} B vs ${fixture.length} B`);
    }
    // El `len` del chunk es autoritativo: el texto extraido tiene que medir eso.
    check('  el texto extraido mide lo que dice el len', source.length === info.sourceLength,
      `texto=${source.length} len=${info.sourceLength}`);
    check('  los offsets publication cuadran', info.sourceOffset + info.sourceLength === bytes.length - 12,
      `SRC@${info.sourceOffset} +${info.sourceLength} = ${info.sourceOffset + info.sourceLength}, tabla termina en ${bytes.length - 12}`);

    // 2. Referencia para M4: como desensambla sanny el mismo binario.
    if (withOracle) {
      const sanny = findSanny();
      if (!sanny) {
        skip++;
        console.log('  SKIP  sin sanny.exe: no hay F7 de la CLI con el que comparar\n');
        continue;
      }
      const dec = await decompileBinary({ exe: sanny, bytes, ext: path.extname(name).replace(/^\./, '') });
      if (!dec.ok) {
        skip++;
        console.log(`  SKIP  F7 de la CLI: ${dec.reason} (referencia para M4, no afecta a este test)\n`);
        continue;
      }
      const same = normalize(dec.text) === normalize(source);
      console.log(`  ORACLE  F7 CLI ${dec.text.length} B ${same ? 'IDENTICO al SRC' : 'DIFIERE (desensambla: es el camino de M4)'}`);
      if (!withOracle) continue;
    }
    console.log('');
  }

  console.log(`${pass} PASS / ${fail} FAIL / ${skip} SKIP`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
