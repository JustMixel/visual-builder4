'use strict';

/*
 * Cobertura del desensamblador sobre un main.scm real.
 * Recorre el codigo usando las firmas de sa.json (sin emitir fuente) y reporta
 * opcodes sin firma, type-codes no soportados y labels que no caen en una
 * instruccion (senal de desincronizacion).
 *
 * Uso: node src/compiler/harness/probe-main-coverage.cjs [main.scm] [script.img]
 */
const fs = require('fs');
const path = require('path');
const { readExtraInfo, parseMainHeader } = require('../../../dist/decompiler');
const { parseScriptImage, findScriptBody } = require('../../../dist/decompiler/image');
const { dataLookup } = require('./sanny.cjs');

const lookup = dataLookup(process.env.SB4_MODE || 'sa_sbl');
const binPath = process.argv[2] || path.join(__dirname, 'main-real.scm');
const imgPath = process.argv[3] || path.join(__dirname, 'main-real.img');
const buf = fs.readFileSync(binPath);
const header = parseMainHeader(buf);
const info = readExtraInfo(buf);
if (!header) throw new Error('no es un main.scm con header reconocible');

const stats = {
  bodies: 0,
  instructions: 0,
  bytes: 0,
  opcodes: new Map(),
  types: new Map(),
  missing: new Map(),
  badType: new Map(),
  badTargets: [],
  firstMissing: null
};

function skipOperand(b, pos, end, labelSign) {
  if (pos >= end) throw new Error(`operando truncado en ${pos}`);
  const type = b[pos++];
  stats.types.set(type, (stats.types.get(type) || 0) + 1);
  let target;
  switch (type) {
    case 0x01: {
      if (pos + 4 > end) throw new Error(`i32 truncado en ${pos}`);
      const raw = b.readInt32LE(pos);
      pos += 4;
      target = labelSign === 'positive' ? raw : -raw;
      break;
    }
    case 0x02:
    case 0x03:
    case 0x05:
    case 0x10:
      if (pos + 2 > end) throw new Error(`u16 truncado en ${pos}`);
      pos += 2;
      break;
    case 0x0a:
    case 0x0b:
    case 0x11:
      if (pos + 2 > end) throw new Error(`u16 truncado en ${pos}`);
      pos += 2;
      break;
    case 0x0c:
    case 0x0d:
      if (pos + 6 > end) throw new Error(`array truncado en ${pos}`);
      pos += 6;
      break;
    case 0x04:
      pos += 1;
      break;
    case 0x06:
      pos += 4;
      break;
    case 0x07:
    case 0x08:
      if (pos + 6 > end) throw new Error(`array truncado en ${pos}`);
      pos += 6;
      break;
    case 0x09:
      pos += 8;
      break;
    case 0x0e: {
      if (pos >= end) throw new Error(`string truncado en ${pos}`);
      const len = b[pos++];
      pos += len;
      break;
    }
    case 0x0f:
      pos += 16;
      break;
    default:
      stats.badType.set(type, (stats.badType.get(type) || 0) + 1);
      throw new Error(`type-code 0x${type.toString(16)} en +0x${(pos - 1).toString(16)}`);
  }
  if (pos > end) throw new Error(`operando se sale del cuerpo (+0x${pos.toString(16)})`);
  return { pos, target };
}

function commandFor(opcode) {
  try {
    return lookup.commandById(opcode);
  } catch (_) {
    return null;
  }
}

function scanBody(name, code, base, labelSign) {
  stats.bodies++;
  const starts = new Set();
  const targets = [];
  let pos = 0;
  let count = 0;
  let broken = null;
  while (pos < code.length) {
    starts.add(base + pos);
    const at = pos;
    if (pos + 2 > code.length) {
      broken = `opcode truncado en +0x${pos.toString(16)}`;
      break;
    }
    const opcode = code.readUInt16LE(pos);
    pos += 2;
    const cmd = commandFor(opcode);
    stats.opcodes.set(opcode, (stats.opcodes.get(opcode) || 0) + 1);
    if (!cmd) {
      if (!stats.missing.has(opcode)) stats.missing.set(opcode, { count: 0, at: [] });
      const item = stats.missing.get(opcode);
      item.count++;
      if (item.at.length < 5) item.at.push(`${name}@+0x${at.toString(16)}`);
      if (!stats.firstMissing) stats.firstMissing = { name, at, opcode };
      broken = `opcode 0x${opcode.toString(16).padStart(4, '0')} sin firma`;
      break;
    }
    const inputs = Array.isArray(cmd.input) ? cmd.input : [];
    const outputs = Array.isArray(cmd.output) ? cmd.output : [];
    try {
      for (const input of inputs) {
        if (input && input.type === 'arguments') {
          // Varargs terminados por type-code 0x00 (p. ej. 2605 DISPLAY_TEXT_FORMATTED).
          while (pos < code.length && code[pos] !== 0x00) {
            pos = skipOperand(code, pos, code.length, labelSign).pos;
          }
          if (pos >= code.length) throw new Error('varargs sin terminador 0x00');
          pos++;
          continue;
        }
        const r = skipOperand(code, pos, code.length, labelSign);
        pos = r.pos;
        if (input && input.type === 'label' && r.target !== undefined) targets.push(r.target);
      }
      for (let i = 0; i < outputs.length; i++) {
        const r = skipOperand(code, pos, code.length, labelSign);
        pos = r.pos;
      }
    } catch (err) {
      broken = err.message;
      break;
    }
    count++;
    stats.instructions++;
  }
  stats.bytes += pos;
  const codeEnd = base + code.length;
  let bad = 0;
  for (const target of targets) {
    if (!starts.has(target) && target !== codeEnd) {
      bad++;
      if (stats.badTargets.length < 10) {
        stats.badTargets.push(`${name}: target 0x${target.toString(16)} fuera de instruccion`);
      }
    }
  }
  console.log(
    `${name}: ${count} instr, ${pos}/${code.length} B, ${targets.length} labels, ${bad} targets invalidos${broken ? `, CORTE: ${broken}` : ''}`
  );
  return broken;
}

const codeEnd = info ? info.tableStart : buf.length;
if (codeEnd < header.codeStart) throw new Error('extra info antes del codigo');
const mainCode = buf.subarray(header.codeStart, codeEnd);
scanBody('MAIN', mainCode, header.codeStart, 'positive');

const img = fs.existsSync(imgPath) ? parseScriptImage(fs.readFileSync(imgPath)) : new Map();
for (const entry of header.external.entries) {
  if (entry.name === 'AAA') continue;
  const body = findScriptBody(img, `${entry.name}.scm`) || findScriptBody(img, entry.name);
  if (!body) {
    console.log(`${entry.name}: sin cuerpo en script.img`);
    continue;
  }
  if (entry.size > body.length) throw new Error(`${entry.name}: size > sector`);
  scanBody(entry.name, body.subarray(0, entry.size), 0, 'negative');
}

const totalOpcodes = [...stats.opcodes.values()].reduce((a, b) => a + b, 0);
console.log('\nRESUMEN');
console.log(`  cuerpos: ${stats.bodies}`);
console.log(`  instrucciones: ${stats.instructions}`);
console.log(`  opcodes unicos: ${stats.opcodes.size}`);
console.log(`  type-codes: ${[...stats.types.entries()].sort((a, b) => b[1] - a[1]).map(([t, n]) => `0x${t.toString(16)}=${n}`).join(' ')}`);
console.log(`  opcodes sin firma: ${stats.missing.size}`);
for (const [opcode, item] of [...stats.missing.entries()].sort((a, b) => b[1].count - a[1].count)) {
  console.log(`    0x${opcode.toString(16).padStart(4, '0')} x${item.count}  ${item.at.join(', ')}`);
}
if (stats.badType.size) {
  console.log('  type-codes no manejados:');
  for (const [type, count] of stats.badType) console.log(`    0x${type.toString(16)} x${count}`);
}
if (stats.badTargets.length) {
  console.log('  labels invalidos (posible desync):');
  for (const line of stats.badTargets) console.log(`    ${line}`);
}
console.log('\nTOP OPCODES');
for (const [opcode, count] of [...stats.opcodes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)) {
  const cmd = commandFor(opcode);
  console.log(`  ${opcode.toString(16).padStart(4, '0')} x${String(count).padStart(5)}  ${cmd ? cmd.name : '???'}`);
}
console.log(`\ncobertura de firmas: ${totalOpcodes ? (((totalOpcodes - [...stats.missing.values()].reduce((a, b) => a + b.count, 0)) / totalOpcodes) * 100).toFixed(2) : '0.00'}%`);
