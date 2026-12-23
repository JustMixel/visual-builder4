/*
 * M1 — Lexer del lenguaje SB (subconjunto de `compilador-propio.md` §3).
 *
 * Tokeniza linea a linea, sin juntar lineas: SB es un lenguaje de statements y los
 * saltos de linea son significativos (`then` / `else` / `end` van sueltos).
 * Los comentarios `//`, `{ ... }` y `/* ... *\/` y las lineas en blanco se descartan aqui.
 */
'use strict';

const T = {
  INT: 'int',
  FLOAT: 'float',
  OPCODE: 'opcode',
  STRING: 'string',
  GXT: 'gxt',
  GLOBAL: 'global',
  LOCAL: 'local',
  ARRAY: 'array',
  ADMA: 'adma',
  MODEL: 'model',
  DOTTED: 'dotted',
  CALL: 'call',
  LABEL_REF: 'labelRef',
  LABEL_DEF: 'labelDef',
  WORD: 'word',
  OP: 'op',
  DIRECTIVE: 'directive',
  EOL: 'eol',
  EOF: 'eof'
};

class LexError extends Error {
  constructor(message, line, col) {
    super(`${message} (linea ${line}, col ${col})`);
    this.line = line;
    this.col = col;
  }
}

const IDENT_PART = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;
const HEX = /[0-9A-Fa-f]/;

const TWO_CHAR_OPS = ['==', '>=', '<=', '<>', '+=', '-=', '*=', '/=', '->'];
const ONE_CHAR_OPS = ['=', '<', '>', '+', '-', '*', '/', '(', ')', ',', ':', '.'];

function isIdentPart(ch) { return ch !== undefined && IDENT_PART.test(ch); }
function isDigit(ch) { return ch !== undefined && DIGIT.test(ch); }

class Tokenizer {
  constructor(text) {
    this.text = String(text);
    this.pos = 0;
    this.line = 1;
    this.col = 1;
    this.atLineStart = true;
  }

  eof() { return this.pos >= this.text.length; }
  peek(offset) { return this.text[this.pos + (offset || 0)]; }

  advance() {
    const ch = this.text[this.pos++];
    if (ch === '\n') { this.line++; this.col = 1; } else { this.col++; }
    return ch;
  }

  fail(message, line, col) { throw new LexError(message, line || this.line, col || this.col); }

  skipBlanks() {
    while (!this.eof() && (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\r')) this.advance();
  }

  /** Tokeniza toda la entrada. Devuelve una lista plana con marcas de EOL. */
  tokenize() {
    const tokens = [];
    for (;;) {
      this.skipBlanks();
      if (this.eof()) break;
      if (this.peek() === '/' && this.peek(1) === '/') {
        while (!this.eof() && this.peek() !== '\n') this.advance();
        continue;
      }
      // `/* ... */` es un COMENTARIO de bloque (el fuente real lo usa para desactivar
      // tramos enteros de codigo). Como en `{ ... }`, los saltos de linea internos se
      // conservan como EOL para no fusionar sentencias de los dos extremos.
      if (this.peek() === '/' && this.peek(1) === '*') {
        const openLine = this.line;
        const openCol = this.col;
        this.advance();
        this.advance();
        while (!this.eof() && !(this.peek() === '*' && this.peek(1) === '/')) {
          if (this.peek() === '\n') {
            tokens.push({ kind: T.EOL, text: '\n', line: this.line, col: this.col });
            this.atLineStart = true;
          }
          this.advance();
        }
        if (this.eof()) this.fail('comentario /* sin cerrar', openLine, openCol);
        this.advance();
        this.advance();
        continue;
      }
      // `{ ... }` es un COMENTARIO de bloque (distinto de la directiva `{$...}`). Sanny lo
      // emite mucho al descompilar (`{minutes}`, `{section}`, ...) y lo ignora al compilar.
      // Los saltos de linea dentro del comentario se conservan como EOL para no fusionar
      // dos sentencias.
      if (this.peek() === '{' && this.peek(1) !== '$') {
        this.advance();
        while (!this.eof() && this.peek() !== '}') {
          if (this.peek() === '\n') {
            tokens.push({ kind: T.EOL, text: '\n', line: this.line, col: this.col });
            this.atLineStart = true;
          }
          this.advance();
        }
        if (this.peek() === '}') this.advance();
        continue;
      }
      if (this.peek() === '\n') {
        tokens.push({ kind: T.EOL, text: '\n', line: this.line, col: this.col });
        this.advance();
        this.atLineStart = true;
        continue;
      }
      // Un `}` SUELTO se ignora: sanny tolera la llave de cierre huerfana del fuente
      // real (`073C:} damage_car_door ...` compila igual que `{073C:} ...`, probe
      // stray-brace) en vez de rechazar la linea.
      if (this.peek() === '}') {
        this.advance();
        continue;
      }
      const token = this.readToken();
      this.atLineStart = false;
      tokens.push(token);
    }
    tokens.push({ kind: T.EOF, text: '', line: this.line, col: this.col });
    return tokens;
  }

  readToken() {
    const line = this.line;
    const col = this.col;
    const start = this.pos;
    const ch = this.peek();
    const at = { line, col };
    const finish = (kind, text, extra) => Object.assign({ kind, text, line, col, at }, extra || {});

    if (ch === '{' && this.peek(1) === '$') return this.readDirective(line, col);
    // `:` solo abre una definicion de label al principio de la linea; dentro de la
    // linea es el separador `0000: NOP`.
    if (ch === ':' && this.atLineStart) return this.readLabelDef(line, col);
    if (ch === '@') {
      this.advance();
      let name = '';
      while (isIdentPart(this.peek())) name += this.advance();
      if (!name) this.fail('referencia de label vacia tras @', line, col);
      return finish(T.LABEL_REF, name, { name });
    }
    if (ch === '"' || ch === "'") return this.readQuoted(ch, line, col);
    if (ch === '&') return this.readAdma(line, col);
    if (ch === '#') return this.readModel(line, col);
    if (ch === '$' || ((ch === 's' || ch === 'v') && this.peek(1) === '$')) return this.readGlobal(line, col);
    // Id de opcode con letra inicial (`A500:` = `2500 | 8000`, la inversion de una
    // condicion sa.json): sin esto el lexer lo lee como WORD y el `:` sobra.
    if ((isDigit(ch) || /[A-Fa-f]/.test(ch)) && this.looksLikeOpcodeId()) return this.readOpcodeId(line, col);
    if (isDigit(ch) || ((ch === '-' || ch === '+') && isDigit(this.peek(1)))) {
      const number = this.readNumber(line, col);
      if (this.peek() === '@') return this.readLocalSuffix(start, number.digits, line, col);
      if (number.isFloat) {
        // Extension del round-trip real (2026-10): `42L` fuerza int32 (`01`); sin el
        // sufijo `encodeInt` compacta a 04/05. Solo un `L` a secas lo activa.
        if ((this.peek() === 'L' || this.peek() === 'l') && !isIdentPart(this.peek(1))) {
          this.fail('sufijo L no vale en un float', line, col);
        }
        return finish(T.FLOAT, number.text, { value: number.value, isFloat: number.isFloat });
      }
      if ((this.peek() === 'L' || this.peek() === 'l') && !isIdentPart(this.peek(1))) {
        this.advance();
        return finish(T.INT, number.text + 'L', { value: number.value, forcedInt32: true });
      }
      return finish(T.INT, number.text, { value: number.value });
    }
    if (/[A-Za-z_]/.test(ch)) {
      let word = '';
      while (isIdentPart(this.peek())) word += this.advance();
      // TIMERA/TIMERB son locales especiales de SCM.INI: local 32/33 (probe 2026-11).
      if (/^TIMERA$/i.test(word)) return finish(T.LOCAL, word, { index: 32 });
      if (/^TIMERB$/i.test(word)) return finish(T.LOCAL, word, { index: 33 });
      // `NOMBRE?ID` (modelo sin `#`) y `NOMBRE?` seguido de digitos.
      if (this.peek() === '?' && isDigit(this.peek(1))) {
        this.advance();
        let digits = '';
        while (isDigit(this.peek())) digits += this.advance();
        return finish(T.MODEL, word + '?' + digits, { hash: false, name: word, id: parseInt(digits, 10) });
      }
      // `Class.Member` / `Class.Member(args)` — cadena con punto.
      if (this.peek() === '.') return this.readDotted(word, line, col, start);
      return finish(T.WORD, word, { word });
    }
    // Separador interno que inserta el desazucar de declaraciones multiples
    // (`int A, B = 0`). Sanny no usa `;`, pero el fuente real solo lo tiene dentro
    // de strings/comentarios, que este punto no alcanza.
    if (ch === ';') {
      this.advance();
      return { kind: T.EOL, text: ';', line, col, at: { line, col } };
    }
    const two = ch + this.peek(1);
    if (TWO_CHAR_OPS.includes(two)) {
      this.advance();
      this.advance();
      return finish(T.OP, two);
    }
    if (ONE_CHAR_OPS.includes(ch)) {
      this.advance();
      return finish(T.OP, ch);
    }
    return this.fail(`caracter inesperado ${JSON.stringify(ch)}`, line, col);
  }

  /** `{$CLEO .cs}` / `{$NOSOURCE}` / `{$INCLUDE ruta}` — siempre cabe en una linea. */
  readDirective(line, col) {
    const start = this.pos;
    this.advance();
    this.advance();
    let name = '';
    while (isIdentPart(this.peek())) name += this.advance();
    if (!name) this.fail('directiva sin nombre', line, col);
    const args = [];
    let arg = '';
    while (!this.eof() && this.peek() !== '\n' && this.peek() !== '}') {
      const ch = this.peek();
      if (/\s/.test(ch)) {
        if (arg) { args.push(arg); arg = ''; }
      } else {
        arg += this.advance();
        continue;
      }
      this.advance();
    }
    if (arg) args.push(arg);
    if (this.peek() === '}') this.advance();
    return { kind: T.DIRECTIVE, text: this.text.slice(start, this.pos), line, col, at: { line, col }, name, args };
  }

  readLabelDef(line, col) {
    this.advance();
    let name = '';
    while (isIdentPart(this.peek())) name += this.advance();
    if (!name) this.fail('definicion de label sin nombre tras :', line, col);
    return { kind: T.LABEL_DEF, text: ':' + name, line, col, at: { line, col }, name };
  }

  /**
   * Cadena con comillas simples (`'GXTKEY'`) o dobles (`"texto"`).
   * Extension 2026-10 para el round-trip del `main.scm` real:
   *   - escapes `\\`, `\'` y `\"` (el descompilador emite backslashes y comillas
   *     escapadas: 131 strings con `\` y 19 con `'` en el main real);
   *   - sufijo `/8` o `/16` tras la comilla de cierre para forzar la codificacion
   *     fixed (`09`/`0F`; el binario real tiene 18 operandos `0F`).
   */
  readQuoted(quote, line, col) {
    this.advance();
    let value = '';
    for (;;) {
      if (this.eof() || this.peek() === '\n') this.fail('cadena sin cerrar antes del fin de linea', line, col);
      const ch = this.peek();
      if (ch === '\\') {
        const next = this.peek(1);
        if (next === '\\' || next === "'" || next === '"') {
          this.advance();
          value += this.advance();
          continue;
        }
      }
      if (ch === quote) break;
      value += this.advance();
    }
    this.advance();
    let forceWidth = null;
    if (this.peek() === '/' && (this.peek(1) === '8' || this.peek(1) === '1')) {
      void this.advance(); // '/'
      if (this.peek() === '8') {
        forceWidth = 8;
        this.advance();
      } else if (this.peek(1) === '6') {
        this.advance();
        this.advance();
        forceWidth = 16;
      } else {
        this.fail('sufijo de string invalido; usa /8 o /16', line, col);
      }
    }
    return { kind: quote === '"' ? T.STRING : T.GXT, text: value, value, forceWidth, line, col, at: { line, col } };
  }

  readAdma(line, col) {
    this.advance();
    let digits = '';
    while (this.peek() !== undefined && HEX.test(this.peek())) digits += this.advance();
    if (!digits) this.fail('offset ADMA vacio tras &', line, col);
    return { kind: T.ADMA, text: digits, offset: parseInt(digits, 16), line, col, at: { line, col } };
  }

  /**
   * `#NOMBRE` o `#NOMBRE?ID`. El `?` opcional lleva un id explicito. `#NOMBRE?ID` es
   * INVALIDO en sanny (se descarta, RE 2026-10): el lexer lo acepta y `codegen` lo
   * rechaza con `EUNVERIFIED` en vez de descartarlo en silencio.
   */
  readModel(line, col) {
    const start = this.pos;
    this.advance(); // '#'
    let name = '';
    while (isIdentPart(this.peek())) name += this.advance();
    if (!name) this.fail('modelo sin nombre tras "#"', line, col);
    let id = null;
    if (this.peek() === '?') {
      this.advance();
      let digits = '';
      while (isDigit(this.peek())) digits += this.advance();
      if (!digits) this.fail('modelo con "?" sin id', line, col);
      id = parseInt(digits, 10);
    }
    return { kind: T.MODEL, text: this.text.slice(start, this.pos), line, col, at: { line, col }, hash: true, name, id };
  }

  /**
   * `Class.Member` (miembro de enum / constante de clase) o `Class.Member(args)`
   * (llamada member). Los args se guardan ya tokenizados, un grupo por coma de nivel
   * superior, para que el parser los trate sin volver a mirar texto.
   */
  readDotted(first, line, col, start) {
    const parts = [first];
    while (this.peek() === '.') {
      this.advance();
      let segment = '';
      while (isIdentPart(this.peek())) segment += this.advance();
      if (!segment) this.fail('miembro sin nombre tras "."', line, col);
      parts.push(segment);
    }
    if (this.peek() === '(') {
      const inner = this.readBalanced('(', ')');
      const args = this.splitTop(inner).map((group) => this.subTokens(group, line, col));
      return { kind: T.CALL, text: this.text.slice(start, this.pos), line, col, at: { line, col }, parts, args };
    }
    return { kind: T.DOTTED, text: this.text.slice(start, this.pos), line, col, at: { line, col }, parts };
  }

  /**
   * `$NAME` (ancho 4), `s$NAME` (8) o `v$NAME` (16). Un nombre totalmente numerico
   * (`$5`) es un slot explicito; el resto es una DMA-variable a la que el compilador
   * asigna slot (§2.3: sanny arranca los globales DMA en el slot 202).
   *
   * El sufijo `[indice]` de un array global suma `indice * stride` al slot base
   * (probes indexed-global: `$PLAYER[3]`@202 -> slot 205, `s$ARR[2]`@202 -> slot 206).
   * Solo el nombre BASE va al chunk VAR; el indice no crea una entrada nueva.
   */
  readGlobal(line, col) {
    const start = this.pos;
    let width = 4;
    if (this.peek() === 's' || this.peek() === 'v') {
      width = this.peek() === 's' ? 8 : 16;
      this.advance();
    }
    if (this.peek() !== '$') this.fail('se esperaba $ tras el prefijo de variable string', line, col);
    this.advance();
    let name = '';
    while (isIdentPart(this.peek())) name += this.advance();
    if (!name) this.fail('variable global sin nombre', line, col);
    const numeric = /^[0-9]+$/.test(name);
    let index = null;
    if (this.peek() === '[') {
      const inner = this.readBalanced('[', ']');
      const trimmed = inner.trim();
      if (!/^[0-9]+$/.test(trimmed)) {
        this.fail(`indice de array global no literal: "${trimmed}"`, line, col);
      }
      index = parseInt(trimmed, 10);
    }
    return {
      kind: T.GLOBAL,
      text: this.text.slice(start, this.pos),
      name,
      width,
      numeric,
      slot: numeric ? parseInt(name, 10) : null,
      index,
      line,
      col,
      at: { line, col }
    };
  }

  /**
   * Un id de opcode de SB se escribe en hexadecimal de 4 digitos (`0A93`, `0038`).
   * Los que llevan letras (`0A93:`) no se pueden leer como numero decimal, asi que se
   * reconocen por la forma ">=4 digitos hex seguidos de ':'". `0x1D6:` cae en la rama
   * normal de numero hexadecimal y tambien acaba en un opcode valido.
   */
  looksLikeOpcodeId() {
    let i = 0;
    while (this.peek(i) !== undefined && HEX.test(this.peek(i))) i++;
    return i >= 4 && this.peek(i) === ':';
  }

  readOpcodeId(line, col) {
    let raw = '';
    while (this.peek() !== undefined && HEX.test(this.peek())) raw += this.advance();
    return { kind: T.OPCODE, text: raw, line, col, at: { line, col } };
  }

  readNumber(line, col) {
    const start = this.pos;
    let raw = '';
    let negative = false;
    if (this.peek() === '-' || this.peek() === '+') {
      negative = this.peek() === '-';
      raw += this.advance();
    }
    const signlessStart = this.pos;
    if (this.peek() === '0' && (this.peek(1) === 'x' || this.peek(1) === 'X')) {
      this.advance();
      this.advance();
      let hex = '';
      while (this.peek() !== undefined && HEX.test(this.peek())) hex += this.advance();
      if (!hex) this.fail('literal hexadecimal sin digitos', line, col);
      return { text: this.text.slice(start, this.pos), digits: this.text.slice(signlessStart, this.pos), value: (negative ? -1 : 1) * parseInt(hex, 16), isFloat: false };
    }
    while (isDigit(this.peek())) raw += this.advance();
    const digits = raw;
    let isFloat = false;
    if (this.peek() === '.' && isDigit(this.peek(1))) {
      isFloat = true;
      raw += this.advance();
      while (isDigit(this.peek())) raw += this.advance();
    }
    return { text: raw, digits, value: isFloat ? parseFloat(raw) : parseInt(raw, 10), isFloat };
  }

  /**
   * Sufijo `@` de una variable local. Ya se leyeron los digitos, asi que aqui solo
   * se consume `@`, el eventual `s`/`v`, y el `(indice,tamanoTIPO)` de un array.
   */
  readLocalSuffix(start, digits, line, col) {
    const at = { line, col };
    this.advance();
    let width = 4;
    if (this.peek() === 's' || this.peek() === 'v') {
      width = this.peek() === 's' ? 8 : 16;
      this.advance();
    }
    const index = parseInt(digits, 10);
    if (this.peek() !== '(') {
      return { kind: T.LOCAL, text: this.text.slice(start, this.pos), index, width, line, col, at };
    }
    const inner = this.readBalanced('(', ')');
    const parts = this.splitTop(inner);
    if (parts.length < 2) this.fail(`array mal formado ${JSON.stringify(this.text.slice(start, this.pos))}`, line, col);
    const indexToken = this.subToken(parts[0], line, col);
    const sizeToken = this.subTokenText(parts[1], line, col);
    const sizeMatch = /^([0-9]+)([ifsv]?)$/i.exec(sizeToken);
    if (!sizeMatch) this.fail(`tamaño de array invalido: "${sizeToken}"`, line, col);
    const size = parseInt(sizeMatch[1], 10);
    const elementType = (sizeMatch[2] || 'i').toLowerCase();
    return {
      kind: T.ARRAY,
      text: this.text.slice(start, this.pos),
      index,
      width,
      elementType,
      size,
      ref: { slot: index, index: indexToken.kind === T.LOCAL ? indexToken.index : indexToken.value, size },
      indexToken,
      line,
      col,
      at
    };
  }

  readBalanced(open, close) {
    this.advance();
    let depth = 1;
    let out = '';
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === open) depth++;
      if (ch === close) {
        depth--;
        if (depth === 0) { this.advance(); return out; }
      }
      if (ch === '\n') this.fail('parentesis sin cerrar antes del fin de linea');
      out += this.advance();
    }
    this.fail('parentesis sin cerrar');
  }

  /**
   * Parte una lista de argumentos por las comas de NIVEL SUPERIOR. Las comas dentro
   * de strings (`"GUY: ..., amigo."`) o de comentarios `{...}` no separan: el fuente
   * real tiene muchos `Text.PrintStringNow("...", 3200)` con comas en el texto.
   */
  splitTop(text) {
    const out = [];
    let depth = 0;
    let quote = null;
    let brace = 0;
    let cur = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        cur += ch;
        if (ch === '\\' && (text[i + 1] === '\\' || text[i + 1] === "'" || text[i + 1] === '"')) {
          cur += text[++i];
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (brace > 0) {
        cur += ch;
        if (ch === '{') brace++;
        else if (ch === '}') brace--;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
      if (ch === '{') { brace = 1; cur += ch; continue; }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  subToken(text, line, col) {
    const tokens = this.subTokens(text, line, col);
    return tokens[0];
  }

  /** Texto plano de un fragmento (para `5i`, que el lexer parte en INT + WORD). */
  subTokenText(text, line, col) {
    return this.subTokens(text, line, col).map((t) => t.text).join('');
  }

  subTokens(text, line, col) {
    const sub = new Tokenizer(text);
    let tokens;
    try {
      tokens = sub.tokenize();
    } catch (error) {
      // Los fragmentos se tokenizan aparte: sin re-anclar, el error perderia la linea
      // real del fuente y diria "linea 1" (el fragmento entero).
      if (error instanceof LexError) this.fail(`${error.message} en ${JSON.stringify(text)}`, line, col);
      throw error;
    }
    tokens = tokens.filter((t) => t.kind !== T.EOL && t.kind !== T.EOF);
    if (!tokens.length) this.fail('fragmento vacio dentro de un array', line, col);
    return tokens;
  }
}

/** Tokeniza `text` y devuelve la lista de tokens (con EOL/EOF incluidos). */
function tokenize(text) {
  return new Tokenizer(text).tokenize();
}

module.exports = { T, Tokenizer, tokenize, LexError, isIdentPart, isDigit };
