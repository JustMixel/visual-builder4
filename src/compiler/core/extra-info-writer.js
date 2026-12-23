/*
 * M1 — Escritor del bloque "extra info" de SB4 (inverso exacto de `extra-info.cjs`).
 *
 * Estructura (§2.1b/§2.1c, verificada 15/15 goldens por `verify-extra-info.cjs`):
 *
 *   CODE
 *   ["VAR\0"  <count u32> { <nombre\0> <slot u32> }]   <- solo si hay globales con nombre
 *   "FLAG\0" 04 <V:3B>                                 <- cabecera de la tabla de chunks
 *   ["SRC\0"  <len u32> <fuente verbatim CRLF>]        <- solo si CLEO/EXTERNAL y no $NOSOURCE
 *   <u32 = offset absoluto del PRIMER chunk>
 *   "__SBFTR\0"
 *
 * El `V` de 3 bytes sale de 15/15 goldens con una sola regla:
 *   0x14 = contenedor CLEO/EXTERNAL + hay `SRC`
 *   0x04 = contenedor CLEO/EXTERNAL + sin `SRC` (`{$NOSOURCE}`)
 *   0x00 = `main.scm` (sin `{$CLEO}`/`{$EXTERNAL}`)
 * Los tres valores estan observados; la SEMANTICA de cada bit sigue siendo RE
 * abierta hasta poder generar goldens con otras combinaciones de directivas.
 */
'use strict';

const FOOTER = '__SBFTR\0';
const VAR_FLAG_SRC = 0x14;
const FLAG_CLEO = 0x04;

function u32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

/**
 * El fuente se guarda verbatim con TODOS los finales de linea en CRLF y termina
 * siempre en UN solo CRLF. Verificado 13/13 goldens con `SRC`.
 */
function sourceToPayload(source) {
  const crlf = String(source).replace(/\r\n|\r|\n/g, '\r\n');
  return crlf.replace(/(\r\n)*$/, '\r\n');
}

function extraInfoFlags(options) {
  const isCleo = options.format === 'cleo' || options.format === 'external';
  const hasSource = isCleo && !options.noSource && typeof options.source === 'string' && options.source.length > 0;
  if (!isCleo) return 0x00;
  return hasSource ? VAR_FLAG_SRC : FLAG_CLEO;
}

/**
 * Ensambla `code + extra info`.
 *
 * @param {Buffer} code    codigo ya emitido
 * @param {object} options { format, noSource, source, variables: [{name, slot}] }
 * @returns {Buffer}
 */
function writeExtraInfo(code, options) {
  const table = [];
  const variables = options.variables || [];
  if (variables.length) {
    const chunk = [Buffer.from('VAR\0', 'latin1'), Buffer.from(u32(variables.length))];
    for (const variable of variables) {
      chunk.push(Buffer.from(String(variable.name), 'latin1'), Buffer.from([0x00]), Buffer.from(u32(variable.slot)));
    }
    table.push(Buffer.concat(chunk));
  }
  table.push(Buffer.concat([
    Buffer.from('FLAG\0', 'latin1'),
    Buffer.from([0x04, extraInfoFlags(options) & 0xff, (extraInfoFlags(options) >> 8) & 0xff, (extraInfoFlags(options) >> 16) & 0xff])
  ]));
  if (options.format === 'cleo' || options.format === 'external') {
    if (!options.noSource && typeof options.source === 'string' && options.source.length) {
      const payload = sourceToPayload(options.source);
      table.push(Buffer.concat([
        Buffer.from('SRC\0', 'latin1'),
        Buffer.from(u32(Buffer.byteLength(payload, 'latin1'))),
        Buffer.from(payload, 'latin1')
      ]));
    }
  }
  return Buffer.concat([
    code,
    ...table,
    Buffer.from(u32(code.length)),
    Buffer.from(FOOTER, 'latin1')
  ]);
}

module.exports = { writeExtraInfo, sourceToPayload, extraInfoFlags, FOOTER, VAR_FLAG_SRC, FLAG_CLEO };
