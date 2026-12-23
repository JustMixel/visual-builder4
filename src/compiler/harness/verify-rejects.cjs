/*
 * M2 — Verificador de RECHAZOS: lo que sanny 4.2.0 no emite bien se tiene que
 * compilar a un error con codigo, nunca a bytes inventados (regla §8 del doc).
 *
 * No necesita `sanny.exe`: comprueba el contrato del parser/codegen (que se lance el
 * error prometido), no los bytes. Los bytes tienen su verificador, `verify-emit.cjs`.
 * Los casos marcados `RE` son los que el oráculo de `G:` descarta en silencio o
 * cuelga; el resto son errores de sintaxis obvios.
 *
 * Uso:
 *   node src/compiler/harness/verify-rejects.cjs
 */
'use strict';

const path = require('path');
const { compile } = require('../core/writer');
const { dataLookup } = require('./sanny.cjs');

const lookup = dataLookup(process.env.SB4_MODE || 'sa_sbl');
const FIXTURES = path.join(__dirname, 'fixtures');

const HEAD = [
  '{$CLEO .cs}',
  '0000: NOP',
  'var',
  '\t10@: Int',
  '\t20@: Float',
  '\t$INTG: Int',
  '\t$FLTG: Float',
  'end',
  ''
].join('\n');
const TAIL = '0A93: terminate_this_custom_script';

/** [etiqueta, cuerpo, codigo o texto que debe salir, nota] */
const CASES = [
  ['RE  if and con la condicion en la misma linea', 'if and 10@ == 5 then\n\t0001: wait 0\nend', 'EUNVERIFIED', 'sanny descarta esas condiciones'],
  ['RE  if or con la condicion en la misma linea', 'if or 10@ == 5 then\n\t0001: wait 0\nend', 'EUNVERIFIED', 'sanny descarta esas condiciones'],
  ['RE  if inline con else', 'if 10@ == 5 then\n\t0001: wait 0\nelse\n\t0001: wait 1\nend', 'EUNVERIFIED', 'sanny se cuelga'],
  ['RE  condicion Int vs Float', 'if 10@ == 20@ then\n\t0001: wait 0\nend', 'EUNVERIFIED', 'sanny emite un 004D que pierde el operador'],
  ['RE  compuesta con familias distintas', '$FLTG += $INTG', 'EUNVERIFIED', 'sanny descarta la linea'],
  ['RE  expresion con dos operadores', '0@ = 10@ + 11@ + 10@', 'un solo operador', 'sanny descarta la linea entera'],
  ['RE  identificador suelto sin resolver', '0A8C: write_memory 0x50000000 size 4 value NO_EXISTE virtual_protect 0', 'EUNRESOLVEDWORD', 'sanny descarta la linea en silencio (RE 2026-10, zz_words)'],
  ['    comparacion como sentencia', '10@ == 5', 'ECONDITIONHERE', null],
  ['    if de una linea sin "then"', 'if 10@ == 5\n\t0001: wait 0\nend', 'debe terminar en "then"', null],
  ['    expresion sin asignacion', '10@ 5', 'necesita el opcode explicito', null],
  ['    dos operadores de asignacion', '10@ = 11@ = 5', 'dos operadores de asignacion', null],
  ['    condicion con un solo operador', 'if 10@ == then\n\t0001: wait 0\nend', '2 operandos', null],
  ['RE  not delante de una linea xxxx:', 'if not 0038: 10@ == 5 then\n\t0001: wait 0\nend', 'EUNVERIFIED', 'sanny descarta la condicion en silencio'],
  ['RE  modelo "#NOMBRE?ID"', '20@ = Object.Create(#DYNAMITE?1654, 0.0, 0.0, 0.0)', 'EUNVERIFIED', 'sanny descarta "#NOMBRE?ID"'],
  ['RE  miembro con destino y sin salidas', '10@ = Streaming.RequestModel(#INFERNUS)', 'EUNVERIFIED', 'sanny descarta la linea'],
  ['RE  condicion member con destino', 'if\n\t10@ = Char.IsDead($INTG)\nthen\n\t0001: wait 0\nend', 'EUNVERIFIED', 'sanny descarta la linea'],
  ['RE  expresion dentro de un argumento', '20@ = Object.Create(#DYNAMITE + 1, 0.0, 0.0, 0.0)', 'EUNVERIFIED', 'sanny descarta la linea'],
  ['RE  argumentos por posicion y por nombre', '20@ = Object.Create(#DYNAMITE, x: 0.0, y: 0.0, z: 0.0)', 'EUNVERIFIED', 'sanny no mezcla las dos formas'],
  ['    member call con tokens de mas', 'Streaming.RequestModel(#INFERNUS) 0001: wait 0', 'una unica llamada', null],
  ['    miembro inexistente', 'NoSuch.Thing(1)', 'EUNKNOWNMEMBER', null],
  ['    modelo fuera de la tabla .ide', '20@ = Object.Create(#NO_EXISTE_MODEL, 0.0, 0.0, 0.0)', 'EUNRESOLVEDWORD', null],
  ['    miembro de enum inexistente', 'Char.SetNextDesiredMoveState(Bogus.State)', 'EUNRESOLVEDWORD', null],
  ['    {$INCLUDE} de un fichero que no existe', '{$INCLUDE no_existe_de_verdad.inc}', 'EINCLUDENOTFOUND', null],
  ['    {$INCLUDE} ciclico', '{$INCLUDE include/cycle_a.inc}', 'EINCLUDECYCLE', null]
];

/** Casos de `main.scm`: los `DEFINE` de cabecera solo aplican a ese contenedor. */
const SCM = (defines, body = "03A4: name_thread 'MAIN'\n:MAIN_LOOP\n0001: wait 250\n0002: jump @MAIN_LOOP") =>
  defines.join('\n') + '\n\n' + body + '\n';
const SCM_DEFINES = ['DEFINE MISSIONS 0', 'DEFINE EXTERNAL_SCRIPTS 0', 'DEFINE UNKNOWN_EMPTY_SEGMENT 0', 'DEFINE UNKNOWN_THREADS_MEMORY 0'];
const MAIN_CASES = [
  [
    'RE  DEFINE MISSIONS sin lineas DEFINE MISSION',
    SCM(['DEFINE MISSIONS 2', ...SCM_DEFINES.slice(1)]),
    'EUNVERIFIEDLAYOUT',
    'la cuenta no casa con las definiciones'
  ],
  [
    'RE  DEFINE MISSION a un label inexistente',
    SCM(['DEFINE MISSIONS 1', 'DEFINE MISSION 0 AT @NOPE', ...SCM_DEFINES.slice(1)]),
    'EUNVERIFIEDLAYOUT',
    'no hay ":NOPE" en el codigo'
  ],
  [
    'RE  DEFINE EXTERNAL_SCRIPTS sin DEFINE SCRIPT',
    SCM(['DEFINE MISSIONS 0', 'DEFINE EXTERNAL_SCRIPTS 2', ...SCM_DEFINES.slice(2)]),
    'EUNVERIFIEDLAYOUT',
    'sanny se cuelga si la cuenta no casa'
  ],
  [
    'RE  DEFINE SCRIPT a un label inexistente',
    SCM(['DEFINE MISSIONS 0', 'DEFINE EXTERNAL_SCRIPTS 1', 'DEFINE SCRIPT X AT @NOPE', ...SCM_DEFINES.slice(2)]),
    'EUNVERIFIEDLAYOUT',
    'no hay ":NOPE" en el codigo'
  ],
  [
    'RE  DEFINE EXTERNAL_SCRIPTS -1 con DEFINE SCRIPT',
    SCM(['DEFINE MISSIONS 0', 'DEFINE EXTERNAL_SCRIPTS -1', 'DEFINE SCRIPT X AT @X', 'DEFINE UNKNOWN_EMPTY_SEGMENT 0', 'DEFINE UNKNOWN_THREADS_MEMORY 0'],
      "03A4: name_thread 'MAIN'\n:MAIN_LOOP\n0001: wait 250\n0002: jump @MAIN_LOOP\n\n:X\n0001: wait 0"),
    'EUNVERIFIEDLAYOUT',
    '-1 no compila scripts externos'
  ],
  [
    'RE  DEFINE OBJECT sin DEFINE OBJECTS previo',
    SCM(['DEFINE OBJECT FOO', ...SCM_DEFINES]),
    'EUNVERIFIEDLAYOUT',
    'sanny se cuelga si DEFINE OBJECT precede a DEFINE OBJECTS'
  ],
  [
    'RE  DEFINE OBJECTS con valor no entero',
    SCM(['DEFINE OBJECTS foo', ...SCM_DEFINES]),
    'EUNVERIFIEDLAYOUT',
    'la cuenta debe ser un entero'
  ],
  [
    'RE  DEFINE OBJECTS < -1',
    SCM(['DEFINE OBJECTS -2', ...SCM_DEFINES]),
    'EUNVERIFIEDLAYOUT',
    'solo -1 o un entero >= 0'
  ],
  [
    '    Alloc sin parentesis',
    SCM(['Alloc $foo 5', ...SCM_DEFINES]),
    'sintaxis: Alloc',
    'el nombre debe ir entre parentesis'
  ],
  [
    '    Alloc con nombre que no es global',
    SCM(['Alloc(foo, 5)', ...SCM_DEFINES]),
    'Alloc espera una global',
    'el primer parametro debe ser $nombre'
  ],
  [
    '    Alloc sin la coma',
    SCM(['Alloc($foo + 5)', ...SCM_DEFINES]),
    'falta la coma',
    null
  ],
  [
    '    Alloc con indice negativo',
    SCM(['Alloc($foo, -1)', ...SCM_DEFINES]),
    'indice debe ser un entero >= 0',
    null
  ],
  [
    '    Alloc sin cerrar el parentesis',
    SCM(['Alloc($foo, 5 0', ...SCM_DEFINES]),
    'falta cerrar el parentesis',
    null
  ],
  [
    'RE  DEFINE OBJECTS fuera de orden',
    SCM(['DEFINE MISSIONS 0', 'DEFINE OBJECTS 2', ...SCM_DEFINES.slice(1)]),
    'EUNVERIFIEDLAYOUT',
    'OBJECTS debe ir antes que MISSIONS/EXTERNAL/UNKNOWN'
  ],
  [
    'RE  DEFINE OBJECTS con menos DEFINE OBJECT que ranuras',
    SCM(['DEFINE OBJECTS 3', 'DEFINE OBJECT FOO', ...SCM_DEFINES]),
    'EUNVERIFIEDLAYOUT',
    'con menos lineas que n, sanny corrompe la salida (pierde el codigo)'
  ]
];

let pass = 0;
let fail = 0;
function run(label, source, expected, note) {
  let code = null;
  let message = '';
  try {
    compile(source, { lookup, baseDir: FIXTURES });
  } catch (err) {
    code = err.code || null;
    message = err.message;
  }
  const ok = code === expected || message.includes(expected);
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}  [${code || 'sin code'}]${note ? '  — ' + note : ''}`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}  esperaba ${expected}, obtuvo ${code}: ${message}`);
  }
}
function runIncludeMap(label, source, expectedLine, expectedMessage) {
  let err = null;
  try {
    compile(source, { lookup, baseDir: FIXTURES });
  } catch (caught) {
    err = caught;
  }
  const file = err?.file;
  const message = err?.message || '';
  const ok = !!err
    && err.line === expectedLine
    && typeof file === 'string'
    && path.basename(file) === 'member_extra.inc'
    && message.includes(expectedMessage)
    && message.includes('include en');
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}  [${err.line} en ${path.basename(file)}]`);
  } else {
    fail++;
    console.log(`  FAIL  ${label}  esperaba linea ${expectedLine}, member_extra.inc y "${expectedMessage}", obtuvo linea ${err?.line}, ${file}: ${message}`);
  }
}
runIncludeMap('    include con error de member syntax', '{$INCLUDE include/member_extra.inc}\n', 3, 'unica llamada');
for (const [label, body, expected, note] of CASES) run(label, HEAD + body + '\n' + TAIL, expected, note);
for (const [label, source, expected, note] of MAIN_CASES) run(label, source, expected, note);

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
