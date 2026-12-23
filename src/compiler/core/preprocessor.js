/*
 * M3 — Preprocesador de inclusiones: `{$INCLUDE ruta}` / `{$I ruta}` y
 * `{$INCLUDE_ONCE ruta}` (ver `compilador-propio.md` §3, directivas). Se ejecuta
 * ANTES del lexer: sanny resuelve las inclusiones a nivel de texto y compila el
 * resultado, asi que la paridad byte-exacta se reduce a concatenar los ficheros.
 *
 * Orden de busqueda de un fichero incluido (docs.sannybuilder.com "Directives"):
 *   1) directorio del fichero que incluye
 *   2) `data` del modo
 *   3) raiz de SB
 *   4) carpeta del juego
 * Soporta anidamiento; `{$INCLUDE_ONCE}` no vuelve a incluir un fichero ya incluido
 * (por cualquier via) y las inclusiones ciclicas son error.
 *
 * Solo se resuelve la ruta EXACTA que se escribe (sin inventar extensiones: la regla
 * de sanny para rutas sin extension no esta medida).
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** Una linea que es SOLO una directiva de inclusion, con su argumento. */
const DIRECTIVE_RE = /^[ \t]*\{\$(INCLUDE_ONCE|INCLUDE|I)\b[ \t]+(.+?)[ \t]*\}[ \t]*$/i;

const MAX_DEPTH = 64;

class PreprocessError extends Error {
  constructor(message, line) {
    super(line ? `${message} (linea ${line})` : message);
    this.line = line;
  }
}

function readText(file) {
  return fs.readFileSync(file, 'latin1');
}

/** Primera ruta existente entre `baseDir` y `searchPaths`, o null. */
function resolveInclude(request, baseDir, searchPaths) {
  for (const dir of [baseDir, ...(searchPaths || [])]) {
    if (!dir) continue;
    const candidate = path.resolve(dir, request);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {
      /* sigue buscando */
    }
  }
  return null;
}

function withLineMap(text, map) {
  const result = new String(text);
  result.lineMap = map;
  return result;
}

function expand(source, baseDir, searchPaths, included, stack, depth, parentFile, includeAt) {
  if (depth > MAX_DEPTH) {
    const err = new PreprocessError('demasiadas inclusiones anidadas (posible ciclo)');
    err.code = 'EINCLUDECYCLE';
    throw err;
  }
  const lines = String(source).split(/\r?\n/);
  const out = [];
  const map = [];
  for (let i = 0; i < lines.length; i++) {
    const match = DIRECTIVE_RE.exec(lines[i]);
    if (!match) {
      out.push(lines[i]);
      map.push({ line: i + 1, file: parentFile || null, origin: includeAt || null });
      continue;
    }
    const once = match[1].toUpperCase() === 'INCLUDE_ONCE';
    const request = match[2].trim();
    const resolved = resolveInclude(request, baseDir, searchPaths);
    if (!resolved) {
      const err = new PreprocessError(`no se encuentra el fichero incluido "${request}"`, i + 1);
      err.code = 'EINCLUDENOTFOUND';
      throw err;
    }
    if (stack.indexOf(resolved) !== -1) {
      const err = new PreprocessError(`inclusion ciclica de "${request}"`, i + 1);
      err.code = 'EINCLUDECYCLE';
      throw err;
    }
    if (once && included.has(resolved)) continue;
    included.add(resolved);
    const text = readText(resolved);
    const child = expand(
      text,
      path.dirname(resolved),
      searchPaths,
      included,
      stack.concat(resolved),
      depth + 1,
      resolved,
      { file: parentFile || null, line: i + 1 }
    );
    out.push(String(child));
    map.push(...child.lineMap);
  }
  return withLineMap(out.join('\n'), map);
}

/**
 * @param {string} source
 * @param {object} [options] `{ baseDir, includePaths, includeOnce }`
 *   `baseDir` es el directorio del fichero que se compila (para las rutas relativas).
 *   `includeOnce` es el registro de ficheros ya incluidos (se reutiliza entre llamadas
 *   si el contenedor recompila en varias fases).
 * @returns {String} fuente expandida con `.lineMap[i]` = `{line, file, origin}` para
 *   la línea expandida i+1. `file` es null en la raíz; `origin` apunta a la directiva
 *   que trajo el bloque. El valor es un objeto String para conservar el mapa sin
 *   cambiar el contrato de texto; los consumidores deben usar `String(result)`.
 */
function preprocess(source, options) {
  const settings = options || {};
  return expand(
    source,
    settings.baseDir || process.cwd(),
    settings.includePaths || [],
    settings.includeOnce || new Set(),
    [],
    0
  );
}

module.exports = { preprocess, PreprocessError, resolveInclude };
