/*
 * Desazucar de locales con nombre de Sanny Builder 4.
 *
 * El fuente real usa declaraciones tipadas (`int`, `float`, `Object`, `Car`),
 * arrays con nombre (`ARR[IDX]`) y anotaciones `[int]`. Sanny las convierte a
 * locales numericos, con estas reglas medidas (probes 2026-11):
 *   - el primer local con nombre de una mision es `34@`; en el hilo principal,
 *     scripts externos y `.cs` empieza en `0@`;
 *   - el scope se reinicia en el label de cada mision/script externo;
 *   - las arrays ocupan `size` slots;
 *   - en `int A, B = 0` el `= 0` pertenece solo al ultimo nombre (las comas
 *     separan declaraciones, no reparten el inicializador).
 *
 * La transformacion se hace sobre TEXTO, no sobre el AST, para que el parser no
 * tenga que conocer tipos ni scopes. `writer.compile` conserva el fuente original
 * para el chunk SRC; este modulo solo produce el texto que se parsea.
 *
 * Varias sentencias generadas para una misma linea se separan con `;`, que el
 * lexer convierte en EOL conservando el numero de linea original.
 */
'use strict';

const TYPE_INFO = {
  int: { elementType: 'i' },
  float: { elementType: 'f' },
  object: { elementType: 'i' },
  car: { elementType: 'i' },
  char: { elementType: 'i' },
  bool: { elementType: 'i' }
};

const TYPE_HINT = /^(?:int|float|bool|char|object|car|string)$/i;
const MISSION_BASE = 34;

function isIdentStart(ch) {
  return /[A-Za-z_]/.test(ch);
}

function isIdentPart(ch) {
  return /[A-Za-z0-9_]/.test(ch);
}

function cloneState(state) {
  return { block: !!state.block };
}

/** Copia una cadena con comillas, incluyendo escapes, y devuelve el nuevo indice. */
function copyQuoted(line, i, out) {
  const quote = line[i];
  out.push(quote);
  i++;
  while (i < line.length) {
    const ch = line[i];
    out.push(ch);
    i++;
    if (ch === '\\' && i < line.length) {
      out.push(line[i]);
      i++;
      continue;
    }
    if (ch === quote) break;
  }
  return i;
}

/**
 * Quita comentarios de linea, bloque y llaves para reconocer declaraciones.
 * Los strings se conservan enteros. `state.block` se actualiza entre lineas.
 */
function stripComments(line, state) {
  const out = [];
  let i = 0;
  let block = state.block;
  while (i < line.length) {
    if (block) {
      const end = line.indexOf('*/', i);
      if (end < 0) return { code: out.join(''), block: true };
      i = end + 2;
      block = false;
      out.push(' ');
      continue;
    }
    if (line.startsWith('//', i)) break;
    if (line.startsWith('/*', i)) {
      block = true;
      i += 2;
      continue;
    }
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      i = copyQuoted(line, i, out);
      continue;
    }
    if (ch === '{') {
      let depth = 1;
      i++;
      while (i < line.length && depth > 0) {
        if (line[i] === '{') depth++;
        else if (line[i] === '}') depth--;
        i++;
      }
      out.push(' ');
      continue;
    }
    out.push(ch);
    i++;
  }
  return { code: out.join(''), block };
}

/** Parte por comas de nivel superior, respetando strings, parentesis y corchetes. */
function splitTopCommas(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) cur += text[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Lee `(...)` equilibrado y devuelve `{ inner, end }` (indice despues del cierre). */
function readParens(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { inner: text.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

/**
 * `$player1.GetChar` / `$player1.SetControl(True)`: Sanny SB4 permite llamar a
 * miembros sobre una variable cuyo tipo se conoce por una asignacion
 * (`$player1 = Player.Create(...)`). Se reescribe a la forma `Clase.Miembro(var, ...)`
 * que ya entiende el parser.
 */
function rewriteVariableMembers(line, types, names) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      i = copyQuoted(line, i, out);
      continue;
    }
    if (ch === '$') {
      let j = i + 1;
      while (j < line.length && isIdentPart(line[j])) j++;
      const variable = line.slice(i, j);
      const type = types.get(variable.toLowerCase());
      if (type && line[j] === '.') {
        let k = j + 1;
        while (k < line.length && isIdentPart(line[k])) k++;
        const member = line.slice(j + 1, k);
        const parens = line[k] === '(' ? readParens(line, k) : null;
        if (parens) {
          const args = rewriteCode(parens.inner, names).trim();
          out.push(`${type}.${member}(${variable}${args ? ', ' + args : ''})`);
          i = parens.end;
          continue;
        }
        out.push(`${type}.${member}(${variable})`);
        i = k;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function recordVariableType(code, types) {
  const match = /^\s*(\$[A-Za-z0-9_]+)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\./.exec(code);
  if (match) types.set(match[1].toLowerCase(), match[2]);
}

/** Lee `[...]` equilibrado y devuelve `{ inner, end }` (indice despues del cierre). */
function readBrackets(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return { inner: text.slice(start + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Sustituye nombres conocidos por locales y quita anotaciones `[tipo]`. */
function rewriteCode(line, names) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      i = copyQuoted(line, i, out);
      continue;
    }
    // `...array` expande todos sus elementos (llamadas member y destinos multiples).
    if (ch === '.' && line.startsWith('...', i)) {
      const spread = /^\.\.\.([A-Za-z_][A-Za-z0-9_]*)/.exec(line.slice(i));
      const entry = spread ? names.get(spread[1].toLowerCase()) : null;
      if (spread && entry && entry.isArray) {
        const parts = [];
        for (let k = 0; k < entry.size; k++) {
          parts.push(`${entry.slot + k}@`);
        }
        out.push(parts.join(', '));
        i += spread[0].length;
        continue;
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < line.length && isIdentPart(line[j])) j++;
      const word = line.slice(i, j);
      const prev = i > 0 ? line[i - 1] : '';
      const after = line[j] || '';
      const known = names.get(word.toLowerCase());

      // No tocar `#MODELO`, `$global`, `@label`, `32@`, `Clase.Miembro` ni
      // nombres que forman parte de otro identificador.
      if (!known || prev === '.' || prev === '$' || prev === '#' || prev === '@' ||
          isIdentPart(prev) || after === '.' || after === '?') {
        out.push(word);
        i = j;
        continue;
      }

      if (after === '[') {
        const bracket = readBrackets(line, j);
        if (!bracket) {
          out.push(word);
          i = j;
          continue;
        }
        const entry = known;
        if (!entry.isArray) {
          out.push(word);
          i = j;
          continue;
        }
        const indexText = rewriteCode(bracket.inner, names).trim();
        const literal = /^-?\d+$/.test(indexText) ? Number(indexText) : null;
        if (literal !== null) {
          out.push(`${entry.slot + literal}@`);
        } else {
          out.push(`${entry.slot}@(${indexText},${entry.size}${entry.elementType})`);
        }
        i = bracket.end;
        continue;
      }

      out.push(`${known.slot}@`);
      i = j;
      continue;
    }
    if (ch === '[') {
      const bracket = readBrackets(line, i);
      if (bracket && TYPE_HINT.test(bracket.inner.trim())) {
        i = bracket.end;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

function parseDeclaration(cleaned) {
  const match = /^(int|float|Object|Car|Char|bool)\s+(.+)$/i.exec(cleaned.trim());
  if (!match) return null;
  const type = match[1].toLowerCase();
  const info = TYPE_INFO[type];
  if (!info) return null;
  const items = [];
  for (const part of splitTopCommas(match[2])) {
    const item = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[\s*([0-9]+)\s*\])?(?:\s*=\s*([\s\S]+))?$/.exec(part);
    if (!item) return null;
    items.push({
      name: item[1],
      size: item[2] === undefined ? null : parseInt(item[2], 10),
      value: item[3] === undefined ? null : item[3].trim(),
      type,
      elementType: info.elementType
    });
  }
  return items;
}

function countOpcodeMarkers(line) {
  const matches = line.match(/\{[0-9A-Fa-f]{4}:\}/g);
  return matches ? matches.length : 0;
}

function desugarNamedLocals(text, options) {
  const onLocalType = options && options.onLocalType;
  const onLineTypes = options && options.onLineTypes;
  const lines = String(text).split(/\r?\n/);
  const missionLabels = new Set();
  const scriptLabels = new Set();
  const names = new Map();
  const variableTypes = new Map();
  let nextSlot = 0;
  let base = 0;
  let block = false;

  const resetScope = (nextBase) => {
    base = nextBase;
    nextSlot = nextBase;
    names.clear();
  };

  const result = [];
  let lineNumber = 0;
  const recordLineTypes = () => {
    if (!onLineTypes) return;
    const types = new Map();
    for (const entry of names.values()) types.set(entry.slot, entry.type);
    onLineTypes(lineNumber, types);
  };
  for (const line of lines) {
    lineNumber++;
    const scan = stripComments(line, cloneState({ block }));

    // Sanny descarta entera una linea con dos opcodes (main.txt linea 27729).
    // Se reproduce ese descarte para que el fuente real compile como el oraculo.
    if (countOpcodeMarkers(scan.code) > 1) {
      result.push('');
      recordLineTypes();
      block = scan.block;
      continue;
    }

    const code = scan.code;
    const mission = /^\s*DEFINE\s+MISSION\b.*@([A-Za-z0-9_]+)/i.exec(code);
    if (mission) missionLabels.add(mission[1].toLowerCase());
    const script = /^\s*DEFINE\s+SCRIPT\b.*@([A-Za-z0-9_]+)/i.exec(code);
    if (script) scriptLabels.add(script[1].toLowerCase());

    const label = /^\s*:([A-Za-z0-9_]+)/.exec(code);
    if (label) {
      const key = label[1].toLowerCase();
      if (missionLabels.has(key)) resetScope(MISSION_BASE);
      else if (scriptLabels.has(key)) resetScope(0);
    }

    recordVariableType(code, variableTypes);

    // `int $SIM_UP` / `int $G1 = comando` (main.txt 25372, 38053): el tipo solo
    // decora una global que ya lleva `$`; sanny la trata como global normal, sin
    // crear local. Con inicializador se conserva solo la asignacion.
    const typedGlobal = /^\s*(?:int|float|Object|Car|Char|bool)\s+(\$[A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([\s\S]*))?$/i.exec(code);
    if (typedGlobal) {
      const value = typedGlobal[2] === undefined
        ? null
        : rewriteVariableMembers(rewriteCode(typedGlobal[2].trim(), names), variableTypes, names);
      result.push(value === null ? '' : `${typedGlobal[1]} = ${value}`);
      recordLineTypes();
      block = scan.block;
      continue;
    }

    const decl = parseDeclaration(code);
    if (decl) {
      const assignments = [];
      for (const item of decl) {
        if (!names.has(item.name.toLowerCase())) {
          const entry = {
            slot: nextSlot,
            isArray: item.size !== null,
            size: item.size === null ? 0 : item.size,
            elementType: item.elementType,
            type: item.type
          };
          names.set(item.name.toLowerCase(), entry);
          if (onLocalType) onLocalType(entry.slot, item.type);
          nextSlot += item.size === null ? 1 : item.size;
        }
        if (item.value !== null) {
          const entry = names.get(item.name.toLowerCase());
          const value = rewriteVariableMembers(rewriteCode(item.value, names), variableTypes, names);
          assignments.push(`${entry.slot}@ = ${value}`);
        }
      }
      result.push(assignments.join(';'));
      recordLineTypes();
      block = scan.block;
      continue;
    }

    const rewritten = rewriteVariableMembers(rewriteCode(line, names), variableTypes, names);
    result.push(rewritten);
    recordLineTypes();
    block = scan.block;
  }
  return result.join('\n');
}

module.exports = { desugarNamedLocals };
