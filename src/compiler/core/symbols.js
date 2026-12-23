/*
 * M1 â€” Tabla de simbolos: slots de globales, tipos declarados y labels.
 *
 * Slot de global (Â§2.3, goldens 03/04/05/13): un nombre ya numerico (`$5`) se usa
 * tal cual; un nombre alfanumerico es una DMA-variable a la que sanny asigna un slot
 * libre empezando en 202 (offset binario 808 = 202*4). Solo los NOMBRES van al chunk
 * `VAR` del extra info.
 */
'use strict';

const { T } = require('./lexer');

/** Primer slot que sanny asigna a una DMA-variable en el modo `sa_sbl`. */
const FIRST_DMA_SLOT = 202;

class SymbolTable {
  constructor() {
    this.globalSlots = new Map();
    this.namedGlobals = [];
    this.nextSlot = FIRST_DMA_SLOT;
    // Ultimo span (indice+1 * stride) visto por global con nombre; sanny lo usa como
    // tamano reservado al asignar el primer slot (probe-gunspan: gana el ULTIMO uso,
    // no el maximo).
    this.globalSpans = new Map();
    this.reservedGlobalSpans = new Map();
    this.declaredTypes = new Map();
    this.localTypesByLine = new Map();
    this.labels = new Set();
    // Indice maximo de slot ocupado (incluye predefinidas, numericas y DMA). El chunk
    // de cabecera de `main.scm` reserva `max(4, maxSlot + 3)` dwords (probe-globals5/9).
    this.maxSlot = 0;
    // Maximo indice entre las globales PREDEFINIDAS y NUMERICAS usadas; la DMA base es
    // `max(FIRST_DMA_SLOT, maxPredefined + 1, maxNumeric + 1)` (probe-globals9 + probe-order).
    this.maxPredefined = 0;
    this.maxNumeric = 0;
    // Sanny asigna a la DMA el SIGUIENTE INDICE LIBRE: ni reservado por una variable
    // oficial (CustomVariables.ini) ni ya ocupado (probe-many-dma, probe-alloc-model).
    this.reservedSlots = null;
    this.usedSlots = new Set();
    // Glocales fijadas por `Alloc($nombre, indice)` antes del primer DEFINE.
    this.allocSlots = new Map();
    this.lookup = null;
  }

  /** Siguiente indice >= `from` que no este reservado ni ocupado. */
  nextFreeSlot(from) {
    const reserved = this.reservedSlots;
    let slot = Math.max(from, FIRST_DMA_SLOT);
    while (this.usedSlots.has(slot) || (reserved && reserved.has(slot))) slot++;
    return slot;
  }

  /**
   * Registra una referencia global y devuelve su slot EFECTIVO. Si el token lleva
   * `[indice]`, el slot es `base + indice * stride` (probes indexed-global): la base
   * sigue siendo la que se cachea por nombre y la unica que va al chunk VAR, pero el
   * puntero DMA avanza hasta despues del ultimo elemento usado.
   */
  global(token) {
    const stride = globalStride(token.width);
    const delta = (token.index || 0) * stride;
    const key = globalKey(token.name);
    const use = (base, reservedSpan) => {
      const slot = base + delta;
      this.usedSlots.add(base);
      this.usedSlots.add(slot);
      this.noteSlot(slot, stride);
      if (reservedSpan) {
        this.nextSlot = Math.max(this.nextSlot, base + reservedSpan);
      } else {
        this.nextSlot = Math.max(this.nextSlot, base + stride, slot + stride);
      }
      return slot;
    };
    if (token.numeric) return use(token.slot);
    if (this.globalSlots.has(key)) {
      return use(this.globalSlots.get(key), this.reservedGlobalSpans.get(key));
    }
    // Una global fijada con `Alloc` ANTES del primer DEFINE se resuelve a su slot exacto
    // cuando se usa por PRIMERA vez (empuja el puntero DMA solo a partir de ese uso).
    const alloc = this.allocSlots.get(key);
    if (alloc) {
      this.globalSlots.set(key, alloc.index);
      // Sanny OMITE del chunk VAR la global fijada en el slot 0 (RE probe-alloc-slots):
      // `Alloc($foo, 0)` fija el slot pero `$foo` no aparece en la tabla de nombres.
      if (alloc.index !== 0) this.namedGlobals.push({ name: token.name, slot: alloc.index });
      return use(alloc.index);
    }
    const predefined = this.lookup ? this.lookup.globalIndex(token.name) : null;
    if (predefined) {
      this.globalSlots.set(key, predefined.index);
      return use(predefined.index);
    }
    const base = this.nextFreeSlot(this.nextSlot);
    const reservedSpan = this.globalSpans.get(globalSpanKey(token.name)) || stride;
    this.globalSlots.set(key, base);
    this.reservedGlobalSpans.set(key, reservedSpan);
    this.namedGlobals.push({ name: token.name, slot: base });
    return use(base, reservedSpan);
  }

  /**
   * Anota el slot de una predefinida o numerica usada (fija la base DMA, en cualquier
   * orden). Cuenta el slot EFECTIVO del array: `$trafficcones[3]` (base 201) empuja la
   * DMA a 205 (probe indexed-global6).
   */
  noteBase(token) {
    if (!token || token.kind !== T.GLOBAL) return;
    const stride = globalStride(token.width);
    const delta = (token.index || 0) * stride;
    if (token.numeric) {
      this.maxNumeric = Math.max(this.maxNumeric, token.slot + delta);
      return;
    }
    const predefined = this.lookup ? this.lookup.globalIndex(token.name) : null;
    if (predefined) {
      this.maxPredefined = Math.max(this.maxPredefined, predefined.index + delta);
      return;
    }
    // Sanny usa el ULTIMO indice visto como tamano de reserva de la DMA-variable
    // (no el maximo): `$GUN[8]` seguido de `$GUN[2]` reserva 3 slots (probe-gunspan7).
    // El span se mide con la GRAFIA original: `$gun` posterior no encoge `$GUN`.
    this.globalSpans.set(globalSpanKey(token.name), (token.index || 0) * stride + stride);
  }

  noteSlot(slot, stride) {
    this.maxSlot = Math.max(this.maxSlot, slot + Math.max(stride, 1) - 1);
  }

  /** Dwords que reserva el chunk de cabecera de `main.scm`: `max(4, maxSlot + 3)`. */
  get globalSlotCount() { return Math.max(4, this.maxSlot + 3); }

  /** Tipos declarados con `var x: T`. */
  declare(decls) {
    for (const decl of decls) {
      if (!decl.type) continue;
      // El lexer guarda `$INTG` con `text` = "$INTG" y `name` = "INTG"; las dos
      // formas tienen que acabar en la MISMA clave o `var $INTG: Int` no se
      // reconoceria al usar `$INTG` en una expresion.
      const key = String(decl.name).startsWith('$') ? globalTypeKey(decl.name) : normalizeVarName(decl.name);
      this.declaredTypes.set(key, decl.type.trim().toLowerCase());
    }
  }

  typeOf(token) {
    if (!token) return null;
    if (token.kind === T.LOCAL) {
      const byLine = this.localTypesByLine.get(token.line);
      if (byLine && byLine.has(token.index)) return byLine.get(token.index) || null;
      return this.declaredTypes.get(`${token.index}@`) || null;
    }
    if (token.kind === T.GLOBAL) return this.declaredTypes.get(globalTypeKey(token.name)) || null;
    return null;
  }

  addLabel(name) { this.labels.add(name); }
}

/**
 * Cuantos slots (dwords de 4 B) reserva una global segun su ancho. MEDIDO con la
 * sonda `probe-vartable`: `INTX@202, s$STR8@203, v$STR16@205, s$STR8B@209, INTY@211`.
 * Es decir el stride es `ancho / 4`: 4 B -> 1, 8 B -> 2, 16 B -> 4.
 *
 * Ojo al leer sondas antiguas: `$K` SIN prefijo `s`/`v` es una global int32 normal
 * (type code 02), no una string de 8 B. Solo `s$` y `v$` cambian el ancho.
 */
function globalStride(width) {
  const w = width === 8 || width === 16 ? width : 4;
  return w / 4;
}

/** `10@` / `10@s` / `10@v` comparten la misma clave de tipo que `10@`. */
function normalizeVarName(name) {
  const text = String(name);
  if (/@[sv]$/i.test(text)) return `${text.slice(0, -2)}@`;
  return text;
}

/** Clave de tipo de una global: sin `$` y en minusculas (`$INTG` y `INTG` -> `intg`). */
function globalTypeKey(name) {
  return String(name).replace(/^\$/, '').toLowerCase();
}

/** Clave de slot: sanny trata los nombres de global como case-insensitive. */
function globalKey(name) {
  return String(name).replace(/^\$/, '').toUpperCase();
}

/** Clave de span: la reserva de arrays distingue mayusculas (`$GUN` != `$gun`). */
function globalSpanKey(name) {
  return String(name).replace(/^\$/, '');
}

const TYPE_INT = new Set(['int', 'integer']);
const TYPE_FLOAT = new Set(['float', 'single', 'double']);

/** Traduce un tipo declarado a la familia que usa la inferencia de opcodes. */
function typeFamily(declared) {
  if (!declared) return null;
  if (TYPE_INT.has(declared)) return 'int';
  if (TYPE_FLOAT.has(declared)) return 'float';
  if (declared === 'string' || declared === 'shortstring' || declared === 'longstring') return 'string';
  return null;
}

/**
 * Recorre el AST en orden de aparicion y avisa de declaraciones, labels y USOS de
 * globales. Compartido por las dos pasadas de `build` para no duplicar la logica.
 */
function walkStatements(statements, visit) {
  const walk = (nodes) => {
    for (const node of nodes) {
      switch (node.kind) {
        case 'varDecl':
          visit.declare(node.decls);
          break;
        case 'alloc':
          // Solo las Alloc POST-DEFINE registran la global en este punto: el orden
          // de sus lineas es el orden del chunk VAR. (Ver `build`.)
          if (visit.allocRegister && visit.allocRegister(node.name)) {
            visit.use({ kind: T.GLOBAL, name: node.name, width: node.width, numeric: false, slot: null, text: '$' + node.name });
          }
          break;
        case 'label':
          visit.label(node.name);
          break;
        case 'opcode':
          for (const operand of node.operands) visit.use(operand);
          break;
        case 'expr':
          visit.use(node.target);
          if (node.value && node.value.kind === 'binop') {
            visit.use(node.value.left);
            visit.use(node.value.right);
          } else {
            visit.use(node.value);
          }
          break;
        case 'cond':
          visit.use(node.left);
          visit.use(node.right);
          break;
        case 'call':
          for (const target of node.targets || []) visit.use(target);
          for (const group of (node.call && node.call.args) || []) for (const token of group) visit.use(token);
          break;
        case 'if':
          for (const condition of node.conditions) walk([condition]);
          walk(node.then);
          if (node.else) walk(node.else);
          break;
        case 'ifjump':
        case 'ifhead':
          for (const condition of node.conditions) walk([condition]);
          break;
        case 'while':
          walk([node.condition]);
          walk(node.body);
          break;
        case 'repeat':
          walk(node.body);
          walk([node.condition]);
          break;
        case 'switch':
          visit.use(node.expression);
          for (const item of node.cases || []) {
            visit.use(item.value);
            walk(item.body);
          }
          if (node.defaultBody) walk(node.defaultBody);
          break;
        case 'function':
          walk(node.body);
          break;
        default:
          break;
      }
    }
  };
  walk(statements);
}

/** Construye la tabla de simbolos de un AST ya parseado, recorriendolo en orden. */
function build(ast, lookup) {
  const symbols = new SymbolTable();
  symbols.lookup = lookup || null;
  if (lookup && typeof lookup.reservedGlobalSlots === 'function') {
    symbols.reservedSlots = lookup.reservedGlobalSlots();
  }

  // Alloc fija la global en su slot exacto; la ENTRADA del chunk VAR depende de
  // DÃ“NDE estÃ¡ la line:
  //   - ANTES del primer DEFINE: la entrada aparece en su PRIMER USO (comportamiento
  //     de sanny 4.2.0, golden 42) y el Alloc solo fija el slot.
  //   - DESPUES del DEFINE: la propia linea Alloc                   (extension del
  //     round-trip real 2026-10: el main real del juego lleva las Alloc tras los
  //     DEFINE y necesita nombrar TODAS las variables del chunk VAR, usadas o no).
  // La primera Alloc de un nombre gana para el slot.
  const postDefineAlloc = new Set();
  let seenDefine = false;
  for (const node of ast) {
    if (node.kind === 'define') { seenDefine = true; continue; }
    if (node.kind !== 'alloc') continue;
    const key = globalKey(node.name);
    if (!symbols.allocSlots.has(key)) {
      symbols.allocSlots.set(key, { index: node.index, stride: globalStride(node.width) });
    }
    if (seenDefine) postDefineAlloc.add(key);
  }

  // Pasada 1: el puntero DMA arranca en `max(202, maxNumeric+1, maxPredefined+1)`. Sanny
  // lo hace con TODOS los usos (nada de orden de aparicion, probe-order).
  walkStatements(ast, {
    declare: () => {},
    label: () => {},
    use: (token) => symbols.noteBase(token)
  });
  symbols.nextSlot = Math.max(FIRST_DMA_SLOT, symbols.maxPredefined + 1, symbols.maxNumeric + 1);

  // Pasada 2: asigna slots reales en orden de primer uso (predefinida -> indice fijo;
  // Alloc pre-DEFINE -> su slot en el primer uso; Alloc post-DEFINE -> su slot en la
  // linea Alloc; DMA -> siguiente libre).
  walkStatements(ast, {
    declare: (decls) => symbols.declare(decls),
    label: (name) => symbols.addLabel(name),
    allocRegister: (name) => postDefineAlloc.has(globalKey(name)),
    use: (token) => {
      if (token && token.kind === T.GLOBAL) symbols.global(token);
    }
  });
  return symbols;
}

module.exports = { SymbolTable, build, normalizeVarName, globalTypeKey, globalStride, typeFamily, FIRST_DMA_SLOT };


