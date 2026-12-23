/*
 * M1 — Writer de contenedores: `.cs` (CLEO headerless) y `main.scm` (header unificado SB4).
 *
 * `.cs` (goldens 01-06, 08-15): el binario empieza DIRECTO con el codigo, sin header,
 * y los labels se guardan como `-fileOffset` (§2.1).
 *
 * `main.scm` (golden 07): cadena de chunks `02 00 01 <GOTO u32>` — 1 chunk de cabecera
 * (id de juego 's' = 0x73) + 5 chunks de tabla (OBJECTS, MISSIONS, EXTERNAL_SCRIPTS,
 * UNKNOWN_EMPTY_SEGMENT, UNKNOWN_THREADS_MEMORY) + codigo. Los labels son
 * `+fileOffset` (§2.1).
 */
'use strict';

const { parse } = require('./parser');
const { build: buildSymbols } = require('./symbols');
const { generate } = require('./codegen');
const { writeExtraInfo } = require('./extra-info-writer');
const { preprocess } = require('./preprocessor');
const { desugarNamedLocals } = require('./named-locals');
const { T } = require('./lexer');

/** Identidad de objeto que sanny 4.2.0 escribe en el chunk OBJECTS. */
const DEFAULT_OBJECT_NAME = 'SANNY BUILDER 4.2.0';

/** Ancho del campo de nombre de objeto en el chunk OBJECTS (relleno con ceros, trunca). */
const OBJECT_NAME_FIELD = 24;

/**
 * Orden canonico de las secciones de cabecera de `main.scm`. Sanny procesa los `DEFINE`
 * como una lista ORDENADA: `DEFINE OBJECTS` tiene que ir antes que `MISSIONS`/
 * `EXTERNAL_SCRIPTS`/`UNKNOWN_*` (si va despues, lo IGNORA en silencio; y `UNKNOWN_*`
 * antes de `OBJECTS` lo cuelga). Sondas 2026-10 (`probe-objects7`). Aqui se exige orden
 * no decreciente y se rechaza lo demas (§8) en vez de reproducir el silencio de sanny.
 */
const DEFINE_SECTION_ORDER = {
  OBJECTS: 0,
  OBJECT: 0,
  MISSIONS: 1,
  MISSION: 1,
  EXTERNAL_SCRIPTS: 2,
  SCRIPT: 2,
  UNKNOWN_EMPTY_SEGMENT: 3,
  UNKNOWN_THREADS_MEMORY: 4
};

/** Nombre del stub que sanny anade SIEMPRE al final de EXTERNAL_SCRIPTS (salvo -1). */
const AAA_SCRIPT_NAME = 'AAA';

/** Tamano del cuerpo del stub "AAA" en script.img (su contenido varia, ver abajo). */
const AAA_SCRIPT_SIZE = 8;

/**
 * Cuerpo del stub "AAA": `u32 (4 * globalSlots)` + `u32 UNKNOWN_THREADS_MEMORY`, igual
 * que el chunk THREADS. El primer dword es el TAMANO EN BYTES del espacio de variables
 * globales (= 4 * globalSlots); con 0 globales son 4 dwords = 16 (el `0x10` que se creia
 * constante). Sondas 2026-10 (`probe-aaa`, fixtures 34/35): con THREADS_MEMORY 0/2/5/9
 * el unico dword que cambia aparte del primero es el segundo.
 */
function aaaScriptBody(threadsMemory, globalSlots) {
  return Buffer.concat([u32(4 * (globalSlots || 4)), u32(threadsMemory | 0)]);
}

/** Tamano de sector de una IMG (`script.img`): 2048 bytes. */
const IMG_SECTOR = 2048;

/** `u32` little-endian. */
function u32(value) {
  return Buffer.from([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]);
}

/** `u16` little-endian. */
function u16(value) {
  return Buffer.from([value & 0xff, (value >>> 8) & 0xff]);
}

/** Texto latino1 rellenado con ceros hasta `size` bytes (los nombres de SB son campos de tamano fijo). */
function fixedText(text, size) {
  const buf = Buffer.alloc(size);
  Buffer.from(String(text), 'latin1').copy(buf, 0, 0, size);
  return buf;
}

/**
 * Cuerpos de los 5 chunks de tabla de un `main.scm` VACIO (0 missions, 0 external
 * scripts) tal y como los emite SB 4.2.0 (golden 07, 1 unico muestreo).
 *
 * El layout de MISSIONS != 0 esta verificado byte-exacto (sondas + fixture
 * `24_scm_missions`): A/B/labels se derivan de los offsets que `codegen` enlaza a los
 * labels `:nombre` referenciados por `DEFINE MISSION ... AT @nombre`. EXTERNAL_SCRIPTS se
 * deriva de `opts.externalPlan` (fixtures 26/27). OBJECTS se deriva de `opts.objectNames`
 * (fixtures 30-33): ver el comentario de la seccion 0. Ver §6.5 del doc.
 */
const SCM_TABLE_SECTIONS = [
  // 0 = OBJECTS: u32 count, count x nombre(24 B, relleno/truncado). La entrada 0 es
  //   SIEMPRE el rotulo del compilador (`DEFAULT_OBJECT_NAME`); las lineas
  //   `DEFINE OBJECT ...` rellenan las entradas 1..count-1 (la PRIMERA linea se pisa por
  //   el rotulo, comportamiento medido de sanny). Sondas 2026-10 (`probe-objects*`):
  //   `DEFINE OBJECTS n` -> count = n (n=0 -> 1, n=-1 -> 0/sin entradas). Ver §6.5.
  (opts) => {
    const names = opts.objectNames ? opts.objectNames : [DEFAULT_OBJECT_NAME];
    return Buffer.concat([Buffer.from([0x00]), u32(names.length), ...names.map((name) => fixedText(name, OBJECT_NAME_FIELD))]);
  },
  // 1 = MISSIONS: u32 A, u32 B, u16 count, u16 exclusive, u32 D, count x u32 labels.
  //   A = offset absoluto del primer label de mision (o del bloque extra info si no
  //       hay misiones). B = tamano de la mision MAS GRANDE (0 sin misiones).
  //   count = numero de misiones; exclusive = misiones "exclusivas" (sanny 4.2.0 emite 0).
  //   labels[i] = offset absoluto del label de la mision i (orden de POSICION).
  //   D = mayor numero de variables LOCALES de una mision = (indice de local mas alto
  //       usado en el bloque de esa mision) + 1; 0 sin misiones. El bloque de una mision va
  //       de su label al label de la mision siguiente (la ultima hasta el fin del codigo);
  //       los labels internos NO lo cortan y los locales del hilo principal no cuentan.
  //       Medido 2026-10 (sondas `probe-d5..7`): gap {0@,5@} -> 6; sin misiones -> 0;
  //       dos misiones -> max; label anidado con 9@ -> 10. Real: SD (17 misiones) -> 218,
  //       main.scm de SA (135) -> 964. Ver §6.5.
  (opts) => {
    const plan = opts.missionPlan || { a: 0, b: 0, d: 0, labels: [] };
    const labels = plan.labels || [];
    return Buffer.concat([
      Buffer.from([0x01]),
      u32(plan.a | 0),
      u32(plan.b | 0),
      u16(labels.length),
      u16(plan.exclusive | 0),
      u32(plan.d | 0),
      ...labels.map((label) => u32(label | 0))
    ]);
  },
  // 2 = EXTERNAL_SCRIPTS: u32 A, u32 count, count x [nombre(20) + u32 X + u32 C].
  //   Los scripts van en el MISMO orden que sus `DEFINE SCRIPT`; se anade siempre un
  //   stub "AAA" (X=0, C=8) al final. `EXTERNAL_SCRIPTS -1` -> count 0 y sin entradas
  //   (ni AAA ni script.img). A = mayor C de los scripts REALES (excluye AAA). X = offset
  //   ABSOLUTO que el label del script tenia ANTES de extraerlo a script.img (es decir,
  //   codeStart + codigo principal + suma de tamanos de los scripts anteriores). El campo
  //   de nombre es de 20 bytes, como el de OBJECTS. Verificado con sondas 2026-10.
  (opts) => {
    const plan = opts.externalPlan || { a: 0, entries: [{ name: 'AAA', x: 0, size: 8 }] };
    const entries = plan.entries || [];
    return Buffer.concat([
      Buffer.from([0x02]),
      u32(plan.a | 0),
      u32(entries.length),
      ...entries.map((entry) => Buffer.concat([fixedText(entry.name, 20), u32(entry.x | 0), u32(entry.size | 0)]))
    ]);
  },
  // 3 = UNKNOWN_EMPTY_SEGMENT: u32 = DEFINE UNKNOWN_EMPTY_SEGMENT.
  (opts) => Buffer.concat([Buffer.from([0x03]), u32(opts.emptySegment)]),
  // 4 = UNKNOWN_THREADS_MEMORY: u32 (4 * espacio de globales), u32 = DEFINE UNKNOWN_THREADS_MEMORY.
  //   El primer u32 es el tamano en bytes del espacio de variables globales del chunk 0
  //   (fixtures 34/35): 16 con 0 globales (= 4 dwords), 820 con 205, 43804 con 10951.
  (opts) => Buffer.concat([Buffer.from([0x04]), u32(4 * (opts.globalSlots || 4)), u32(opts.threadsMemory)])
];

const CHUNK_MARK = Buffer.from([0x02, 0x00, 0x01]);

class WriterError extends Error {
  constructor(message, line) {
    super(line ? `${message} (linea ${line})` : message);
    this.line = line;
  }
}

/** Escanea las directivas que determinan el contenedor y el extra info. */
function readDirectives(ast) {
  const result = { format: 'main', extension: '.scm', noSource: false, defines: [] };
  for (const node of ast) {
    if (node.kind === 'define') {
      result.defines.push(node);
      continue;
    }
    if (node.kind !== 'directive') continue;
    const name = node.name;
    if (name === 'CLEO') {
      result.format = 'cleo';
      result.extension = String(node.args[0] || '.cs');
    } else if (name === 'EXTERNAL') {
      result.format = 'external';
      result.extension = '.scm';
    } else if (name === 'NOSOURCE') {
      result.noSource = true;
    } else if (name === 'VERSION') {
      // Deprecado desde 3.1.0 y sin efecto en el binario: se acepta y se ignora.
    } else if (name === 'OPCODE') {
      // Sin efecto en el binario (RE 2026-10: con y sin `{$OPCODE 0x1234}` sanny
      // emite bytes identicos, lo mismo que `{$VERSION}`): se acepta y se ignora.
    } else if (name === 'USE') {
      // {$USE ...}: sin efecto en el codigo (RE probe-use: en .cs solo alarga el
      // chunk SRC —que ya sale del fuente original—; en main.scm habilita las DMA,
      // que aqui estan siempre habilitadas). Se acepta y se ignora.
    } else {
      const err = new WriterError(`directiva "$${name}" sin soporte en M1; implementarla antes de compilar`, node.line);
      err.code = 'EUNSUPPORTEDDIRECTIVE';
      throw err;
    }
  }
  return result;
}

/**
 * Traduce los `DEFINE` de un `main.scm` a los valores de los chunks de tabla.
 *
 * Medido (2026-10, sondeo `probe-define.cjs`): `DEFINE UNKNOWN_EMPTY_SEGMENT <n>` fija
 * el u32 de la seccion 3 y `DEFINE UNKNOWN_THREADS_MEMORY <n>` el SEGUNDO u32 de la
 * seccion 4. `DEFINE MISSIONS`/`EXTERNAL_SCRIPTS` con valor != 0 y `DEFINE OBJECT`
 * **cuelgan a sanny** (necesitan definiciones reales de mision/objeto): sin una muestra
 * byte-exacta se rechazan con `EUNVERIFIEDLAYOUT` (§8).
 */
function readDefineSettings(defines) {
  const settings = {
    emptySegment: 0,
    threadsMemory: 0,
    missions: [],
    missionCount: null,
    externalCount: null,
    scripts: [],
    objectCount: null,
    objects: [],
    seenObjects: false,
    objectNames: [DEFAULT_OBJECT_NAME]
  };
  let lastSection = -1;
  for (const node of defines) {
    const name = String(node.name || '').toUpperCase();
    const value = node.value;
    const section = DEFINE_SECTION_ORDER[name];
    if (section !== undefined) {
      if (section < lastSection) {
        const err = new WriterError(
          `los "DEFINE" de cabecera van en orden OBJECTS -> MISSIONS -> EXTERNAL_SCRIPTS -> UNKNOWN_*; "${node.keyword} ${node.name}" aparece fuera de orden (sanny lo ignoraria o se colgaria)`,
          node.line
        );
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      lastSection = section;
    }
    if (name === 'UNKNOWN_EMPTY_SEGMENT' || name === 'UNKNOWN_THREADS_MEMORY') {
      if (value !== '' && !/^\d+$/.test(value)) {
        const err = new WriterError(`${node.keyword} ${node.name} esperaba un entero, no "${value}"`, node.line);
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      const parsed = value === '' ? 0 : parseInt(value, 10);
      if (name === 'UNKNOWN_EMPTY_SEGMENT') settings.emptySegment = parsed;
      else settings.threadsMemory = parsed;
      continue;
    }
    if (name === 'MISSIONS') {
      settings.missionCount = readUint(node);
      continue;
    }
    if (name === 'MISSION') {
      settings.missions.push({ label: readLabelRef(node), line: node.line });
      continue;
    }
    if (name === 'EXTERNAL_SCRIPTS') {
      // Acepta -1 (no compilar AAA) ademas de 0/N.
      if (!/^-?\d+$/.test(value)) {
        const err = new WriterError(`${node.keyword} ${node.name} esperaba un entero (-1 o >= 0), no "${value}"`, node.line);
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      settings.externalCount = parseInt(value, 10);
      continue;
    }
    if (name === 'SCRIPT') {
      settings.scripts.push({ name: value, label: readLabelRef(node), line: node.line });
      continue;
    }
    if (name === 'OBJECTS') {
      if (!/^-?\d+$/.test(value)) {
        const err = new WriterError(`${node.keyword} ${node.name} esperaba un entero (-1 o >= 0), no "${value}"`, node.line);
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      settings.objectCount = parseInt(value, 10);
      if (settings.objectCount < -1) {
        const err = new WriterError(`DEFINE OBJECTS ${settings.objectCount} solo admite -1 o un entero >= 0`, node.line);
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      settings.seenObjects = true;
      continue;
    }
    if (name === 'OBJECT') {
      if (!settings.seenObjects) {
        const err = new WriterError('"DEFINE OBJECT ..." sin un "DEFINE OBJECTS <n>" anterior: sanny se cuelga con esa combinacion', node.line);
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      // Sanny usa el PRIMER token tras OBJECT como nombre (no normaliza espacios) y lo
      // escribe tal cual, incluidas comillas si las hay (`DEFINE OBJECT "X"` -> `"X"`).
      const token = (node.tokens || [])[1];
      let objectName = value;
      if (token && token.kind === T.GXT) objectName = `'${token.value}'`;
      else if (token && token.kind === T.STRING) objectName = `"${token.value}"`;
      settings.objects.push({ name: objectName, line: node.line });
      continue;
    }
    if (value && !/^0+$/.test(value)) {
      const err = new WriterError(
        `"${node.keyword} ${node.name} ${value}" no tiene un golden byte-exacto: solo MISSIONS/EXTERNAL_SCRIPTS/OBJECTS estan verificados (con sus "DEFINE MISSION/SCRIPT/OBJECT")`,
        node.line
      );
      err.code = 'EUNVERIFIEDLAYOUT';
      throw err;
    }
  }
  if (settings.missionCount !== null && settings.missionCount !== settings.missions.length) {
    const err = new WriterError(
      `DEFINE MISSIONS ${settings.missionCount} no casa con las ${settings.missions.length} linea(s) "DEFINE MISSION ... AT @label"`,
      null
    );
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  }
  // Sin directiva, sanny usa -1 (RE 2026-10, fixture zz_and256: un main sin DEFINEs
  // decompila como `DEFINE EXTERNAL_SCRIPTS -1`, sin AAA ni script.img).
  const externalCount = settings.externalCount === null ? -1 : settings.externalCount;
  if (externalCount === -1) {
    if (settings.scripts.length) {
      const err = new WriterError('DEFINE EXTERNAL_SCRIPTS -1 no admite lineas "DEFINE SCRIPT ... AT @label"', null);
      err.code = 'EUNVERIFIEDLAYOUT';
      throw err;
    }
  } else if (externalCount < 0) {
    const err = new WriterError(`DEFINE EXTERNAL_SCRIPTS ${externalCount} solo admite -1 o un entero >= 0`, null);
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  } else if (externalCount !== settings.scripts.length) {
    const err = new WriterError(
      `DEFINE EXTERNAL_SCRIPTS ${externalCount} no casa con las ${settings.scripts.length} linea(s) "DEFINE SCRIPT ... AT @label"`,
      null
    );
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  }
  settings.externalCount = externalCount;

  // OBJECTS: la entrada 0 es SIEMPRE el rotulo; las lineas `DEFINE OBJECT` llenan las
  // entradas 1..n-1 (la primera se pisa con el rotulo, medido). n=0 -> 1 (rotulo solo),
  // n=-1 -> 0 entradas. Longitudes fijas (24 B), asi que el header es determinista.
  if (settings.objectCount === null) {
    settings.objectNames = [DEFAULT_OBJECT_NAME];
  } else if (settings.objectCount === -1) {
    settings.objectNames = [];
  } else {
    // Medido: si hay menos lineas `DEFINE OBJECT` que ranuras (n >= 1), sanny reserva n
    // entradas, deja huecos sin rellenar y emite un binario corrupto: pierde el codigo
    // del hilo principal y la seccion EXTERNAL_SCRIPTS baja a count=0. No reproducible
    // como byte-exacto -> se rechaza (§8). Lineas de mas se truncan (sanny toma las n-1).
    if (settings.objectCount >= 1 && settings.objects.length < settings.objectCount) {
      const err = new WriterError(
        `DEFINE OBJECTS ${settings.objectCount} espera ${settings.objectCount} linea(s) "DEFINE OBJECT ..." (hubo ${settings.objects.length}): con menos, sanny corrompe la salida (pierde el codigo)`,
        null
      );
      err.code = 'EUNVERIFIEDLAYOUT';
      throw err;
    }
    const count = Math.max(settings.objectCount, 1);
    settings.objectNames = [];
    for (let i = 0; i < count; i++) {
      settings.objectNames.push(i === 0 ? DEFAULT_OBJECT_NAME : settings.objects[i] ? settings.objects[i].name : '');
    }
  }
  return settings;
}

/** Acumula los tokens `#MODELO` del AST en orden de aparicion (incluye scripts externos). */
function collectModelTokens(value, out) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectModelTokens(item, out);
    return;
  }
  if (value.kind === T.MODEL) {
    out.push(value);
    return;
  }
  for (const key of Object.keys(value)) {
    if (key === 'line' || key === 'col' || key === 'at') continue;
    collectModelTokens(value[key], out);
  }
}

/**
 * Completa la tabla `DEFINE OBJECTS` de un `main.scm` con los modelos que sanny
 * auto-anade (RE 2026-10, `probe-multifile-models*`):
 *   - modelos de `default.dat` (default/vehicles/peds.ide) -> id NUMERICO, no entran;
 *   - modelos del resto de la configuracion IDE -> se apenden a la tabla y se emiten
 *     con indice NEGATIVO (`-posicion`);
 *   - nombres que no existen en ningun `.ide` -> no se apenden (codegen da
 *     `EUNRESOLVEDWORD`, en vez del id basura que emite sanny).
 * El orden es el de primer uso en el fuente (incluidos misiones y scripts externos).
 */
function prepareObjectModels(ast, settings, lookup) {
  const index = new Map();
  for (let i = 1; i < settings.objectNames.length; i += 1) {
    const name = settings.objectNames[i];
    if (name) index.set(String(name).toUpperCase(), -i);
  }
  if (lookup) {
    const tokens = [];
    collectModelTokens(ast, tokens);
    const seen = new Set();
    for (const token of tokens) {
      if (!token.hash || token.id !== null) continue;
      const key = token.name.toUpperCase();
      if (seen.has(key) || index.has(key)) continue;
      seen.add(key);
      if (lookup.isDefaultModel(key)) continue;
      if (lookup.modelId(key) === null) continue;
      settings.objectNames.push(key);
      index.set(key, -(settings.objectNames.length - 1));
    }
  }
  settings.objectModelIndex = index;
}

/** Entero no negativo del segundo token de un `DEFINE` (`DEFINE MISSIONS 3`). */
function readUint(node) {
  const value = node.value;
  if (value === '' || !/^\d+$/.test(value)) {
    const err = new WriterError(`${node.keyword} ${node.name} esperaba un entero no negativo, no "${value}"`, node.line);
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  }
  return parseInt(value, 10);
}

/** La referencia `@label` de `DEFINE MISSION 0 AT @M0` / `DEFINE SCRIPT X AT @S0`. */
function readLabelRef(node) {
  const ref = (node.tokens || []).find((token) => token.kind === T.LABEL_REF);
  if (!ref) {
    const err = new WriterError(`${node.keyword} ${node.name} esperaba "AT @label"`, node.line);
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  }
  return ref.name;
}

/**
 * Traduce las misiones definidas a la seccion MISSIONS del header. `labels` es el mapa
 * `nombre -> offset relativo al codigo` que devuelve `codegen`; aqui se pasa a offset
 * absoluto de fichero sumando la longitud del header. `localUses` es la lista
 * `{ index, offset }` de usos de variables locales (offset relativo al codigo) que
 * devuelve `codegen`, y sirve para calcular D.
 *
 * Layout medido (sondas 2026-10 + fixture 24): los offsets de mision se ordenan por
 * POSICION en el codigo (no por orden de `DEFINE`). A = offset absoluto del primer label
 * (= offset del bloque extra info si no hay misiones). B = tamano de la mision MAS
 * GRANDE (una mision va de su label al label siguiente; la ultima hasta el fin del
 * codigo). D = mayor numero de locales de una mision (ver `SCM_TABLE_SECTIONS[1]`).
 */
function computeMissionPlan(missions, labels, prefixLength, codeLength, localUses) {
  const payloadLength = prefixLength + codeLength;
  if (!missions.length) return { a: payloadLength, b: 0, d: 0, labels: [] };
  const offsets = missions
    .map((mission) => {
      const offset = labels.get(mission.label);
      if (offset === undefined) {
        const err = new WriterError(
          `"DEFINE MISSION ... AT @${mission.label}" no tiene un ":${mission.label}" en el codigo`,
          mission.line
        );
        err.code = 'EUNVERIFIEDLAYOUT';
        throw err;
      }
      return offset;
    })
    .sort((a, b) => a - b);
  let largest = 0;
  for (let i = 0; i < offsets.length - 1; i++) largest = Math.max(largest, offsets[i + 1] - offsets[i]);
  largest = Math.max(largest, codeLength - offsets[offsets.length - 1]);

  // D = mayor (indice de local mas alto + 1) entre los bloques de mision; los locales del
  // hilo principal (antes del primer label de mision) no cuentan. Quirk medido: sanny
  // solo actualiza D con indices > 0, asi que una mision que solo usa `0@` deja D=0
  // (sondas `probe-d0`, 2026-10). Un indice 1 da 2, etc.
  const uses = localUses || [];
  let d = 0;
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : codeLength;
    let maxIndex = -1;
    for (const use of uses) {
      if (use.offset >= start && use.offset < end && use.index > maxIndex) maxIndex = use.index;
    }
    if (maxIndex > 0) d = Math.max(d, maxIndex + 1);
  }
  return {
    a: prefixLength + offsets[0],
    b: largest,
    d,
    labels: offsets.map((offset) => prefixLength + offset)
  };
}

/**
 * Parte el AST en el codigo PRINCIPAL y un segmento por cada `DEFINE SCRIPT ... AT @label`.
 *
 * Sanny extrae los scripts externos del `main.scm` (su cuerpo se emite en `script.img`,
 * sonda 2026-10: WITH_EXTERNAL codeLen=44 vs NO_EXTERNAL=59) y cada uno se compila como
 * una unidad aparte con labels NEGATIVOS y base 0 (ver `trader.scm`:
 * `4d 00 01 f5 ff ff ff` = salto a offset 11). Aqui se reproduce esa particion: el
 * segmento de un script va de su label `:nombre` hasta el label del SIGUIENTE script
 * (los labels internos NO lo cortan), y todo lo anterior es el codigo principal.
 *
 * Limitacion documentada: los bloques `DEFINE SCRIPT` deben ser lo ULTIMO del fuente; si
 * hay codigo principal despues de un script se rechaza.
 */
function splitExternalScripts(ast, scripts, missions) {
  const wanted = new Map(scripts.map((script) => [script.label, script]));
  const indices = [];
  ast.forEach((node, index) => {
    if (node.kind === 'label' && wanted.has(node.name)) indices.push(index);
  });
  if (indices.length !== scripts.length) {
    const found = new Set(indices.map((index) => ast[index].name));
    const missing = scripts.find((script) => !found.has(script.label));
    const err = new WriterError(
      `"DEFINE SCRIPT ${missing.name} AT @${missing.label}" no tiene un ":${missing.label}" en el codigo`,
      missing.line
    );
    err.code = 'EUNVERIFIEDLAYOUT';
    throw err;
  }
  const first = indices[0];
  // Los labels de mision tienen que quedar ANTES del primer script externo (sanny los
  // trata como parte del codigo principal; uno despues se colaria en el script).
  for (const mission of missions || []) {
    const at = ast.findIndex((node) => node.kind === 'label' && node.name === mission.label);
    if (at >= first) {
      const err = new WriterError(
        `"DEFINE MISSION ... AT @${mission.label}" queda despues de un script externo; los "DEFINE SCRIPT ... AT @label" deben ir al final`,
        mission.line
      );
      err.code = 'EUNVERIFIEDLAYOUT';
      throw err;
    }
  }
  const segments = indices.map((index, k) => ({
    label: ast[index].name,
    ast: ast.slice(index, indices[k + 1] === undefined ? ast.length : indices[k + 1])
  }));
  return { mainAst: ast.slice(0, first), segments };
}

/**
 * Seccion EXTERNAL_SCRIPTS a partir de los tamanos de cada script externo y del flag
 * `EXTERNAL_SCRIPTS`. `bodies` es un mapa `label -> Buffer` del cuerpo compilado y
 * `offsets` un mapa `label -> offset absoluto` (el que el label tenia ANTES de extraerlo,
 * que es lo que sanny guarda en el campo X). Inspirado en `computeMissionPlan`.
 */
function computeExternalPlan(scripts, bodies, externalCount, offsets, noStub) {
  if (externalCount === -1 || noStub) return { a: 0, entries: [] };
  let max = 0;
  const entries = scripts.map((script) => {
    const body = bodies.get(script.label);
    if (body === undefined) {
      const err = new WriterError(`"DEFINE SCRIPT ${script.name} AT @${script.label}" sin cuerpo compilado`, script.line);
      err.code = 'EUNVERIFIEDLAYOUT';
      throw err;
    }
    max = Math.max(max, body.length);
    return { name: script.name, x: offsets.get(script.label) || 0, size: body.length };
  });
  entries.push({ name: AAA_SCRIPT_NAME, x: 0, size: AAA_SCRIPT_SIZE });
  return { a: max, entries };
}

/**
 * Construye `script.img`: una IMG `VER2` con una entrada por script externo + el stub
 * `aaa.scm`. Las IMG ordenan las entradas ALFABETICAMENTE (no en orden de definicion) y
 * cada cuerpo ocupa sectores de 2048 bytes (minimo 1, incluso vacio). Sondas 2026-10 +
 * `script.img` real del juego (`phone.scm` = 53414 B -> 27 sectores).
 */
function buildScriptImage(scripts, bodies, aaaBody) {
  const entries = scripts.map((script) => ({
    name: `${script.name.toLowerCase()}.scm`,
    body: bodies.get(script.label)
  }));
  if (aaaBody) entries.push({ name: `${AAA_SCRIPT_NAME.toLowerCase()}.scm`, body: aaaBody });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let sector = Math.ceil((8 + entries.length * 32) / IMG_SECTOR);
  for (const entry of entries) {
    const count = Math.max(1, Math.ceil(entry.body.length / IMG_SECTOR));
    entry.offset = sector;
    entry.sectors = count;
    sector += count;
  }
  const image = Buffer.alloc(sector * IMG_SECTOR);
  image.write('VER2', 0, 'latin1');
  u32(entries.length).copy(image, 4);
  entries.forEach((entry, index) => {
    const at = 8 + index * 32;
    u32(entry.offset).copy(image, at);
    u32(entry.sectors).copy(image, at + 4);
    fixedText(entry.name, 24).copy(image, at + 8);
    entry.body.copy(image, entry.offset * IMG_SECTOR);
  });
  return image;
}

/**
 * Header unificado SB4: 1 chunk de cabecera + los 5 chunks de tabla.
 * Cada chunk es `02 00 01 <GOTO u32>` y su GOTO apunta al INICIO del chunk siguiente;
 * el GOTO del ultimo apunta al inicio del codigo (golden 07).
 */
function buildUnifiedHeader(options) {
  const settings = typeof options === 'string' ? { objectName: options } : options || {};
  const tableOptions = {
    objectNames: settings.objectNames || (settings.objectName ? [settings.objectName] : [DEFAULT_OBJECT_NAME]),
    emptySegment: settings.emptySegment || 0,
    threadsMemory: settings.threadsMemory || 0,
    globalSlots: settings.globalSlots || 4,
    missionPlan: settings.missionPlan || { a: 0, b: 0, d: 0, labels: [] },
    externalPlan: settings.externalPlan || { a: 0, entries: [{ name: AAA_SCRIPT_NAME, x: 0, size: AAA_SCRIPT_SIZE }] }
  };
  const bodies = [
    // chunk de cabecera: 's' (SA) + el espacio de variables globales: `max(4, maxSlot+3)`
    // dwords a cero. Con 0 globales son 4 dwords (17 B de cuerpo), el minimo.
    Buffer.concat([Buffer.from([0x73]), Buffer.alloc(4 * (settings.globalSlots || 4))]),
    ...SCM_TABLE_SECTIONS.map((build) => build(tableOptions))
  ];
  const starts = [];
  let offset = 0;
  for (const body of bodies) {
    starts.push(offset);
    offset += CHUNK_MARK.length + 4 + body.length;
  }
  starts.push(offset); // inicio del codigo
  const chunks = bodies.map((body, i) => Buffer.concat([CHUNK_MARK, u32(starts[i + 1]), body]));
  const header = Buffer.concat(chunks);
  if (header.length !== offset) throw new WriterError('el header unificado no cuadra internamente');
  return header;
}

/**
 * Compila un fuente SB completo.
 *
 * @param {string} source
 * @param {object} [options] { objectName, addExtraInfo, lookup, baseDir, includePaths }
 *   `lookup` es la tabla de `core/lookup.js` (sa.json + SCM.INI + enums + constantes).
 *   Es opcional: sin el solo se pueden emitir operandos que no necesiten resolver un
 *   identificador suelto (`true`/`false` y demas constantes van ahi).
 *   `baseDir` es el directorio del fuente (para `{$INCLUDE}` relativos) e `includePaths`
 *   las demas carpetas de busqueda (modo, raiz de SB, carpeta del juego).
 * @returns {{buffer: Buffer, code: Buffer, format: string, extension: string,
 *   headerLength: number, stats: object, ast: object[], symbols: object,
 *   image: ?{name: string, buffer: Buffer}}}
 *   `image` es el `script.img` (IMG con los scripts externos) que sanny escribe junto a
 *   un `main.scm`; `null` en `.cs` y con `DEFINE EXTERNAL_SCRIPTS -1`.
 *   `stats` alimenta el report de compilacion de la extension (solo con backend
 *   `own`): `format`, `mainSize` (len del codigo), `headerLength`, `globalSlots`,
 *   `missions`/`externals` (`null` fuera de `main.scm`) con `count`/`largest`/`locals`.
 */
/**
 * Reescribe el número de línea de un error del texto expandido al fichero real.
 * El parser solo ve líneas expandidas; sin este paso un error dentro de un
 * `{$INCLUDE}` aparece como "línea 53951" aunque el documento abierto tenga una
 * sola línea con la directiva.
 */
function remapLineError(err, lineMap) {
  if (!err || typeof err.line !== 'number' || !lineMap) return;
  const expandedLine = err.line;
  const entry = lineMap[expandedLine - 1];
  if (!entry) return;
  err.line = entry.line;
  if (entry.file) err.file = entry.file;
  if (typeof err.message !== 'string') return;
  const match = /\s*\(linea (\d+)(, col \d+)?\)$/.exec(err.message);
  if (!match || Number(match[1]) !== expandedLine) return;
  let where = ` (linea ${entry.line}${match[2] || ''}`;
  if (entry.file) where += ` de ${entry.file}`;
  if (entry.origin && entry.origin.line) {
    if (entry.origin.file) where += `, include en ${entry.origin.file}:${entry.origin.line}`;
    else where += `, include en linea ${entry.origin.line}`;
  }
  err.message = err.message.slice(0, match.index) + where + ')';
}

function compile(source, options) {
  const settings = options || {};
  // Las inclusiones se resuelven a nivel de texto ANTES de parsear (§3).
  const preprocessed = preprocess(source, {
    baseDir: settings.baseDir,
    includePaths: settings.includePaths,
    includeOnce: settings.includeOnce
  });
  const expanded = String(preprocessed);
  const lineMap = preprocessed.lineMap;
  const namedTypes = new Map();
  const namedTypesByLine = new Map();
  let desugared;
  try {
    desugared = desugarNamedLocals(expanded, {
      onLocalType: (slot, type) => {
        const key = `${slot}@`;
        const prev = namedTypes.get(key);
        if (prev === undefined) namedTypes.set(key, type);
        else if (prev !== type) namedTypes.set(key, '');
      },
      onLineTypes: (line, types) => {
        if (types.size) namedTypesByLine.set(line, types);
      }
    });
  } catch (err) {
    remapLineError(err, lineMap);
    throw err;
  }
  let ast;
  try {
    ast = parse(desugared, settings.lookup || null);
  } catch (err) {
    remapLineError(err, lineMap);
    throw err;
  }
  const directives = readDirectives(ast);
  const symbols = buildSymbols(ast, settings.lookup || null);
  for (const [key, type] of namedTypes) {
    if (type) symbols.declaredTypes.set(key, type);
  }
  symbols.localTypesByLine = namedTypesByLine;

  const isMain = directives.format === 'main';
  const defineSettings = isMain ? readDefineSettings(directives.defines) : null;
  if (defineSettings) prepareObjectModels(ast, defineSettings, settings.lookup || null);

  // Alloc o {$USE ...} ANTES del primer DEFINE: sanny trata el main.scm como si no
  // tuviera scripts externos (EXTERNAL count=0, sin AAA ni script.img). RE 2026-10
  // (probe-alloc-ext2): Alloc/USE despues o entre DEFINEs no tiene este efecto.
  let cleoTopLevel = false;
  if (isMain) {
    for (const node of ast) {
      if (node.kind === 'define') break;
      if (node.kind === 'alloc' || (node.kind === 'directive' && node.name === 'USE')) {
        cleoTopLevel = true;
        break;
      }
    }
  }

  // El header se calcula ANTES del codigo porque su longitud es el `codeBase` que
  // necesitan los labels de un `main.scm` (offsets absolutos de fichero). La longitud
  // del header solo depende del NUMERO de misiones/scripts externos, no de sus datos,
  // asi que se mide con planes de relleno y luego se reescribe con los valores reales
  // (el `codegen` enlaza cada `:label` a su offset relativo al codigo).
  const headerOptions = { ...defineSettings, globalSlots: symbols.globalSlotCount };
  if (settings.objectName !== undefined && settings.objectName !== null) {
    // `objectName` reemplaza SOLO el rotulo (entrada 0 de OBJECTS), como el nombre del
    // compilador en la config de sanny: las entradas `DEFINE OBJECT` del fuente se
    // conservan (sus indices no cambian, la entrada 0 nunca es un model ref).
    const names = (defineSettings && Array.isArray(defineSettings.objectNames) && defineSettings.objectNames.length
      ? defineSettings.objectNames.slice()
      : [DEFAULT_OBJECT_NAME]);
    names[0] = settings.objectName;
    headerOptions.objectNames = names;
  }
  const missionPlaceholder = new Array(defineSettings ? defineSettings.missions.length : 0).fill(0);
  const scripts = defineSettings ? defineSettings.scripts : [];
  // Sin directiva `DEFINE EXTERNAL_SCRIPTS` sanny usa -1 (RE 2026-10, fixture zz_and256:
  // un main sin DEFINEs decompila como `DEFINE EXTERNAL_SCRIPTS -1`, sin AAA ni script.img).
  const externalCount = defineSettings && defineSettings.externalCount !== undefined
    ? defineSettings.externalCount
    : -1;
  const emptyExternal = externalCount === -1 || cleoTopLevel;
  const externalPlaceholder = emptyExternal
    ? { a: 0, entries: [] }
    : {
        a: 0,
        entries: scripts
          .map((script) => ({ name: script.name, x: 0, size: 0 }))
          .concat([{ name: AAA_SCRIPT_NAME, x: 0, size: AAA_SCRIPT_SIZE }])
      };
  let prefix = isMain
    ? buildUnifiedHeader({
        ...headerOptions,
        missionPlan: { a: 0, b: 0, d: 0, labels: missionPlaceholder },
        externalPlan: externalPlaceholder
      })
    : Buffer.alloc(0);

  // Los scripts externos se EXTRAEN del codigo principal y se compilan aparte (labels
  // negativos, base 0), igual que sanny (ver `splitExternalScripts`). Los labels del
  // cuerpo principal (X_n, L_n, MAIN_LOOP) se pasan como refs cruzadas con su offset
  // absoluto de fichero: un script externo las guarda con raw NEGATIVO (medido en
  // TRADER/WSWITCH del main.scm real de SD).
  let mainAst = ast;
  let segments = [];
  if (isMain && scripts.length) {
    ({ mainAst, segments } = splitExternalScripts(ast, scripts, defineSettings.missions));
  }
  const { code, writer, localUses } = generate(mainAst, {
    symbols,
    lookup: settings.lookup || null,
    objectModels: defineSettings ? defineSettings.objectModelIndex : null,
    labelSign: isMain ? 'positive' : 'negative',
    codeBase: prefix.length,
    missionLabels: defineSettings ? defineSettings.missions.map((mission) => mission.label) : []
  });
  const externalRefs = new Map([...writer.labels.entries()].map(([name, offset]) => [name, prefix.length + offset]));
  const scriptBodies = new Map();
  for (const segment of segments) {
    const generated = generate(segment.ast, {
      symbols,
      lookup: settings.lookup || null,
      objectModels: defineSettings ? defineSettings.objectModelIndex : null,
      labelSign: 'negative',
      codeBase: 0,
      externalRefs
    });
    scriptBodies.set(segment.label, generated.code);
  }
  // X del chunk EXTERNAL = offset ABSOLUTO que cada label de script tenia antes de
  // extraerlo: codeStart + codigo principal + cuerpos de los scripts ANTERIORES (en
  // orden de posicion en el fuente, que es como sanny los concatenaba).
  const scriptOffsets = new Map();
  let cursor = prefix.length + code.length;
  for (const segment of segments) {
    scriptOffsets.set(segment.label, cursor);
    cursor += scriptBodies.get(segment.label).length;
  }
  let missionPlan = null;
  let externalPlan = null;
  if (isMain) {
    missionPlan = computeMissionPlan(defineSettings.missions, writer.labels, prefix.length, code.length, localUses);
    externalPlan = computeExternalPlan(scripts, scriptBodies, externalCount, scriptOffsets, cleoTopLevel);
    const rebuilt = buildUnifiedHeader({ ...headerOptions, missionPlan, externalPlan });
    if (rebuilt.length !== prefix.length) throw new WriterError('el header unificado no es determinista');
    prefix = rebuilt;
  }
  const payload = isMain ? Buffer.concat([prefix, code]) : code;

  const extraInfoOptions = {
    format: directives.format,
    noSource: directives.noSource,
    source,
    variables: symbols.namedGlobals
  };
  const buffer = settings.addExtraInfo === false
    ? payload
    : writeExtraInfo(payload, extraInfoOptions);

  const image = isMain && defineSettings.externalCount !== -1 && !cleoTopLevel
    ? buildScriptImage(scripts, scriptBodies, aaaScriptBody(defineSettings.threadsMemory, symbols.globalSlotCount))
    : null;

  const stats = {
    format: directives.format,
    mainSize: code.length,
    headerLength: prefix.length,
    globalSlots: symbols.globalSlotCount,
    missions: null,
    externals: null
  };
  if (isMain) {
    const realExternals = externalPlan.entries.filter((entry) => entry.name !== AAA_SCRIPT_NAME);
    stats.missions = { count: missionPlan.labels.length, largest: missionPlan.b, locals: missionPlan.d };
    stats.externals = { count: realExternals.length, largest: externalPlan.a };
  }

  return {
    buffer,
    code: payload,
    rawCode: code,
    format: directives.format,
    extension: directives.extension,
    headerLength: prefix.length,
    stats,
    ast,
    symbols,
    image: image ? { name: 'script.img', buffer: image } : null
  };
}

module.exports = {
  compile,
  readDirectives,
  readDefineSettings,
  computeMissionPlan,
  computeExternalPlan,
  buildScriptImage,
  buildUnifiedHeader,
  splitExternalScripts,
  WriterError,
  DEFAULT_OBJECT_NAME,
  SCM_TABLE_SECTIONS
};
