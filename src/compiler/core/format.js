/*
 * M1 — Encoders de argumentos SA (type-codes de `compilador-propio.md` §2.3).
 *
 * Cada función devuelve un array de bytes. Todas las reglas de rango estan
 * respaldadas por los goldens de `harness/golden/` (fixture 10 para los enteros
 * compactos, 03/05/12/13/15 para variables, strings y arrays).
 */
'use strict';

const TYPE = {
  NONE: 0x00,
  INT32: 0x01,
  GLOBAL: 0x02,
  LOCAL: 0x03,
  INT8: 0x04,
  INT16: 0x05,
  FLOAT: 0x06,
  ARRAY_GLOBAL: 0x07,
  ARRAY_LOCAL: 0x08,
  STR8_FIXED: 0x09,
  STR8_GLOBAL: 0x0a,
  STR8_LOCAL: 0x0b,
  ARRAY_STR8_GLOBAL: 0x0c,
  ARRAY_STR8_LOCAL: 0x0d,
  STR_VAR: 0x0e,
  STR16_FIXED: 0x0f,
  STR16_GLOBAL: 0x10,
  STR16_LOCAL: 0x11,
  ARRAY_STR16_GLOBAL: 0x12,
  ARRAY_STR16_LOCAL: 0x13
};

/** Regla FIRMADA con el fixture 10: [-128,127] -> 04, [-32768,32767] -> 05, resto -> 01. */
function encodeInt(value) {
  const n = Math.trunc(Number(value));
  if (n >= -128 && n <= 127) return [TYPE.INT8, n & 0xff];
  if (n >= -32768 && n <= 32767) return [TYPE.INT16, n & 0xff, (n >> 8) & 0xff];
  return [TYPE.INT32, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

/**
 * int32 del binario real: los operandos descompilados con type code `01` se emiten
 * como `<n>L` para que el round-trip NO re-compacte (4259 de 7735 int32 del main
 * real son compactables; re-compactarlos rompe el byte-exacto). Sin verificacion por
 * sanny: es una extension propia del round-trip (RE 2026-10).
 */
function encodeInt32(value) {
  const n = Math.trunc(Number(value));
  return [TYPE.INT32, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

/** Los floats SIEMPRE son 06 (4 bytes LE), sin compacto. goldens 03/12/15. */
function encodeFloat(value) {
  const buf = Buffer.allocUnsafe(4);
  buf.writeFloatLE(Number(value), 0);
  return [TYPE.FLOAT, buf[0], buf[1], buf[2], buf[3]];
}

/** Variable LOCAL: `03` + indice u16 LE. `10@` -> `03 0A 00`. */
function encodeLocal(index) {
  return [TYPE.LOCAL, index & 0xff, (index >> 8) & 0xff];
}

/**
 * Variable GLOBAL: `02` + OFFSET u16 LE (= slot * 4). goldens 03/04/05/13.
 *
 * El offset se ESCRIBE módulo 65536 (wrap del u16), igual que sanny: el golden 43
 * (`$20000` → slot 20000 → offset 80000 → `02 80 38` = 14464, y `$MYDMA`@20001 →
 * `02 84 38`) lo firma byte a byte. El slot REAL sigue siendo el entero completo:
 * es el que dimensiona el espacio de globales del header y el que se guarda en el
 * chunk `VAR` del extra info. Solo el operando se trunca.
 */
function encodeGlobal(slot) {
  const offset = (slot * 4) & 0xffff;
  return [TYPE.GLOBAL, offset & 0xff, (offset >> 8) & 0xff];
}

/** Referencia a label: `01` + int32 LE. El signo lo decide el contenedor (§2.1). */
function encodeLabel(value) {
  return [TYPE.INT32, value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

/** String 8 fija inmediata (GXT key): `09` + 8 bytes null-padded. goldens 05/07/09. */
function encodeString8Fixed(text) {
  const raw = Buffer.from(String(text), 'latin1');
  if (raw.length > 8) throw new RangeError(`string8 excede 8 bytes: "${text}"`);
  const padded = Buffer.alloc(8);
  raw.copy(padded, 0);
  return [TYPE.STR8_FIXED, padded[0], padded[1], padded[2], padded[3], padded[4], padded[5], padded[6], padded[7]];
}

/** String 16 fija inmediata: `0F` + 16 bytes null-padded. RE: sanny parece preferir `0E`. */
function encodeString16Fixed(text) {
  const raw = Buffer.from(String(text), 'latin1');
  if (raw.length > 16) throw new RangeError(`string16 excede 16 bytes: "${text}"`);
  const padded = Buffer.alloc(16);
  raw.copy(padded, 0);
  return [TYPE.STR16_FIXED, ...padded];
}

/** String inmediata de longitud variable: `0E` + len u8 + bytes (SIN null). goldens 05/13. */
function encodeStringVariable(text) {
  const raw = Buffer.from(String(text), 'latin1');
  if (raw.length > 255) throw new RangeError(`string excede 255 bytes: ${raw.length}`);
  return [TYPE.STR_VAR, raw.length, ...raw];
}

/** Stream inmediato: 128 bytes RAW sin type code. golden 08 (05B6). */
function encodeString128(text) {
  const raw = Buffer.from(String(text), 'latin1');
  if (raw.length > 128) throw new RangeError(`stream excede 128 bytes: ${raw.length}`);
  const padded = Buffer.alloc(128);
  raw.copy(padded, 0);
  return [...padded];
}

const STRING_VAR_TYPE = {
  8: { global: TYPE.STR8_GLOBAL, local: TYPE.STR8_LOCAL, array: [TYPE.ARRAY_STR8_GLOBAL, TYPE.ARRAY_STR8_LOCAL] },
  16: { global: TYPE.STR16_GLOBAL, local: TYPE.STR16_LOCAL, array: [TYPE.ARRAY_STR16_GLOBAL, TYPE.ARRAY_STR16_LOCAL] }
};

/**
 * Variable string 8/16: `0A/0B` (8 B) o `10/11` (16 B) + indice u16.
 * goldens 05 (`0A`/`0B`) y 13 (`10`/`11`).
 */
function encodeStringVariableRef(width, isGlobal, slot) {
  const kinds = STRING_VAR_TYPE[width];
  if (!kinds) throw new RangeError(`ancho de string no soportado: ${width}`);
  const type = isGlobal ? kinds.global : kinds.local;
  const index = isGlobal ? slot * 4 : slot;
  return [type, index & 0xff, (index >> 8) & 0xff];
}

/** Byte de elemento de un array legacy. Empirico: `i`=0x00, `f`=0x01 (fixture 15). */
const ARRAY_ELEMENT_BYTE = { i: 0x00, f: 0x01, s: 0x02, v: 0x03 };

/**
 * Array legacy SA: type code `07`/`08` + 6 bytes EXACTOS
 * `<base u16> <indice u16> <size u8> <elementByte u8>`.
 *
 * El type code se emite SIEMPRE, tambien cuando el array es un valor de lectura:
 * golden 15 contiene las dos formas (`12@(11@,5i) = 99` y `14@ = 15@(11@,5i)`) y en
 * ambas sale `08` delante. Corrige la borrador previo del doc, que decia "sin type code".
 */
function encodeArray(ref, isGlobal, elementType) {
  const size = ref.size;
  if (!(size >= 1 && size <= 255)) throw new RangeError(`tamaño de array fuera de 1..255: ${size}`);
  const elementByte = ARRAY_ELEMENT_BYTE[elementType];
  if (elementByte === undefined) throw new RangeError(`tipo de array no soportado: ${elementType}`);
  const base = isGlobal ? ref.slot * 4 : ref.slot;
  if (base < 0 || base > 0xffff) throw new RangeError(`base de array fuera de rango: ${base}`);
  const index = ref.index;
  if (index < 0 || index > 0xffff) throw new RangeError(`indice de array fuera de rango: ${index}`);
  let type;
  if (elementType === 's' || elementType === 'v') {
    const kinds = STRING_VAR_TYPE[elementType === 's' ? 8 : 16];
    type = isGlobal ? kinds.array[0] : kinds.array[1];
  } else {
    type = isGlobal ? TYPE.ARRAY_GLOBAL : TYPE.ARRAY_LOCAL;
  }
  return [type, base & 0xff, (base >> 8) & 0xff, index & 0xff, (index >> 8) & 0xff, size, elementByte];
}

module.exports = {
  TYPE,
  encodeInt,
  encodeInt32,
  encodeFloat,
  encodeLocal,
  encodeGlobal,
  encodeLabel,
  encodeString8Fixed,
  encodeString16Fixed,
  encodeStringVariable,
  encodeString128,
  encodeStringVariableRef,
  encodeArray,
  ARRAY_ELEMENT_BYTE
};
