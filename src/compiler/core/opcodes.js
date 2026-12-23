/*
 * M1/M2 — Tabla de firmas de opcode y tablas de INFERENCIA verificadas.
 *
 * Regla del proyecto (§8 del doc): aqui no entra ni un opcode que no tenga una prueba
 * byte-exacta. Hay dos fuentes de verdad y no se mezclan:
 *
 *  1. `SIGNATURES` — la forma en que se EMITE un opcode escrito a mano (`0A93: ...`).
 *     Cada entrada la respalda un golden de `harness/golden/` o una sonda de sanny.
 *  2. Las tablas de abajo — que opcode INFIERE el compilador cuando el fuente escribe
 *     una expresion (`10@ += 1`, `if 10@ == 5 then`). Salen de sondas con sanny 4.2.0
 *     en modo `sa_sbl`; cada grupo esta comentado con su procedencia.
 *
 * Lo que estas tablas no sepan resolver NO se inventa: el emisor lanza `EUNVERIFIED`.
 *
 * Kinds de argumento (ver `codegen.js` para su semantica exacta):
 *   kw      identificador que NO emite bytes (parametro con nombre / constante)
 *   target  destino de escritura: variable, o array con type code 07/08 antepuesto
 *   value   valor de lectura: escalar con type code, o array de 6 bytes SIN type code
 *   label   `@nombre` -> `01` + int32 (signo segun el contenedor)
 *   str8    string 8 immediate null-padded -> `09` + 8 bytes
 *   str     string inmediata de longitud variable -> `0E` + len + bytes
 *   str128  128 bytes raw sin type code
 */
'use strict';

/** Emite un opcode pero no es escribible por el usuario: lo sintetiza el codegen. */
const SYNTHETIC = true;

const SIGNATURES = {
  0x0000: { name: 'NOP', args: [] },
  0x0001: { name: 'wait', args: ['value'] },
  0x0002: { name: 'jump', args: ['label'] },
  0x0004: { name: null, args: ['target', 'value'] },
  0x0005: { name: null, args: ['target', 'value'] },
  0x0006: { name: null, args: ['target', 'value'] },
  0x0007: { name: null, args: ['target', 'value'] },
  0x0018: { name: null, args: ['value', 'value'] },
  0x0038: { name: null, args: ['value', 'value'] },
  0x004d: { name: 'goto_if_false', args: ['label'] },
  0x0058: { name: null, args: ['target', 'value'] },
  0x0059: { name: null, args: ['target', 'value'] },
  0x005a: { name: null, args: ['target', 'value'] },
  0x005b: { name: null, args: ['target', 'value'] },
  0x005c: { name: null, args: ['target', 'value'] },
  0x005d: { name: null, args: ['target', 'value'] },
  0x0256: { name: null, args: ['kw', 'value', 'kw'] },
  0x03a4: { name: 'name_thread', args: ['str8'] },
  0x05a9: { name: null, args: ['target', 'str8'] },
  0x05aa: { name: null, args: ['target', 'str8'] },
  0x05b6: { name: 'SAVE_STRING_TO_DEBUG_FILE', args: ['str128'] },
  0x0662: { name: 'printstring', args: ['str'] },
  0x06d1: { name: null, args: ['target', 'str'] },
  0x06d2: { name: null, args: ['target', 'str'] },
  0x0a8c: { name: 'write_memory', args: ['value', 'kw', 'value', 'kw', 'value', 'kw', 'value'] },
  0x0a93: { name: 'terminate_this_custom_script', args: [] },
  // Escrita a mano en el round-trip del main real: `00D6` + UN int8 de logica
  // (1872 apariciones, SIEMPRE `04 <n>`: in0:0x4x1872, probe 2026-10). Las condiciones
  // van como instrucciones aparte (una por opcode), no empotradas al if.
  // `name: 'IF'` para que stripOpcodeName consuma el nombre que el disasm saca
  // de sa.json (el texto disassembled es `00D6: IF <n>`).
  0x00d6: { name: 'IF', args: ['value'] },
  // Orden canonico del binario (output primero). El disasm emite estas instrucciones
  // como lineas crudas `XXXX: op1 op2 ...` en orden de binario cuando el layout es
  // output-primero (medido en el main.scm real de SD: 0107 x2, 0AF0 x9 — RE 2026-10;
  // regla: el ultimo operando de un comando con output siempre es var). La forma
  // member (`X = Object.Create(...)`) sigue inputs-primero (golden 21).
  0x0107: { name: null, args: ['target', 'value', 'value', 'value', 'value'] },
  0x0af0: { name: null, args: ['target', 'str', 'str', 'str'] },
  // `0209: $A = random_int_in_ranges 0 6`: la forma explicita pone el destino
  // PRIMERO; la member `Math.RandomIntInRange(0, 6)` lo pone al final. Medido
  // en `probe-0209-target` (2026-11).
  0x0209: { name: null, args: ['target', 'value', 'value'] }
};

/**
 * Opcodes que el codegen INFIERE cuando el fuente escribe una expresion suelta
 * (`10@ = 5`) en lugar de `0004: 10@ = 5`. goldens 03 y 12.
 */
const INFERRED_ASSIGNMENT = {
  local: { int: 0x0006, float: 0x0007, string: 0x06d2 },
  global: { int: 0x0004, float: 0x0005, string: 0x06d1 }
};

/**
 * Variable = variable. Sanny elige por familia y por AMBOS scopes; medido en
 * `probe-assign-varvar-matrix` (2026-11):
 *   int   var:var=0084  lvar:lvar=0085  var:lvar=008A  lvar:var=008B
 *   float var:var=0086  lvar:lvar=0087  var:lvar=0088  lvar:var=0089
 * `var` = global, `lvar` = local. Tipos sin declarar o familias distintas se
 * rechazan: no hay oraculo para la coercion.
 */
const VARIABLE_ASSIGNMENT = {
  int: {
    'var:var': 0x0084,
    'lvar:lvar': 0x0085,
    'var:lvar': 0x008a,
    'lvar:var': 0x008b
  },
  float: {
    'var:var': 0x0086,
    'lvar:lvar': 0x0087,
    'var:lvar': 0x0088,
    'lvar:var': 0x0089
  }
};

/**
 * int8 que sigue a `00D6` (cabecera de bloque `if`), por palabra clave y numero de
 * condiciones. VERIFICADO con la matriz `probe21` (N de 1 a 5 x las tres palabras):
 *
 *   N =        1     2     3     4     5
 *   `if`      0x00  0x00  0x00  0x00  0x00
 *   `if and`  0x00  0x01  0x02  0x03  0x04
 *   `if or`   0x14  0x15  0x16  0x17  0x18
 *
 * Un `if` normal se queda en 0x00 por muchas condiciones que tenga (medido hasta 5), y
 * `if and`/`if or` llevan su numero de condiciones en el byte. Golden 11 confirma los
 * dos extremos: `if or` x2 -> 0x15 e `if` x2 -> 0x00.
 *
 * Trampa de M1: la tabla era `{if:0, and:1, or:0x15}`, o sea un valor FIJO por palabra
 * clave. Solo es correcta para N=1 (`if`/`if and`) y N=2 (`if or`): con 3 condiciones
 * `if or` pone 0x16 y con 4, 0x17; y un `if` con 2 condiciones NO es 0x01 como haria
 * la regla `BASE + N - 1`, es 0x00. Ningun golden de M1 lo delataba.
 *
 * Solo hay N medidos. Con mas de 5 condiciones (o con 0) el byte no esta medido y el
 * emisor lanza EUNVERIFIED en vez de extrapolar.
 */
const IF_LOGIC_BYTE = {
  if: { 1: 0x00, 2: 0x00, 3: 0x00, 4: 0x00, 5: 0x00 },
  and: { 1: 0x00, 2: 0x01, 3: 0x02, 4: 0x03, 5: 0x04 },
  or: { 1: 0x14, 2: 0x15, 3: 0x16, 4: 0x17, 5: 0x18 }
};
/**
 * int8 de logica para un bloque con `conditions.length` condiciones, o null.
 *
 * Regla LINEAL medida con sanny 4.2.0 (fixtures zz_and / zz_or, 2026-10): no existe
 * el limite clasico de 21 condiciones. `and` -> N-1, `or` -> 19+N, con wrap natural
 * del int8 (and-256 -> 0xFF, and-257 -> 0x00, or-236 -> 0xFF, or-237 -> 0x00).
 * La tabla IF_LOGIC_BYTE queda como documentacion de los valores chicos.
 */
function ifLogicByte(logic, conditions) {
  const n = conditions.length;
  if (logic === 'if') return 0x00;
  if (logic === 'and') return (n - 1) & 0xff;
  if (logic === 'or') return (19 + n) & 0xff;
  return null;
}

/**
 * `x <op>= y` — matriz completa de 6 formas x 4 operadores x 2 familias.
 * Cada celda es el par [int, float] verificado con sanny 4.2.0 (`sa_sbl`).
 *
 * Clave de forma: `<destino>:<origen>`, con `var` = global y `lvar` = local.
 *
 *   forma       +=              -=              *=              /=
 *   var:lit   0008/0009      000C/000D      0010/0011      0014/0015
 *   lvar:lit  000A/000B      000E/000F      0012/0013      0016/0017
 *   var:var   0058/0059      0060/0061      0068/0069      0070/0071
 *   lvar:var  005C/005D      0064/0065      006E/006F      0076/0077
 *   lvar:lvar 005A/005B      0062/0063      006A/006B      0072/0073
 *   var:lvar  005E/005F      0066/0067      006C/006D      0074/0075
 *
 * NOTA (trampa de M1): `10@ += 1` NO es `0058` sino `000A`. `0058` es `global +=
 * global`. M1 lo tenia mal porque ningun golden ejercitaba el `+=` inferido con un
 * literal: los fixtures 03 y 12 usaban `0058:`/`0059:` EXPLICITOS.
 */
const COMPOUND_ASSIGN = {
  '+=': { 'var:lit': [0x0008, 0x0009], 'lvar:lit': [0x000a, 0x000b], 'var:var': [0x0058, 0x0059], 'lvar:var': [0x005c, 0x005d], 'lvar:lvar': [0x005a, 0x005b], 'var:lvar': [0x005e, 0x005f] },
  '-=': { 'var:lit': [0x000c, 0x000d], 'lvar:lit': [0x000e, 0x000f], 'var:var': [0x0060, 0x0061], 'lvar:var': [0x0064, 0x0065], 'lvar:lvar': [0x0062, 0x0063], 'var:lvar': [0x0066, 0x0067] },
  '*=': { 'var:lit': [0x0010, 0x0011], 'lvar:lit': [0x0012, 0x0013], 'var:var': [0x0068, 0x0069], 'lvar:var': [0x006e, 0x006f], 'lvar:lvar': [0x006a, 0x006b], 'var:lvar': [0x006c, 0x006d] },
  '/=': { 'var:lit': [0x0014, 0x0015], 'lvar:lit': [0x0016, 0x0017], 'var:var': [0x0070, 0x0071], 'lvar:var': [0x0076, 0x0077], 'lvar:lvar': [0x0072, 0x0073], 'var:lvar': [0x0074, 0x0075] }
};

/**
 * `x = a <op> b` (expresion binaria): un unico opcode por operador que acepta CUALQUIER
 * combinacion de operandos tipados, con el DESTINO AL FINAL.
 *
 * Verificado con las sondas `q_arith3`/`matrix` y con `probe22`, que-midio ademas:
 *   `0@ = 10@ + 11@`     -> `8E 0A | 10@ | 11@ | 0@`
 *   `0@ = 1 + 2`         -> `8E 0A | int8 1 | int8 2 | 0@`
 *   `0@ = 1.0 + 2.0`     -> `8E 0A | float 1.0 | float 2.0 | 0@`   (sin coerción)
 *   `0@ = 10@ + 1.0`     -> `8E 0A | 10@ | float 1.0 | 0@`
 *   `20@ = 10@ + 11@`    -> `8E 0A | 10@ | 11@ | 20@`   (destino Float, origen int)
 *   `$INTG = 10@ + 11@`  -> `8E 0A | 10@ | 11@ | $INTG`  (destino global)
 *   `0@ = 10@ + $INTG`   -> `8E 0A | 10@ | $INTG | 0@`
 * Es decir: aqui no hay tabla de formas ni de familias, el opcode es el mismo y cada
 * operando lleva su propio type code.
 *
 * Lo que SI es una trampa: `0@ = 10@ + 11@ + 12@` (3 operandos) NO es un error visible,
 * sanny DESCARTA la linea entera en silencio (sonda `probe22`). El parser rechaza
 * cualquier expresion con mas de un operador por eso mismo.
 */
const BINARY_ASSIGN = { '+': 0x0a8e, '-': 0x0a8f, '*': 0x0a90, '/': 0x0a91 };

/**
 * Condiciones. El bit 0x8000 es la INVERSION: sanny lo pone en `<`, `<=` y `<>` y
 * nunca en `==`, `>=`, `>`. Los ids "directos" son los de `sa.json`; los invertidos
 * se obtienen con `| 0x8000` (p. ej. `>` de `10@ <= 5` = `0019 | 8000 = 8019`).
 *
 * Clave de forma: `<izquierda>:<derecha>`. La familia (int/float) la decide el LITERAL
 * cuando lo hay, y si no los tipos declarados: `10@ == 1.0` sale por la familia float
 * aunque `10@` sea Int (sonda `matrix3`), y al reves `20@ == 1` sale por la int.
 * Sanny NO coacciona y cuando los tipos no cuadran (Int vs Float en dos variables)
 * emite un 0x004D generico que pierde el operador, asi que aqui se RECHAZA.
 *
 * Solo hay celdas medidas. Las de float `var:lit`, `var:var`, `lvar:var` y `var:lvar`
 * no estan medidas -> se rechazan con EUNVERIFIED en vez de inventarlas.
 */
const CONDITION = {
  int: {
    'var:lit': { '==': 0x0038, '>=': 0x0028, '>': 0x0018, '<': 0x8028, '<=': 0x8018, '<>': 0x8038 },
    'lvar:lit': { '==': 0x0039, '>=': 0x0029, '>': 0x0019, '<': 0x8029, '<=': 0x8019, '<>': 0x8039 },
    'var:var': { '==': 0x003a, '>=': 0x002c, '>': 0x001c, '<': 0x802c, '<=': 0x801c, '<>': 0x803a },
    'lvar:lvar': { '==': 0x003b, '>=': 0x002d, '>': 0x001d, '<': 0x802d, '<=': 0x801d, '<>': 0x803b },
    'lvar:var': { '==': 0x003c, '>=': 0x002f, '>': 0x001f, '<': 0x802f, '<=': 0x801f, '<>': 0x803c },
    'var:lvar': { '==': 0x003c, '>=': 0x002e, '>': 0x001e, '<': 0x802e, '<=': 0x801e, '<>': 0x803c },
    'lit:var': { '==': 0x0038, '>=': 0x002a, '>': 0x001a, '<': 0x802a, '<=': 0x801a, '<>': 0x8038 },
    'lit:lvar': { '==': 0x0039, '>=': 0x002b, '>': 0x001b, '<': 0x802b, '<=': 0x801b, '<>': 0x8039 }
  },
  float: {
    'var:lit': { '==': 0x0042, '>=': 0x0030, '>': 0x0020, '<': 0x8030, '<=': 0x8020, '<>': 0x8042 },
    'lvar:lit': { '==': 0x0043, '>=': 0x0031, '>': 0x0021, '<': 0x8031, '<=': 0x8021, '<>': 0x8043 },
    'lvar:lvar': { '==': 0x0045, '>=': 0x0035, '>': 0x0025, '<': 0x8035, '<=': 0x8025, '<>': 0x8045 },
    'lit:var': { '==': 0x0042, '>=': 0x0032, '>': 0x0022, '<': 0x8032, '<=': 0x8022, '<>': 0x8042 },
    'lit:lvar': { '==': 0x0043, '>=': 0x0033, '>': 0x0023, '<': 0x8033, '<=': 0x8023, '<>': 0x8043 }
  }
};

/**
 * Las comparaciones cruzadas (local vs global) se NORMALIZAN: para `==` y `<>` sanny
 * pone siempre la global primero, y para `>=` `<=` `>` `<` respeta el orden escrito
 * con un par de opcodes distinto. Sonda `matrix5`.
 */
const CROSS_SCOPE_GLOBAL_FIRST = new Set(['==', '<>']);

/** Operadores que el parser acepta como separadores y su forma de inferencia. */
const COMPARISON_OPERATORS = new Set(['==', '<>', '>=', '<=', '>', '<']);
const ARITHMETIC_OPERATORS = new Set(['+', '-', '*', '/']);
const COMPOUND_OPERATORS = new Set(['+=', '-=', '*=', '/=']);

function signatureOf(id) {
  const sig = SIGNATURES[id];
  if (!sig) return null;
  if (sig.synthetic) {
    const err = new Error(`opcode 0x${id.toString(16).padStart(4, '0')} es interno del compilador`);
    err.code = 'EBADSYNTHETIC';
    throw err;
  }
  return sig;
}

function hasSignature(id) {
  return Object.prototype.hasOwnProperty.call(SIGNATURES, id);
}

/**
 * Kinds de emision para una linea IMD (`XXXX: ...`) construida sobre un entry de
 * sa.json (round-trip del main real 2026-10). Las reglas:
 *   - `label`         -> referencia `@nombre` (`01` + int32 con signo)
 *   - `string` y
 *     `gxt_key`       -> la FORMA la decide el TEXTO: `'X'` fija (09), `"X"`
 *                        variable (0E), `"X"/16` fija 16 (0F)
 *   - `string128`     -> stream crudo de 128 B
 *   - `arguments`     -> varargs: consume TODOS los operandos restantes + 00
 *   - `model_*` y el
 *     resto           -> escalar con type code (`value`)
 * Los outputs de sa.json van SIEMPRE al final como `target` crudos, que es el
 * orden del binario.
 */
const SA_KINDS = {
  label: 'label',
  string: 'str',
  gxt_key: 'str',
  string128: 'str128',
  arguments: '...'
};

function saInputKind(saType) {
  if (saType === 'arguments') return '...';
  if (SA_KINDS[saType]) return SA_KINDS[saType];
  return 'value';
}

function saSignatureKinds(entry) {
  const inputKinds = (entry.input || []).map((param) => saInputKind(param && param.type));
  const outputKinds = new Array((entry.output || []).length || 0).fill('target');
  return inputKinds.concat(outputKinds);
}

/** Firma de sa.json para un id RAW, con drop del bit 0x8000. */
function rawSaEntry(id, lookup) {
  if (!lookup) return null;
  const entry = lookup.commandById(id) || ((id & 0x8000) ? lookup.commandById(id & 0x7fff) : null);
  return entry || null;
}

module.exports = {
  SIGNATURES,
  INFERRED_ASSIGNMENT,
  VARIABLE_ASSIGNMENT,
  IF_LOGIC_BYTE,
  ifLogicByte,
  COMPOUND_ASSIGN,
  BINARY_ASSIGN,
  CONDITION,
  CROSS_SCOPE_GLOBAL_FIRST,
  COMPARISON_OPERATORS,
  ARITHMETIC_OPERATORS,
  COMPOUND_OPERATORS,
  signatureOf,
  hasSignature,
  saSignatureKinds,
  rawSaEntry
};
