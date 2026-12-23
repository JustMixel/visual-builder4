'use strict';
// Lanza una lista de fuentes por el harness y vuelca el desensamblado de sanny.
const fs = require('fs');
const path = require('path');
const { findSanny, compileSource, decompileBinary } = require('./sanny.cjs');
const { readExtraInfo } = require('./extra-info.cjs');

const dir = 'C:\\Users\\PCGAME~1\\AppData\\Local\\Temp\\opencode\\probes';
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const ext = (() => { const i = process.argv.indexOf('--out'); return i === -1 ? 'cs' : process.argv[i + 1]; })();
const withDec = process.argv.includes('--decompile');

function hexdump(bytes, base = 0) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const s = bytes.slice(i, i + 16);
    out.push(`${(base + i).toString(16).padStart(4, '0')}  ${[...s].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47)}  ${[...s].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')}`);
  }
  return out.join('\n');
}

(async () => {
  const sanny = findSanny();
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.script')).filter((n) => !only.length || only.some((o) => n.includes(o))).sort();
  for (const f of files) {
    const source = fs.readFileSync(path.join(dir, f), 'latin1');
    console.log(`\n########## ${f} ##########`);
    console.log(source.replace(/\r\n/g, '\n').trimEnd());
    const r = await compileSource({ exe: sanny, source, outExt: ext });
    if (!r.ok) { console.log('  !! ' + r.reason); continue; }
    const info = readExtraInfo(r.bytes);
    console.log(`--- codigo (${info ? info.codeLength : r.bytes.length} B) V=0x${((info && info.version) || 0).toString(16)} ---`);
    console.log(hexdump(info ? r.bytes.slice(0, info.tableStart) : r.bytes));
    if (withDec) {
      const dec = await decompileBinary({ exe: sanny, bytes: r.bytes, ext, timeoutMs: 15000 });
      console.log('--- F7 CLI ---');
      console.log(dec.ok ? dec.text : '  ' + dec.reason);
    }
  }
})();
