/*
 * M0 — Inspección de los golden (dump hex + análisis estructural ligero).
 *
 * Uso: node inspect-goldens.cjs [fixture-glob]   (por defecto: todos)
 *
 * Para cada golden imprime:
 *   - si empieza por el header unificado SB4 (`02 00 01 <goto> 73 's' ...`)
 *   - la cadena de chunks del header (marca + GOTO), dónde termina el header
 *     y dónde arranca el código
 *   - el dump hex+ascii completo
 */
'use strict';

const fs = require('fs');
const path = require('path');

const GOLDEN_DIR = path.join(__dirname, 'golden');

function hexDump(buffer, maxBytes) {
  const lim = Math.min(buffer.length, maxBytes || buffer.length);
  const lines = [];
  for (let i = 0; i < lim; i += 16) {
    const end = Math.min(i + 16, lim);
    const hex = [];
    const asc = [];
    for (let j = i; j < end; j++) {
      hex.push(buffer[j].toString(16).padStart(2, '0').toUpperCase());
      const c = buffer[j];
      asc.push(c >= 32 && c <= 126 ? String.fromCharCode(c) : '.');
    }
    lines.push(`  ${i.toString(16).padStart(4, '0')}  ${hex.join(' ').padEnd(48)} ${asc.join('')}`);
  }
  return lines.join('\n');
}

function traceHeader(buffer) {
  const chunks = [];
  let cur = 0;
  for (let guard = 0; guard < 32; guard++) {
    const b0 = buffer[cur];
    const b1 = buffer[cur + 1];
    const b2 = buffer[cur + 2];
    if (b0 !== 0x02 || b1 !== 0x00 || b2 !== 0x01) {
      break;
    }
    const next = buffer.readUInt32LE(cur + 3);
    const targetByte = buffer[cur + 7] !== undefined ? String.fromCharCode(buffer[cur + 7]) : '?';
    chunks.push({ start: cur, next, target: (buffer[cur + 7] === 0x73 ? `'s'` : buffer[cur + 7]) });
    if (next <= cur || next >= buffer.length) {
      break;
    }
    cur = next;
  }
  return { chunks, codeStart: cur };
}

function main() {
  const pattern = process.argv[2];
  let goldenFiles = fs.readdirSync(GOLDEN_DIR).filter(f => f.endsWith('.cs') || f.endsWith('.scm'));
  if (pattern) {
    goldenFiles = goldenFiles.filter(f => f.includes(pattern));
  }

  for (const file of goldenFiles.sort()) {
    const buffer = fs.readFileSync(path.join(GOLDEN_DIR, file));
    const hasUnifiedHeader = buffer[0] === 0x02 && buffer[1] === 0x00 && buffer[2] === 0x01;
    console.log(`=== ${file} (${buffer.length}B) ===`);
    if (hasUnifiedHeader) {
      const { chunks, codeStart } = traceHeader(buffer);
      console.log(`  header SB4 unificado: ${chunks.length} chunk(s), GOTOs -> ${chunks.map(c => `0x${c.next.toString(16)}`).join(', ')}`);
      console.log(`  fin del header: 0x${codeStart.toString(16)} | código: ${buffer.length - codeStart}B`);
    } else {
      console.log('  sin header SB4 (formato headerless / viejo)');
    }
    console.log(hexDump(buffer, 400));
    console.log('');
  }
}

main();