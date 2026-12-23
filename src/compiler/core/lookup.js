/*
 * M2 — Indice de datos de SB4 (`sa.json`, `SCM.INI`, `enums.txt`, `constants.txt`).
 *
 * Este modulo NO decide que opcode se emite: eso es cosa de `opcodes.js` con sus
 * tablas verificadas byte a byte. Aqui solo se indexa lo que Sanny Builder trae en
 * disco para poder resolver nombres, miembros, enums, constantes y las firmas con
 * parametros con nombre de `SCM.INI`.
 *
 * Fuentes (install de SB4):
 *   data/<mode>/sa.json        biblioteca de comandos: id, name, class, member,
 *                             input[], output[], operator, attrs.is_condition
 *   data/<mode>/enums.txt      `enum <Scope>` / `Nombre=valor` / `end`
 *   data/<mode>/constants.txt  bloques `const` (nombre=valor) y `var` (nombre: tipo)
 *   data/<game>/SCM.INI        `ID=numParams,formato` con `%1d%`/`%1h%`/`%1f%`/
 *                             `%1s%`/`%1buserdir/rootdir%` y `//` al final
 *
 * Regla del proyecto: aqui no se adivina nada. Lo que no este en los ficheros se
 * responde con `null` y es el emisor quien decide si puede seguir o debe fallar.
 */
'use strict';

const fs = require('fs');
const path = require('path');

class LookupError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'ELOOKUP';
  }
}

/** Cache por ruta: `sa.json` son 1.8 MB y el harness lo carga en cada proceso. */
const JSON_CACHE = new Map();
const TEXT_CACHE = new Map();

function readJson(file) {
  if (JSON_CACHE.has(file)) return JSON_CACHE.get(file);
  const data = JSON.parse(fs.readFileSync(file, 'latin1'));
  JSON_CACHE.set(file, data);
  return data;
}

function readText(file) {
  if (TEXT_CACHE.has(file)) return TEXT_CACHE.get(file);
  const text = fs.readFileSync(file, 'latin1');
  TEXT_CACHE.set(file, text);
  return text;
}

/**
 * `%1d%` -> { index: 1, kind: 'd' }. Los kinds de SCM.INI:
 *   d int32 (el habitual), h int8, f float32, s string, w var local, g var global,
 *   l label, b bool con lista de opciones, t text pointer...
 */
const SCM_PARAM = /%(\d+)([a-zA-Z])([^%]*)%/g;

function parseScmLine(line) {
  const eq = line.indexOf('=');
  if (eq < 1) return null;
  const id = parseInt(line.slice(0, eq), 16);
  if (!Number.isFinite(id)) return null;
  const rest = line.slice(eq + 1);
  const comma = rest.indexOf(',');
  const numParams = comma < 0 ? 0 : parseInt(rest.slice(0, comma), 10);
  let format = comma < 0 ? '' : rest.slice(comma + 1);
  const comment = format.indexOf('//');
  if (comment >= 0) format = format.slice(0, comment);
  format = format.trim();

  const params = [];
  SCM_PARAM.lastIndex = 0;
  let match;
  while ((match = SCM_PARAM.exec(format)) !== null) {
    const extra = match[3].trim();
    params.push({
      index: parseInt(match[1], 10),
      kind: match[2],
      choices: extra ? extra.split('/') : null,
      name: null
    });
  }

  // Nombre del parametro = palabra que lo INTRODUCE (`size %2d%`). El nombre del
  // COMANDO es el primer identificador que queda al borrar los `%nX%`: sin ese filtro
  // `%4d% = read_memory %1d%` daria `d` (la letra del tipo) como nombre de comando y
  // su primer parametro acabaria llamandose `read_memory`.
  const withoutParams = format.replace(/%\d+[a-zA-Z][^%]*%/g, ' ');
  const commandName = /[A-Za-z_][A-Za-z0-9_]*/.exec(withoutParams);
  const command = commandName ? commandName[0].toLowerCase() : null;
  for (const param of params) {
    const re = new RegExp(`([A-Za-z_][A-Za-z0-9_]*)\\s*%${param.index}${param.kind}`);
    const found = re.exec(format);
    if (found && found[1].toLowerCase() !== command) param.name = found[1].toLowerCase();
  }
  params.sort((a, b) => a.index - b.index);
  return { id, numParams, format, params };
}

function parseEnums(text) {
  const enums = new Map();
  let scope = null;
  let next = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^[\s\t]+/, '').replace(/[\s\t]+$/, '');
    if (!line || line.startsWith('//')) continue;
    const enumMatch = /^enum\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (enumMatch) { scope = enumMatch[1]; next = 0; if (!enums.has(scope)) enums.set(scope, new Map()); continue; }
    if (line === 'end') { scope = null; continue; }
    if (!scope) continue;
    // Miembro implicito (`Walk`) o explicito (`Walk=4`); el implicito sigue la secuencia.
    const member = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(-?\d+))?$/.exec(line);
    if (!member) continue;
    const value = member[2] === undefined ? next : parseInt(member[2], 10);
    enums.get(scope).set(member[1], value);
    next = value + 1;
  }
  return enums;
}

/**
 * Modelos de un `.ide` del juego: lineas `id, nombre, ...` (secciones `objs`/`cars`/
 * `peds`/`end` y comentarios no casan el patron). El nombre es el SEGUNDO campo.
 * Verificado contra `data/vehicles.ide` (`400, landstal`), `data/peds.ide`
 * (`48, HMYST`) y `data/maps/generic/multiobj.ide` (`1654, dynamite`).
 */
const IDE_MODEL_LINE = /^\s*(\d+)\s*,\s*([^\s,]+)/;

function parseIdeModels(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const match = IDE_MODEL_LINE.exec(raw);
    if (match) out.push({ id: parseInt(match[1], 10), name: match[2] });
  }
  return out;
}

/**
 * Ficheros `.ide` referenciados por un manifiesto del juego (`default.dat`/`gta.dat`):
 * lineas `IDE DATA\DEFAULT.IDE`. Sanny resuelve los modelos desde esos manifiestos y no
 * escaneando el filesystem (RE 2026-10, `probe-multifile-models*`).
 */
function parseDatIdes(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const match = /^\s*IDE\s+(\S+)/i.exec(raw);
    if (match) out.push(match[1]);
  }
  return out;
}

/** Recorre `dir` y acumula los `.ide` en `out` (la tabla de modelos vive en los mapas). */
function collectIdeFiles(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectIdeFiles(full, out);
    else if (/\.ide$/i.test(entry.name)) out.push(full);
  }
}

/**
 * `CustomVariables.ini`: lineas `indice = nombre` (`;` comenta). Mapea nombre (sin `$`,
 * en mayusculas) -> indice de variable global PREDEFINIDA del juego. Sanny resuelve
 * `$nombre` a ese indice en vez de asignarle una DMA (probe-globals8/9).
 */
function parseCustomVariables(text) {
  const vars = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.split(';')[0].trim();
    if (!line) continue;
    const m = /^(\d+)\s*=\s*([^\s]+)/.exec(line);
    if (m) vars.set(m[2].toUpperCase(), parseInt(m[1], 10));
  }
  return vars;
}

/** `CustomArrays.ini`: lineas `inicio num_elementos nombre`. El nombre resuelve al `inicio`. */
function parseCustomArrays(text) {
  const arrays = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.split(';')[0].trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\d+)\s+([^\s]+)/.exec(line);
    if (m) arrays.set(m[3].toUpperCase(), { start: parseInt(m[1], 10), count: parseInt(m[2], 10) });
  }
  return arrays;
}

function parseConstants(text) {
  const constants = new Map();
  const vars = new Map();
  let block = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^[\s\t]+/, '').replace(/[\s\t]+$/, '');
    if (!line || line.startsWith('//')) continue;
    if (line === 'const') { block = 'const'; continue; }
    if (line === 'var') { block = 'var'; continue; }
    if (line === 'end') { block = null; continue; }
    if (block === 'const') {
      const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)@?$/.exec(line);
      if (kv) constants.set(kv[1], parseInt(kv[2], 10));
    } else if (block === 'var') {
      const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(line);
      if (kv) vars.set(kv[1], kv[2].trim());
    }
  }
  return { constants, vars };
}

class Lookup {
  constructor(options) {
    const opts = options || {};
    this.dataDir = opts.dataDir || null;
    this.gameDir = opts.gameDir || null;
    // `gamePath` es la carpeta del JUEGO instalado (distinta de `gameDir`, que es la
    // carpeta `data/<game>` de SB4 con `SCM.INI`). De ahi salen los `.ide` de modelos.
    this.gamePath = opts.gamePath || null;
    this.models = new Map();
    // Modelos de los `.ide` del manifiesto `default.dat` (default.ide/vehicles.ide/
    // peds.ide): en un `main.scm` se emiten como id NUMERICO; los del resto de la
    // configuracion IDE van por la tabla `DEFINE OBJECTS` (indice negativo).
    this.defaultModels = new Map();
    this.modelNames = new Map();
    this.byId = new Map();
    this.byName = new Map();
    this.byMember = new Map();
    this.byOperator = new Map();
    this.enums = new Map();
    this.constants = new Map();
    this.constantVars = new Map();
    // Variables globales PREDEFINIDAS del juego (`CustomVariables.ini`) y arrays
    // predefinidos (`CustomArrays.ini`). Nombre en MAYUSCULAS sin `$`.
    this.globalVars = new Map();
    this.globalArrays = new Map();
    this.scm = new Map();
    this.scmFile = null;
    // Palabras-clave de sentencia (`keywords.txt`): nombre -> opcode numerico.
    this.keywords = new Map();
    this.load();
  }

  load() {
    if (this.dataDir) {
      const saFile = path.join(this.dataDir, 'sa.json');
      if (fs.existsSync(saFile)) this.indexSa(readJson(saFile));
      const keywordsFile = path.join(this.dataDir, 'keywords.txt');
      if (fs.existsSync(keywordsFile)) this.indexKeywords(readText(keywordsFile));
      const enumsFile = path.join(this.dataDir, 'enums.txt');
      if (fs.existsSync(enumsFile)) this.enums = parseEnums(readText(enumsFile));
      const constFile = path.join(this.dataDir, 'constants.txt');
      if (fs.existsSync(constFile)) {
        const parsed = parseConstants(readText(constFile));
        this.constants = parsed.constants;
        this.constantVars = parsed.vars;
      }
      const varsFile = path.join(this.dataDir, 'CustomVariables.ini');
      if (fs.existsSync(varsFile)) this.globalVars = parseCustomVariables(readText(varsFile));
      const arraysFile = path.join(this.dataDir, 'CustomArrays.ini');
      if (fs.existsSync(arraysFile)) this.globalArrays = parseCustomArrays(readText(arraysFile));
    }
    // `SCM.INI` vive en data/<game>/, no en data/<mode>/: en el install de G: solo
    // existe `data/gta3/SCM.INI` (1132 opcodes).
    const gameDirs = [];
    if (this.gameDir) gameDirs.push(this.gameDir);
    if (this.dataDir) gameDirs.push(path.dirname(this.dataDir));
    for (const dir of gameDirs) {
      for (const sub of ['gta3', 'sa', '']) {
        const file = path.join(dir, sub, 'SCM.INI');
        if (fs.existsSync(file)) { this.indexScm(readText(file)); this.scmFile = file; break; }
      }
      if (this.scm.size) break;
    }
    if (this.gamePath) this.indexModels(this.gamePath);
  }

  /**
   * Tabla de modelos desde la configuracion IDE del juego: los `.ide` listados en
   * `<gamePath>/data/default.dat` (→ id numerico en `main.scm`) y en
   * `<gamePath>/data/gta.dat`, en ese orden. Sanny 4.2 no escanea `data/maps/**` por su
   * cuenta: lee esos manifiestos (RE 2026-10). Si faltan, se conserva el escaneo
   * historico (vehicles/peds/maps) para no romper instalaciones sin `.dat`.
   * El primer nombre gana si esta repetido.
   */
  indexModels(gamePath) {
    const dataDir = path.join(gamePath, 'data');
    const files = [];
    const defaultFiles = new Set();
    let foundDat = false;
    for (const [name, isDefault] of [['default.dat', true], ['gta.dat', false]]) {
      const dat = path.join(dataDir, name);
      if (!fs.existsSync(dat)) continue;
      const ides = parseDatIdes(readText(dat));
      if (!ides.length) continue;
      foundDat = true;
      for (const rel of ides) {
        const file = path.resolve(gamePath, rel);
        if (!fs.existsSync(file)) continue;
        files.push(file);
        if (isDefault) defaultFiles.add(file);
      }
    }
    if (!foundDat) {
      for (const rel of ['default.ide', 'vehicles.ide', 'peds.ide']) {
        const file = path.join(dataDir, rel);
        if (!fs.existsSync(file)) continue;
        files.push(file);
        defaultFiles.add(file);
      }
      const mapsDir = path.join(dataDir, 'maps');
      if (fs.existsSync(mapsDir)) collectIdeFiles(mapsDir, files);
    }
    for (const file of files) {
      for (const model of parseIdeModels(readText(file))) {
        const key = model.name.toUpperCase();
        if (!this.models.has(key)) this.models.set(key, model.id);
        if (defaultFiles.has(file) && !this.defaultModels.has(key)) {
          this.defaultModels.set(key, model.id);
        }
        if (!this.modelNames.has(model.id)) this.modelNames.set(model.id, model.name);
      }
    }
  }

  indexSa(sa) {
    for (const extension of sa.extensions || []) {
      for (const command of extension.commands || []) {
        const entry = { extension: extension.name, ...command };
        const id = parseInt(command.id, 16);
        if (!Number.isFinite(id)) continue;
        this.byId.set(id, entry);
        // Sanny indexa las extensiones en orden y la ULTIMA entrada gana cuando el
        // nombre o el par clase.miembro se repite entre extensiones. Medido con
        // `Pad.IsKeyJustPressed`: CLEO+ define 0E3D y `input` redefine 2080; sanny
        // emite 2080 en main.txt.
        if (command.name) {
          this.byName.set(command.name.toUpperCase(), entry);
        }
        if (command.class && command.member) {
          const key = `${command.class}.${command.member}`.toUpperCase();
          this.byMember.set(key, entry);
        }
        if (command.operator) {
          if (!this.byOperator.has(command.operator)) this.byOperator.set(command.operator, []);
          this.byOperator.get(command.operator).push(entry);
        }
      }
    }
  }

  indexScm(text) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/^[\s\t]+/, '');
      if (!line || line.startsWith(';') || line.startsWith('//')) continue;
      const parsed = parseScmLine(line);
      if (parsed) this.scm.set(parsed.id, parsed);
    }
  }

  get hasSa() { return this.byId.size > 0; }
  get hasScm() { return this.scm.size > 0; }
  get hasModels() { return this.models.size > 0; }

  commandById(id) { return this.byId.get(id) || null; }
  commandByName(name) { return this.byName.get(String(name).toUpperCase()) || null; }

  /**
   * Resuelve el nombre de una sentencia sin prefijo de opcode (`wait 100`,
   * `set_max_wanted_level 6`, `jump @LBL`, `jf @LBL`): sanny 4.2.0 la acepta
   * (RE 2026-10, fixtures zz_words/zz_jf). Orden de resolucion: nombres de
   * `sa.json`, luego `keywords.txt` (jump -> 0002, jf -> 004D). Los nombres del
   * formato de SCM.INI NO resuelven (sin medicion de esa via en sanny).
   * Devuelve el opcode numerico o null.
   */
  commandIdByStatementName(name) {
    const upper = String(name).toUpperCase();
    const sa = this.byName.get(upper);
    if (sa) return parseInt(sa.id, 16);
    const keyword = this.keywords.get(upper);
    return keyword === undefined ? null : keyword;
  }

  /** `keywords.txt`: lineas `0002=jump` (opcode hex -> palabra de sentencia). */
  indexKeywords(text) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith(';') || line.startsWith('//')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const id = parseInt(line.substring(0, eq).trim(), 16);
      const name = line.substring(eq + 1).trim().toUpperCase();
      if (Number.isFinite(id) && name) this.keywords.set(name, id);
    }
  }
  commandByMember(dotted) { return this.byMember.get(String(dotted).toUpperCase()) || null; }
  commandsWithOperator(operator) { return this.byOperator.get(operator) || []; }

  /** Nombre legible de un opcode: `sa.json` si esta, si no el formato de SCM.INI. */
  describe(id) {
    const sa = this.byId.get(id);
    if (sa) return { name: sa.name, extension: sa.extension, class: sa.class, member: sa.member, desc: sa.short_desc };
    const scm = this.scm.get(id);
    if (scm) return { name: null, format: scm.format };
    return null;
  }

  scmFormat(id) { return this.scm.get(id) || null; }

  /** Nombre del parametro n de un opcode de SCM.INI (`size`, `value`, ...). */
  scmParamName(id, position) {
    const entry = this.scm.get(id);
    if (!entry) return null;
    const param = entry.params[position];
    return param ? param.name : null;
  }

  /** Opciones de un parametro con lista (`%1buserdir/rootdir%`). */
  scmParamChoices(id, position) {
    const entry = this.scm.get(id);
    if (!entry) return null;
    const param = entry.params[position];
    return param && param.choices ? param.choices : null;
  }

  enumValue(scope, name) {
    let values = this.enums.get(scope);
    if (!values) {
      const lowerScope = String(scope).toLowerCase();
      for (const [key, candidate] of this.enums) {
        if (key.toLowerCase() === lowerScope) { values = candidate; break; }
      }
    }
    if (!values) return null;
    const value = values.get(name);
    if (value !== undefined) return value;
    const lower = String(name).toLowerCase();
    for (const [key, candidate] of values) {
      if (key.toLowerCase() === lower) return candidate;
    }
    return null;
  }

  /** Busca un miembro de enum en todos los scopes (util para diagnosticos). */
  findEnumMember(name) {
    for (const [scope, values] of this.enums) {
      if (values.has(name)) return { scope, value: values.get(name) };
    }
    return null;
  }

  constValue(name) {
    const value = this.constants.get(name);
    return value === undefined ? null : value;
  }

  constType(name) { return this.constantVars.get(name) || null; }

  /**
   * Indice de una variable global PREDEFINIDA (`CustomVariables.ini`/`CustomArrays.ini`),
   * o `null` si el nombre no esta en las tablas (entonces sanny le asigna una DMA).
   * Case-insensitive y admite el `$` delante.
   */
  globalIndex(name) {
    const key = String(name).replace(/^\$/, '').toUpperCase();
    const index = this.globalVars.get(key);
    if (index !== undefined) return { index, array: false };
    const arr = this.globalArrays.get(key);
    if (arr) return { index: arr.start, count: arr.count, array: true };
    return null;
  }

  /**
   * Indices reservados por las variables globales oficiales (`CustomVariables.ini`).
   * Sanny NO asigna una DMA a un indice reservado: salta al siguiente libre
   * (RE 2026-10, `probe-many-dma`/`probe-alloc-model`). Cacheado; se construye una vez.
   */
  reservedGlobalSlots() {
    if (!this._reservedGlobalSlots) {
      const set = new Set();
      for (const index of this.globalVars.values()) set.add(index);
      for (const arr of this.globalArrays.values()) set.add(arr.start);
      this._reservedGlobalSlots = set;
    }
    return this._reservedGlobalSlots;
  }

  /** ID de un modelo por nombre (case-insensitive), o null si no esta en los `.ide`. */
  modelId(name) {
    const value = this.models.get(String(name).toUpperCase());
    return value === undefined ? null : value;
  }

  /** `true` si el modelo viene de `default.dat` (se emite como id numerico en main). */
  isDefaultModel(name) {
    return this.defaultModels.has(String(name).toUpperCase());
  }

  modelName(id) {
    const name = this.modelNames.get(Number(id));
    return name === undefined ? null : name;
  }
}

function createLookup(options) {
  return new Lookup(options);
}

module.exports = { Lookup, createLookup, LookupError, parseScmLine, parseEnums, parseConstants, parseCustomVariables, parseCustomArrays, parseIdeModels, parseDatIdes };
