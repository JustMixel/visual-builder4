/*
 * M1 — Parser del lenguaje SB (subconjunto de `compilador-propio.md` §3).
 *
 * El fuente se agrupa en lineas (los saltos son significativos en SB) y se parsea
 * con descenso recursivo. Produce un AST de statements; los identificadores de
 * opcode written en HEX (`0A93:` -> 2707) se normalizan aqui.
 */
'use strict';

const { T, tokenize, LexError } = require('./lexer');
const { SIGNATURES } = require('./opcodes');

class ParseError extends Error {
  constructor(message, line) {
    super(`${message} (linea ${line})`);
    this.line = line;
  }
}

/** `0A93` -> 0x0A93 = 2707. Los ids de opcode de SB se escriben en hexadecimal. */
function opcodeId(token) {
  return parseInt(String(token.text).replace(/^0[xX]/, ''), 16);
}
const ASSIGN_OPS = new Set(['=']);
const COMPOUND_OPS = new Set(['+=', '-=', '*=', '/=']);
const COMPARE_OPS = new Set(['==', '<>', '>=', '<=', '>', '<']);
const ARITH_OPS = new Set(['+', '-', '*', '/']);
const BLOCK_ENDERS = new Set(['end', 'else', 'then', 'until']);

/** Muestra los primeros tokens culpables sin convertir el error en un volcado enorme. */
function describeTokens(tokens) {
  return tokens.slice(0, 8).map((token) => `${token.kind}:${JSON.stringify(token.text)}`).join(' ');
}

/** `not <comparacion>` invierte el operador (medido: `not 10@ >= 5` -> `29 80` = `<`). */
const COMPARISON_INVERSE = { '==': '<>', '<>': '==', '>=': '<', '<': '>=', '>': '<=', '<=': '>' };

class Parser {
  constructor(text, lookup) {
    this.lines = groupLines(tokenize(text));
    this.index = 0;
    this.lookup = lookup || null;
  }

  peekLine(offset) { return this.lines[this.index + (offset || 0)] || null; }
  atEnd() { return this.index >= this.lines.length; }

  firstWord(line) {
    if (!line || !line.length) return null;
    return line[0].kind === T.WORD ? line[0].word : null;
  }

  parse() {
    const body = [];
    while (!this.atEnd()) {
      const line = this.peekLine();
      if (!line.length) { this.index++; continue; }
      const word = this.firstWord(line);
      if (word && BLOCK_ENDERS.has(word.toLowerCase())) {
        throw new ParseError(`"${word}" sin bloque abierto`, line[0].line);
      }
      body.push(this.parseStatement());
    }
    return body;
  }

  parseStatement() {
    let line = this.peekLine();
    // `string_format 6@ = string_format "..."` (16 veces en main.txt): sanny
    // tolera el nombre repetido antes del destino; equivale a `6@ = string_format ...`.
    if (
      line.length >= 4 &&
      line[0].kind === T.WORD &&
      line[1].kind !== T.OP &&
      line[2].kind === T.OP && line[2].text === '=' &&
      line[3].kind === T.WORD &&
      line[0].word.toUpperCase() === line[3].word.toUpperCase()
    ) {
      line = line.slice(1);
    }
    const first = line[0];
    const word = this.firstWord(line);

    if (first.kind === T.DIRECTIVE) {
      this.index++;
      return { kind: 'directive', name: first.name.toUpperCase(), args: first.args, line: first.line };
    }
    if (first.kind === T.LABEL_DEF) {
      this.index++;
      return { kind: 'label', name: first.name, line: first.line };
    }
    if (word) {
      const lower = word.toLowerCase();
      if (lower === 'define') return this.parseDefine(line);
      if (lower === 'alloc') return this.parseAlloc(line);
      if (lower === 'if') return this.parseIf(line);
      if (lower === 'while') return this.parseWhile(line);
      if (lower === 'repeat') return this.parseRepeat(line);
      if (lower === 'switch') return this.parseSwitch(line);
      if (lower === 'function') return this.parseFunction(line);
      if (lower === 'break') return this.parseControl(line, 'break');
      if (lower === 'continue') return this.parseControl(line, 'continue');
      if (lower === 'return') return this.parseControl(line, 'return');
      if (lower === 'var') return this.parseVarDecl(line);
    }
    if (this.looksLikeOpcodeLine(line)) {
      const statement = this.parseOpcodeLine(line);
      this.index++;
      return statement;
    }
    // Comando por nombre con argumentos que incluyen un enum (`ScriptSound.X`):
    // debe resolverse como opcode, no como member call. Solo si el PRIMER token es
    // un comando y no hay asignacion.
    if (
      line[0].kind === T.WORD &&
      !line.some((token) => token.kind === T.OP && (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text)))
    ) {
      const bare = this.parseBareCommand(line);
      if (bare) {
        this.index++;
        return bare;
      }
    }
    const assignAt = line.findIndex(
      (token) => token.kind === T.OP && (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text))
    );
    const memberStart = assignAt >= 0 ? line[assignAt + 1] : line[0];
    if (memberStart && (memberStart.kind === T.CALL || memberStart.kind === T.DOTTED)) {
      const statement = this.makeCallNode(line, line[0].line);
      this.index++;
      return statement;
    }
    if (line[0].kind === T.WORD && !line.some((token) => token.kind === T.OP && token.text !== ',')) {
      const statement = this.parseBareCommand(line);
      if (statement) {
        this.index++;
        return statement;
      }
    }

    const statement = this.parseExpressionLine(line);
    this.index++;
    return statement;
  }

  /**
   * Sentencia de comando por nombre sin prefijo de opcode (`wait 100`,
   * `set_max_wanted_level 6`, `jump @LBL`, `jf @LBL`): sanny 4.2.0 la acepta
   * (RE 2026-10, fixtures zz_words/zz_jf). Solo comandos SIN outputs: los que
   * devuelven algo exigen la forma de asignacion y sanny descarta la llamada
   * desnuda. Devuelve null si el nombre no resuelve o no aplica, para que la
   * linea siga su camino normal (asignacion, expresion, error).
   */
  parseBareCommand(line) {
    if (!this.lookup) return null;
    const id = this.lookup.commandIdByStatementName(line[0].text);
    if (id === null || id === undefined) return null;
    const sa = this.lookup.commandById(id);
    if (sa && Array.isArray(sa.outputs) && sa.outputs.length > 0) return null;
    // Igual que en opcode explicito: sanny descarta palabras decorativas o no
    // resolubles en los argumentos (`start_new_streamed_script 0 TRADER` -> solo 0).
    const operands = [];
    for (const token of line.slice(1)) {
      if (token.kind === T.OP && token.text === ',') continue;
      if (token.kind === T.WORD) {
        if (this.lookup.constValue(token.text) === null &&
            this.lookup.constValue(token.text.toLowerCase()) === null &&
            this.lookup.modelId(token.word) === null) continue;
      }
      operands.push(token);
    }
    return { kind: 'opcode', opcode: id, operands, bare: true, line: line[0].line };
  }

  /**
   * Linea de member call: `Clase.Miembro(args)` (sin destino) o
   * `destino[, destino...] = Clase.Miembro(args)`. El CALL ya viene tokenizado por el
   * lexer (con sus args), asi que aqui solo se separan destinos y llamada.
   */
  makeCallNode(tokens, lineNo) {
    const eq = tokens.findIndex((token) => token.kind === T.OP && token.text === '=');
    if (eq === -1) {
      if (tokens.length !== 1 || (tokens[0].kind !== T.CALL && tokens[0].kind !== T.DOTTED)) {
        throw new ParseError(
          `una linea con member syntax debe ser una unica llamada [${describeTokens(tokens)}]`,
          lineNo
        );
      }
      return { kind: 'call', call: asCallToken(tokens[0]), targets: [], line: lineNo };
    }
    const targets = splitCommas(tokens.slice(0, eq)).map((group) => {
      if (group.length !== 1) throw new ParseError('destino de member call invalido', lineNo);
      return group[0];
    });
    const rest = tokens.slice(eq + 1);
    if (rest.length !== 1 || (rest[0].kind !== T.CALL && rest[0].kind !== T.DOTTED)) {
      throw new ParseError(
        `la parte derecha de "=" debe ser una llamada member [${describeTokens(rest)}]`,
        lineNo
      );
    }
    return { kind: 'call', call: asCallToken(rest[0]), targets, line: lineNo };
  }

  /** `DEFINE <CLAVE> <valor>` — el valor es opcional (`DEFINE OBJECT "nombre"`). */
  parseDefine(line) {
    this.index++;
    const nameToken = line[1];
    const valueToken = line[2];
    return {
      kind: 'define',
      keyword: line[0].text,
      name: nameToken ? nameToken.text : '',
      value: valueToken ? valueToken.text : '',
      // Tokens completos de la linea (sin `DEFINE`): `DEFINE MISSION 0 AT @M0` guarda
      // el operando `AT` y la referencia `@M0`, que no caben en `name`/`value`.
      tokens: line.slice(1),
      line: line[0].line
    };
  }

  /**
   * `Alloc($nombre, indice)` — fija una global DMA en un slot exacto. Solo surte
   * efecto ANTES del primer `DEFINE` (RE probe-alloc6); despues sanny lo ignora en
   * silencio. El indice es un entero >= 0.
   */
  parseAlloc(line) {
    const lineNo = line[0].line;
    this.index++;
    if (line.length < 6 || line[1].kind !== T.OP || line[1].text !== '(') {
      throw new ParseError('sintaxis: Alloc($nombre, indice)', lineNo);
    }
    const globalToken = line[2];
    if (!globalToken || globalToken.kind !== T.GLOBAL) {
      throw new ParseError('Alloc espera una global con nombre ($nombre)', lineNo);
    }
    if (line[3].kind !== T.OP || line[3].text !== ',') {
      throw new ParseError('Alloc: falta la coma entre el nombre y el indice', lineNo);
    }
    const indexToken = line[4];
    if (!indexToken || indexToken.kind !== T.INT || indexToken.value < 0) {
      throw new ParseError('Alloc: el indice debe ser un entero >= 0', lineNo);
    }
    if (line[5].kind !== T.OP || line[5].text !== ')') {
      throw new ParseError('Alloc: falta cerrar el parentesis', lineNo);
    }
    if (line.length > 6) {
      throw new ParseError('Alloc: sobra texto despues de ")"', lineNo);
    }
    return { kind: 'alloc', name: globalToken.name, width: globalToken.width, index: indexToken.value, line: lineNo };
  }

  /** `var` a secas abre un bloque multilinea; `var a: T, b: U` es una sola linea. */
  parseVarDecl(line) {
    const lineNo = line[0].line;
    this.index++;
    const decls = [];

    /** Consume los tokens de UNA declaracion: `<var>[ @s|@v] : <tipo>`. */
    const collect = (tokens) => {
      let name = null;
      let type = null;
      for (const token of tokens) {
        if (token.kind === T.OP) continue;
        if (name === null) { name = token.text; continue; }
        type = (type ? type + ' ' : '') + token.text;
      }
      if (name !== null) decls.push({ name, type });
    };
    const collectLine = (tokens) => {
      for (const group of splitCommas(tokens)) collect(group);
    };

    if (line.length > 1) {
      collectLine(line.slice(1));
      return { kind: 'varDecl', decls, line: lineNo };
    }

    for (;;) {
      const next = this.peekLine();
      if (!next) throw new ParseError('"var" sin "end"', lineNo);
      const nextWord = this.firstWord(next);
      if (nextWord && nextWord.toLowerCase() === 'end') {
        this.index++;
        break;
      }
      if (nextWord && BLOCK_ENDERS.has(nextWord.toLowerCase())) {
        throw new ParseError('"var" sin "end"', lineNo);
      }
      collectLine(next);
      this.index++;
    }
    return { kind: 'varDecl', decls, line: lineNo };
  }

  /**
   * `if` / `if and` / `if or`. Dos formas, conbytes DISTINTOS (sondas `k_cmp`,
   * `m_logic2`, `l_ifbody`, `n_ifmatrix`):
   *
   *   forma classic  ->  `if` + lineas de condicion + `then`   emite SIEMPRE `004D`
   *   forma inline   ->  `if <condicion> then` en una linea     NO emite `004D`
   *
   * sanny 4.2.0 se CUELGA con inline + `else` y descarta en silencio las condiciones
   * de `if and/or` en linea, asi que las dos combinaciones se rechazan aqui con un
   * error explicito en vez de compilar algo que el oraculo no respalda.
   */
  parseIf(line) {
    const lineNo = line[0].line;
    let logic = 'if';
    let inline = null;
    const rest = line.slice(1);

    if (rest.length) {
      let start = 0;
      const word = rest[0].kind === T.WORD ? rest[0].word.toLowerCase() : null;
      if (word === 'or' || word === 'and') {
        logic = word;
        start = 1;
        const tail = rest.slice(start);
        if (tail.length) {
          const err = new ParseError(
            `"if ${logic}" con la condicion en la misma linea no se puede verificar: sanny 4.2.0 descarta esas condiciones en silencio; ponlas en lineas propias antes de "then"`,
            lineNo
          );
          err.code = 'EUNVERIFIED';
          throw err;
        }
      }
      const condTokens = rest.slice(start);
      if (condTokens.length) {
        const closer = condTokens[condTokens.length - 1];
        if (!(closer.kind === T.WORD && closer.word.toLowerCase() === 'then')) {
          throw new ParseError('"if" en una sola linea debe terminar en "then"', lineNo);
        }
        inline = this.parseCondition(condTokens.slice(0, -1), lineNo);
      }
    }
    this.index++;

    const conditions = inline ? [inline] : [];
    if (!inline) {
      for (;;) {
        const next = this.peekLine();
        if (!next) throw new ParseError('"if" sin "then" ni "jf"', lineNo);
        const word = this.firstWord(next);
        if (word && word.toLowerCase() === 'then') { this.index++; break; }
        if (word && word.toLowerCase() === 'jf') {
          const target = next[1];
          if (next.length !== 2 || !target || target.kind !== T.LABEL_REF) {
            throw new ParseError('"jf" espera una referencia @label', next[0].line);
          }
          this.index++;
          return { kind: 'ifjump', logic, conditions, target, line: lineNo };
        }
        if (word && BLOCK_ENDERS.has(word.toLowerCase())) {
          throw new ParseError('"if" sin "then" ni "jf"', lineNo);
        }
        if (!next.length) { this.index++; continue; }
        // main.txt tiene un `IF` huerfano (linea 6521) seguido de asignaciones y
        // un label, sin `then` ni `jf`. Sanny emite solo la cabecera 00D6 y sigue
        // con las sentencias normales. Se devuelve un nodo `ifhead` sin salto y se
        // deja que el bloque exterior parsee el resto.
        if (!this.looksLikeConditionLine(next)) {
          return { kind: 'ifhead', logic, conditions, line: lineNo };
        }
        conditions.push(this.parseCondition(next, next[0].line));
        this.index++;
      }
    }

    const { body, terminator } = this.parseBlock('if');
    let elseBody = null;
    if (terminator === 'else') {
      if (inline) {
        const err = new ParseError('"if <condicion> then ... else" no se puede verificar: sanny 4.2.0 se cuelga al compilarlo', lineNo);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      const parsed = this.parseBlock('if');
      elseBody = parsed.body;
    }
    return { kind: 'if', logic, inline: !!inline, conditions, then: body, else: elseBody, line: lineNo };
  }

  /** `while <condicion>`: la condicion va en la misma linea como linea de opcode. */
  parseWhile(line) {
    const lineNo = line[0].line;
    const rest = line.slice(1);
    let condition;
    if (rest.length === 1 && rest[0].kind === T.WORD && /^(true|false)$/i.test(rest[0].word)) {
      condition = { kind: 'literal', value: rest[0].word.toLowerCase() === 'true', line: lineNo };
    } else {
      condition = this.parseCondition(rest, lineNo);
    }
    this.index++;
    const { body } = this.parseBlock('while');
    return { kind: 'while', condition, body, line: lineNo };
  }

  /** `repeat` ... `until <condicion>` en linea propia. */
  parseRepeat(line) {
    const lineNo = line[0].line;
    this.index++;
    const { body, terminatorLine, terminator } = this.parseBlock('repeat');
    if (terminator !== 'until') throw new ParseError('"repeat" sin "until"', lineNo);
    const condition = this.parseCondition(terminatorLine.slice(1), terminatorLine[0].line);
    return { kind: 'repeat', body, condition, line: lineNo };
  }

  /**
   * `function nombre()` ... `end`. Sanny lo compila como subrutina CLEO con
   * `0AB2` al final. main.txt solo define `clearEffects()` sin parametros ni
   * llamadas, asi que los parametros se rechazan en vez de inventar su mapeo.
   */
  parseFunction(line) {
    const lineNo = line[0].line;
    const name = line[1];
    if (!name || name.kind !== T.WORD) {
      throw new ParseError('"function" espera un nombre', lineNo);
    }
    const args = line.slice(2);
    if (!(args.length === 2 && args[0].kind === T.OP && args[0].text === '(' &&
          args[1].kind === T.OP && args[1].text === ')')) {
      const err = new ParseError('funciones con parametros no verificadas todavia', lineNo);
      err.code = 'EUNVERIFIED';
      throw err;
    }
    this.index++;
    const { body } = this.parseBlock('function');
    return { kind: 'function', name: name.word, body, line: lineNo };
  }

  /** `break` / `continue` / `return` a secas. */
  parseControl(line, kind) {
    if (line.length > 1) {
      throw new ParseError(`"${kind}" no lleva operandos`, line[0].line);
    }
    this.index++;
    return { kind, line: line[0].line };
  }

  /**
   * `SWITCH <expresion>` / `CASE <valor>` / `DEFAULT` / `END`.
   * Sanny no hace fallthrough: al terminar un CASE salta al final del switch.
   * Las etiquetas de caso pueden estar en cualquier orden; el DEFAULT se ejecuta
   * solo si ninguno coincide.
   */
  parseSwitch(line) {
    const lineNo = line[0].line;
    const expression = line.slice(1);
    if (expression.length !== 1) {
      throw new ParseError('"switch" espera una unica expresion', lineNo);
    }
    this.index++;
    const cases = [];
    let defaultBody = null;
    for (;;) {
      const next = this.peekLine();
      if (!next) throw new ParseError('"switch" sin "end"', lineNo);
      const word = this.firstWord(next);
      if (word && word.toLowerCase() === 'end') {
        this.index++;
        break;
      }
      if (word && word.toLowerCase() === 'case') {
        const value = next.slice(1);
        if (value.length !== 1) {
          throw new ParseError('"case" espera un unico valor', next[0].line);
        }
        const caseLine = next[0].line;
        this.index++;
        const body = this.parseSwitchBody();
        cases.push({ value: value[0], body, line: caseLine });
        continue;
      }
      if (word && word.toLowerCase() === 'default') {
        const defaultLine = next[0].line;
        this.index++;
        defaultBody = this.parseSwitchBody();
        continue;
      }
      if (!next.length) { this.index++; continue; }
      throw new ParseError('dentro de "switch" se esperaba CASE, DEFAULT o END', next[0].line);
    }
    return { kind: 'switch', expression: expression[0], cases, defaultBody, line: lineNo };
  }

  /** Cuerpo de un CASE/DEFAULT; no consume el siguiente CASE/DEFAULT/END. */
  parseSwitchBody() {
    const body = [];
    for (;;) {
      const line = this.peekLine();
      if (!line) throw new ParseError('"switch" sin "end"', 0);
      const word = this.firstWord(line);
      if (word) {
        const lower = word.toLowerCase();
        if (lower === 'case' || lower === 'default' || lower === 'end') return body;
        if (lower === 'then' || lower === 'else' || lower === 'until') {
          throw new ParseError(`"${word}" inesperado dentro de switch`, line[0].line);
        }
      }
      if (!line.length) { this.index++; continue; }
      body.push(this.parseStatement());
    }
  }

  /** Lee statements hasta un terminador de bloque; no consume el terminador `end`. */
  parseBlock(context) {
    const body = [];
    for (;;) {
      const line = this.peekLine();
      if (!line) throw new ParseError(`"${context}" sin cerrar`, 0);
      const word = this.firstWord(line);
      if (word) {
        const lower = word.toLowerCase();
        if (lower === 'end') {
          if (context === 'repeat') throw new ParseError('"repeat" sin "until"', line[0].line);
          this.index++;
          return { body, terminator: 'end', terminatorLine: line };
        }
        if (lower === 'else' && (context === 'if' || context === 'while')) {
          this.index++;
          return { body, terminator: 'else', terminatorLine: line };
        }
        if (lower === 'until' && context === 'repeat') {
          this.index++;
          return { body, terminator: 'until', terminatorLine: line };
        }
        if (lower === 'then') throw new ParseError('"then" inesperado', line[0].line);
      }
      if (!line.length) { this.index++; continue; }
      body.push(this.parseStatement());
    }
  }

  looksLikeOpcodeLine(tokens) {
    if (!tokens || tokens.length < 2) return false;
    if (tokens[0].kind === T.OPCODE) return true;
    if (tokens[0].kind !== T.INT) return false;
    return tokens[1].kind === T.OP && tokens[1].text === ':';
  }

  /**
   * Linea que sanny acepta como condicion dentro de `IF ... THEN/JF`: opcode
   * explicito, comparacion, member o comando marcado `is_condition` en sa.json.
   * Evita confundir `wait`/asignaciones con condiciones en un IF mal formado.
   */
  looksLikeConditionLine(tokens) {
    let rest = tokens;
    if (rest[0] && rest[0].kind === T.WORD && rest[0].word.toLowerCase() === 'not') rest = rest.slice(1);
    if (!rest.length) return false;
    if (this.looksLikeOpcodeLine(rest)) return true;
    if (rest.some((token) => token.kind === T.CALL || token.kind === T.DOTTED)) return true;
    if (rest.some((token) => token.kind === T.OP && COMPARE_OPS.has(token.text))) return true;
    if (rest[0].kind === T.WORD && this.lookup) {
      const entry = this.lookup.commandByName(rest[0].word);
      return !!(entry && entry.attrs && entry.attrs.is_condition);
    }
    return false;
  }

  /** `0004: 10@ = 5` — opcode explicito, se emite tal cual. */
  parseOpcodeLine(tokens, lineOverride) {
    if (!this.looksLikeOpcodeLine(tokens)) {
      throw new ParseError(`se esperaba una linea de opcode (id hexadecimal + ":")`, (tokens[0] || {}).line || lineOverride || 0);
    }
    const id = opcodeId(tokens[0]);
    let rest = tokens.slice(2);
    const entry = this.lookup ? this.lookup.commandById(id) : null;
    if (entry) {
      // `0AF1: write_int 49 ...`: el nombre de la sentencia es opcional aqui.
      if (rest[0] && rest[0].kind === T.WORD && entry.name &&
          rest[0].word.toUpperCase() === String(entry.name).toUpperCase()) {
        rest = rest.slice(1);
      }
    }
    // Texto decorativo del formato SCM (`write_int`, `model`, `available`) y
    // etiquetas de parametro (`section`, `key`) no son operandos. Solo se
    // conservan WORD que sean constantes o modelos resolubles. Las firmas
    // estaticas con `kw` (0A8C, 0256) SI necesitan sus palabras decorativas.
    if (!SIGNATURES[id] || !SIGNATURES[id].args.includes('kw')) {
      rest = rest.filter((token) => {
        if (token.kind !== T.WORD) return true;
        const text = token.text;
        if (this.lookup.constValue(text) !== null) return true;
        if (this.lookup.constValue(text.toLowerCase()) !== null) return true;
        if (this.lookup.modelId(token.word) !== null) return true;
        return false;
      });
    }
    return {
      kind: 'opcode',
      opcode: id,
      operands: parseOperands(rest, tokens[0].line),
      line: tokens[0].line
    };
  }

  /**
   * Linea de condicion: `0038: 10@ == 5` (opcode explicito), `10@ == 5` (inferencia),
   * `Clase.Miembro(args)` (member) o cualquiera de ellas con `not` delante.
   *
   * `not` + linea `xxxx:` NO compila en sanny (se descarta en silencio): se rechaza con
   * `EUNVERIFIED`. `not` sobre una comparacion invierte el operador; sobre una condicion
   * member pone el bit `0x8000` en el opcode (medido 2026-10).
   */
  parseCondition(tokens, lineNo) {
    let negate = false;
    let rest = tokens;
    if (rest[0] && rest[0].kind === T.WORD && rest[0].word.toLowerCase() === 'not') {
      negate = true;
      rest = rest.slice(1);
    }
    if (this.looksLikeOpcodeLine(rest)) {
      if (negate) {
        const err = new ParseError(
          `"not" delante de una linea de opcode (xxxx:) no se puede verificar: sanny 4.2.0 descarta la condicion en silencio`,
          lineNo
        );
        err.code = 'EUNVERIFIED';
        throw err;
      }
      return this.parseOpcodeLine(rest, lineNo);
    }
    // Condicion escrita como comando sin opcode explicito:
    // `has_streamed_script_loaded {id} 0` (el `{08AB:}` es comentario).
    // `not` SI invierte en esta forma: probe-notbare/cmp-not 2026-11
    // (`not is_message_being_displayed` -> 0x876F; `{0846:} not ...` -> 0x8846).
    // Va ANTES de member porque los argumentos pueden ser enums DOTTED
    // (`is_car_tyre_burst ... WheelId.FrontLeft`).
    if (rest.length && rest[0].kind === T.WORD) {
      const bare = this.parseBareCommand(rest);
      if (bare) {
        if (negate) {
          if (bare.kind === 'opcode') bare.opcode |= 0x8000;
          else bare.negate = true;
        }
        return bare;
      }
    }
    if (rest.some((token) => token.kind === T.CALL || token.kind === T.DOTTED)) {
      const node = this.makeCallNode(rest, lineNo);
      node.negate = negate;
      return node;
    }
    const condition = this.parseComparison(rest, lineNo);
    if (negate) {
      const inverted = COMPARISON_INVERSE[condition.operator];
      if (!inverted) throw new ParseError(`"not" no vale con "${condition.operator}"`, lineNo);
      condition.operator = inverted;
    }
    return condition;
  }

  /** `10@ == 5` — dos operandos y exactamente un operador de comparacion. */
  parseComparison(tokens, lineNo) {
    let operator = null;
    const operands = [];
    for (const token of tokens) {
      if (token.kind === T.OP) {
        if (COMPARE_OPS.has(token.text)) {
          if (operator) throw new ParseError('dos operadores de comparacion en una misma condicion', token.line);
          operator = token.text;
          continue;
        }
        if (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text) || ARITH_OPS.has(token.text)) {
          throw new ParseError(`"${token.text}" no es una comparacion`, token.line);
        }
        throw new ParseError(`operador inesperado "${token.text}"`, token.line);
      }
      operands.push(token);
    }
    if (!operator) throw new ParseError('una condicion necesita ==, <>, >=, <=, > o <', lineNo);
    if (operands.length !== 2) {
      throw new ParseError(`una condicion tiene 2 operandos, hay ${operands.length}`, lineNo);
    }
    return { kind: 'cond', operator, left: operands[0], right: operands[1], line: lineNo };
  }

  /**
   * `10@ = 5` / `40@ += 50@` / `0@ = 10@ + 11@` — el opcode hay que inferirlo y el
   * `value` puede ser un token simple o un nodo `binop` (`x = a + b`).
   */
  parseExpressionLine(line) {
    const lineNo = line[0].line;
    const assignIndex = line.findIndex(
      (token) => token.kind === T.OP && (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text))
    );
    if (assignIndex < 0) {
      if (line.some((token) => token.kind === T.OP && COMPARE_OPS.has(token.text))) {
        const err = new ParseError('una comparacion no es una sentencia; ponla dentro de if/while o usa el opcode explicito', lineNo);
        err.code = 'ECONDITIONHERE';
        throw err;
      }
      const err = new ParseError('una expresion sin asignacion necesita el opcode explicito (0038: 10@ == 5)', lineNo);
      err.code = 'EUNSUPPORTED';
      throw err;
    }
    const assignOps = line.filter(
      (token) => token.kind === T.OP && (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text))
    );
    if (assignOps.length > 1) {
      throw new ParseError('dos operadores de asignacion en una misma linea', lineNo);
    }
    const operator = line[assignIndex].text;
    const targets = splitCommas(line.slice(0, assignIndex)).map((group) => {
      if (group.length !== 1) throw new ParseError('destino de asignacion invalido', lineNo);
      return group[0];
    });
    const rhs = line.slice(assignIndex + 1);
    if (!targets.length) throw new ParseError('asignacion sin destino', lineNo);
    if (!rhs.length) throw new ParseError('asignacion sin valor', lineNo);

    // Forma de asignacion a comando: `destino[, destino...] = comando args...`.
    // Sanny la acepta para comandos CON salida y emite los mismos bytes que la forma
    // `0AA7: name args... destino...` (golden 56, y multi-salida en main.txt).
    if (rhs[0].kind === T.WORD) {
      const entry = this.lookup ? this.lookup.commandByName(rhs[0].word) : null;
      // `string_format 6@ = string_format "..." args` (forma que acepta sanny):
      // el destino va PRIMERO en 0AD3, no al final como en otros outputs.
      if (entry && parseInt(entry.id, 16) === 0x0ad3 && targets.length === 1) {
        return {
          kind: 'opcode',
          opcode: 0x0ad3,
          operands: [targets[0], ...rhs.slice(1)],
          line: lineNo
        };
      }
      if (entry && (entry.output || []).length > 0) {
        if ((entry.output || []).length !== targets.length) {
          throw new ParseError(
            `"${rhs[0].word}" tiene ${(entry.output || []).length} salida(s) pero hay ${targets.length} destino(s)`,
            lineNo
          );
        }
        const inputNames = new Set((entry.input || []).map((input) => String(input.name).toLowerCase()));
        const args = rhs.slice(1).filter((token) => {
          if (token.kind === T.OP && (token.text === ')' || token.text === ',')) return false;
          // Etiquetas de parametro sin llaves (`... section "START" key "X"`).
          if (token.kind === T.WORD && inputNames.has(token.word.toLowerCase())) return false;
          return true;
        });
        if (args.some((token) => token.kind === T.OP && token.text !== ',')) {
          throw new ParseError(`argumentos de "${rhs[0].word}" no soportados`, lineNo);
        }
        const id = parseInt(entry.id, 16);
        // La forma con NOMBRE de comando (aunque lleve `dest =`) emite el
        // output al FINAL, como sa.json. El target-first es solo para lineas
        // de opcode explicito (`0AF0: 1@ = ...`). Medido en probe-target-order.
        return {
          kind: 'opcode',
          opcode: id,
          operands: [...args, ...targets],
          line: lineNo
        };
      }
    }

    if (targets.length !== 1) {
      throw new ParseError('solo los comandos con salida admiten varios destinos', lineNo);
    }
    const target = targets[0];
    let value;
    if (rhs.length === 1) {
      value = rhs[0];
    } else {
      const operators = rhs.filter((token) => token.kind === T.OP && ARITH_OPS.has(token.text));
      const operands = rhs.filter((token) => !(token.kind === T.OP && ARITH_OPS.has(token.text)));
      if (operators.length !== 1) {
        throw new ParseError('una expresion aritmetica admite un solo operador (+, -, * o /)', lineNo);
      }
      if (operands.length !== 2) {
        throw new ParseError(`una expresion aritmetica tiene 2 operandos, hay ${operands.length}`, lineNo);
      }
      value = { kind: 'binop', operator: operators[0].text, left: operands[0], right: operands[1], line: lineNo };
    }
    return { kind: 'expr', operator, target, value, line: lineNo };
  }
}

/** Una forma sin parentesis (`Camera.SetBehindPlayer`) equivale a una llamada sin args. */
function asCallToken(token) {
  return token.kind === T.CALL ? token : { ...token, kind: T.CALL, args: [] };
}

function splitCommas(tokens) {
  const groups = [];
  let cur = [];
  for (const token of tokens) {
    if (token.kind === T.OP && token.text === ',') { groups.push(cur); cur = []; continue; }
    cur.push(token);
  }
  if (cur.length) groups.push(cur);
  return groups.filter((g) => g.length);
}

/**
 * Quita los operadores y devuelve la lista de operandos de una linea de opcode
 * explicito. `0058: 30@ += 1` deja `[30@, 1]`: el operador lo describe el opcode.
 */
function parseOperands(tokens, line) {
  const out = [];
  for (const token of tokens) {
    if (token.kind === T.OP) {
      if (token.text === ',') continue;
      if (ASSIGN_OPS.has(token.text) || COMPOUND_OPS.has(token.text) || COMPARE_OPS.has(token.text)) continue;
      if (ARITH_OPS.has(token.text)) continue;
      throw new ParseError(`operador inesperado "${token.text}"`, line);
    }
    out.push(token);
  }
  return out;
}

/** Agrupa los tokens en lineas, descartando EOL/EOF. */
function groupLines(tokens) {
  const lines = [];
  let cur = [];
  for (const token of tokens) {
    if (token.kind === T.EOL) {
      if (cur.length) { lines.push(cur); cur = []; }
      continue;
    }
    if (token.kind === T.EOF) break;
    cur.push(token);
  }
  if (cur.length) lines.push(cur);
  return lines;
}

/** Parsea un fuente SB completo y devuelve su AST. `lookup` (opcional) habilita la
 * forma de asignacion a comando: `0@ = call_function_return ...` (sanny la acepta y
 * emite los mismos bytes que la forma `0AA7:` — golden 56). */
function parse(text, lookup) {
  return new Parser(text, lookup).parse();
}

module.exports = { parse, Parser, ParseError, opcodeId, LexError };
