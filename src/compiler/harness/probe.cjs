/*
 * M2 — Sonda de ingenieria inversa: compila un fuente con sanny y lo desglosa.
 *
 * Uso:
 *   node probe.cjs <fichero.script>          fixture existente
 *   node probe.cjs -                         lee el fuente de la stdin
 *   node probe.cjs <fichero> --out cm        otra extension de contenedor
 *
 * Imprime: el hexdump del codigo, el bloque extra info (V, globals, SRC) y el
 * desensamblado que devuelve `sanny --decompile` (el camino dificil, util como
 * referencia para M4). Es la herramienta de trabajo de M2: toda constante que se
 * escriba en el emisor tiene que salir de aqui, nunca de memoria.
 */
'use strict';

const fs = require('fs');
const { findSanny, compileSource, decompileBinary } = require('./sanny.cjs');
const { readExtraInfo } = require('./extra-info.cjs');

function hexdump(bytes, base = 0) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.slice(i, i + 16);
    const hex = [...slice].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = [...slice].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${(base + i).toString(16).padStart(4, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  return lines.join('\n');
}

function readStdin() {
  return fs.readFileSync(0, 'utf-8');
}

(async () => {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const ext = outIdx === -1 ? 'cs' : args[outIdx + 1];
  const file = args.find((a) => !a.startsWith('--') && a !== ext);
  const source = !file || file === '-' ? readStdin() : fs.readFileSync(file, 'latin1');
  const sanny = findSanny();
  if (!sanny) { console.error('sin sanny.exe (define SANNY_EXE)'); process.exit(2); }

  console.log('=== FUENTE ===');
  console.log(source.replace(/\r\n/g, '\n'));
  const res = await compileSource({ exe: sanny, source, outExt: ext });
  if (!res.ok) { console.log('\n=== ERROR ===\n' + res.reason); process.exit(1); }

  const bytes = res.bytes;
  const info = readExtraInfo(bytes);
  console.log(`\n=== BINARIO (${bytes.length} B) ===`);
  console.log(hexdump(info ? bytes.slice(0, info.tableStart) : bytes));

  if (info) {
    console.log(`\n=== EXTRA INFO ===`);
    console.log(`  V=0x${(info.version || 0).toString(16)}  codeLength=${info.codeLength}  globals=${JSON.stringify(info.variables)}`);
    console.log(`  SRC=${info.source === null ? 'ausente' : info.sourceLength + ' B'}`);
    console.log(`  tabla: ${hexdump(bytes.slice(info.tableStart), info.tableStart)}`);
  } else {
    console.log('\n=== EXTRA INFO: ausente ===');
  }

  const dec = await decompileBinary({ exe: sanny, bytes: bytes, ext, timeoutMs: 20000 });
  console.log('\n=== F7 DE LA CLI (sanny --decompile) ===');
  console.log(dec.ok ? dec.text : '  ' + dec.reason);
})();
