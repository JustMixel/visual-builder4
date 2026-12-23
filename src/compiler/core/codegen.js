/*
 * M1 — Codegen: AST -> bytes.
 *
 * Emiticion en una sola pasada con parcheo de labels: el encoding de un label es
 * siempre `01` + int32 (5 bytes de ancho fijo), asi que los offsets no se mueven al
 * rellenar los destinos y no hace falta medir primero.
 *
 * Signo de los labels (§2.1, goldens 02/07): en `.cs` (CLEO headerless) se guarda
 * `-fileOffset`; en `main.scm` se guarda `+fileOffset`.
 */
'use strict';

const { T } = require('./lexer');
const format = require('./format');
const {
  SIGNATURES,
  INFERRED_ASSIGNMENT,
  VARIABLE_ASSIGNMENT,
  ifLogicByte,
  COMPOUND_ASSIGN,
  BINARY_ASSIGN,
  CONDITION,
  CROSS_SCOPE_GLOBAL_FIRST,
  saSignatureKinds,
  rawSaEntry
} = require('./opcodes');
const { typeFamily } = require('./symbols');

/** Opcode `00D6` = cabecera de bloque `if`; el int8 siguiente es el tipo de logica. */
const OP_IF = 0x00d6;
const OP_GOTO_IF_FALSE = 0x004d;
const OP_JUMP = 0x0002;
const OP_RETURN = 0x0051;

class CompileError extends Error {
  constructor(message, line) {
    super(line ? `${message} (linea ${line})` : message);
    this.line = line;
  }
}

class ByteWriter {
  constructor() {
    this.bytes = [];
    this.patches = [];
    this.labels = new Map();
  }

  get length() { return this.bytes.length; }

  put(values) {
    for (const value of values) {
      if (value < 0 || value > 0xff) throw new CompileError(`byte fuera de rango: ${value}`);
      this.bytes.push(value);
    }
  }

  patchInt32(at, value) {
    this.bytes[at] = value & 0xff;
    this.bytes[at + 1] = (value >>> 8) & 0xff;
    this.bytes[at + 2] = (value >>> 16) & 0xff;
    this.bytes[at + 3] = (value >>> 24) & 0xff;
  }

  /** Reserva un label de 5 bytes y devuelve el sitio a parchear. */
  reserveLabel(name) {
    const at = this.bytes.length;
    this.put(format.encodeLabel(0));
    this.patches.push({ name, at });
    return at;
  }

  bindLabel(name) { this.labels.set(name, this.bytes.length); }

  bindLabelAt(name, offset) { this.labels.set(name, offset); }

  endsWithJumpTo(name) {
    const patch = this.patches[this.patches.length - 1];
    return Boolean(patch)
      && patch.name === name
      && patch.at + 5 === this.length
      && this.bytes[patch.at - 2] === 0x02
      && this.bytes[patch.at - 1] === 0x00;
  }

  resolve() {
    // Offsets (relativos al codigo) de los labels de mision, en orden. Un patch cuyo
    // sitio cae dentro de una mision usa la convencion de labels de mision del
    // main.scm real (159 refs medidas en SD): salto interno -> -(offset desde el
    // inicio de la mision); referencia al cuerpo principal -> offset absoluto.
    const starts = (this.missionLabels || [])
      .map((name) => this.labels.get(name))
      .filter((offset) => offset !== undefined)
      .sort((a, b) => a - b);
    for (const patch of this.patches) {
      let value;
      const cross = this.externalRefs ? this.externalRefs.get(patch.name) : undefined;
      if (cross !== undefined && !this.labels.has(patch.name)) {
        // Ref desde un script externo a un label del cuerpo principal: raw POSITIVO
        // con el offset absoluto de fichero. Medido en script.img de SD: las 8 refs
        // (4 de TRADER, 4 de WSWITCH) van como int32 positivo (0x157C4, 0x156B9,
        // 0x158B0, 0x156CE, 0x15B8C x4) — la misma convencion que las refs cruzadas
        // de misiones. La nota previa "raw negativo" fue un error de medicion.
        value = cross;
      } else {
        const target = this.labels.get(patch.name);
        if (target === undefined) throw new CompileError(`label sin resolver: @${patch.name}`);
        value = this.encodeTarget(patch.name, target, patch.at, starts);
      }
      // `at` apunta al type code `01`; el int32 empieza un byte despues.
      this.patchInt32(patch.at + 1, value);
    }
    return Buffer.from(this.bytes);
  }

  /**
   * Los labels se guardan como offsets del FICHERO, no del codigo (§2.1):
   *   `.cs`     -> `-fileOffset`  (el codigo empieza en 0, asi que es `-codeOffset`)
   *   `.scm`    -> `+fileOffset`  (= `codeBase + codeOffset`, con el header delante)
   * Verificado con golden 07: `:MAIN_LOOP` esta en el offset 11 del codigo y se
   * referencia como 0xA7 = 167 = 156 (header) + 11.
   *
   * Excepcion medida (main.scm real de SD, round-trip 2026-10): una instruccion
   * DENTRO de una mision guarda sus saltos internos como `-(target - inicioDeMision)`
   * y sus refs al cuerpo principal como offset absoluto de fichero. `patchAt` (el
   * type code `01` del operando) decide la mision contenedora: es el ultimo inicio
   * de mision <= patchAt.
   */
  encodeTarget(name, offset, patchAt, missionStarts) {
    const fileOffset = (this.codeBase || 0) + offset;
    if (this.labelSign === 'negative') return -fileOffset;
    if (missionStarts && missionStarts.length) {
      let start;
      for (const s of missionStarts) {
        if (s <= patchAt) start = s;
        else break;
      }
      if (start !== undefined && offset >= start) return -(offset - start);
    }
    return fileOffset;
  }
}

class Codegen {
  constructor(options) {
    this.options = options || {};
    this.symbols = options.symbols;
    this.lookup = options.lookup || null;
    // En `main.scm`: nombres de la tabla `DEFINE OBJECTS` -> indice negativo.
    this.objectModels = options.objectModels || null;
    this.writer = new ByteWriter();
    this.writer.labelSign = this.options.labelSign === 'negative' ? 'negative' : 'positive';
    this.writer.codeBase = this.options.codeBase || 0;
    // Nombres de los labels de mision (`DEFINE MISSION n AT @nombre`): activan la
    // convencion de labels de mision en `resolve` (ver el comentario alli).
    this.writer.missionLabels = options.missionLabels || null;
    // Labels del cuerpo principal para los scripts externos (`nombre -> offset
    // absoluto de fichero`): activan las refs cruzadas con raw negativo en `resolve`.
    this.writer.externalRefs = options.externalRefs || null;
    this.generated = 0;
    // Pila de bloques con destino de break/continue (while/repeat/switch).
    this.controlStack = [];
    // Usos de variables locales: `{ index, offset }` con `offset` relativo al codigo.
    // Lo consume `writer.computeMissionPlan` para calcular el campo D de la seccion
    // MISSIONS de un `main.scm` (mayor numero de locales de una mision).
    this.localUses = [];
  }

  /** Registra un uso de la variable local `index` en la posicion actual del codigo. */
  noteLocal(index) {
    this.localUses.push({ index, offset: this.writer.length });
  }

  nextLabel(prefix) {
    this.generated += 1;
    return `${prefix}$${this.generated}`;
  }

  /** Emite `opcode` + un operando label. El opcode va ANTES del operando. */
  emitJump(opcode, labelName) {
    this.writer.put([opcode & 0xff, (opcode >> 8) & 0xff]);
    this.writer.reserveLabel(labelName);
  }

  emitStatements(statements) {
    for (const node of statements) this.emitStatement(node);
  }

  emitStatement(node) {
    switch (node.kind) {
      case 'directive':
      case 'define':
      case 'alloc':
      case 'varDecl':
        return; // no emiten codigo
      case 'label':
        this.writer.bindLabel(node.name);
        return;
      case 'opcode':
        return this.emitOpcodeLine(node);
      case 'call':
        return this.emitMemberCall(node, false);
      case 'expr':
        return this.emitInferredExpression(node);
      case 'if':
        return this.emitIf(node);
      case 'ifjump':
        return this.emitIfJump(node);
      case 'ifhead':
        return this.emitIfHead(node);
      case 'while':
        return this.emitWhile(node);
      case 'repeat':
        return this.emitRepeat(node);
      case 'switch':
        return this.emitSwitch(node);
      case 'function':
        return this.emitFunction(node);
      case 'break':
        return this.emitBreak(node);
      case 'continue':
        return this.emitContinue(node);
      case 'return':
        this.writer.put([OP_RETURN & 0xff, (OP_RETURN >> 8) & 0xff]);
        return;
      default:
        throw new CompileError(`statement no soportado: ${node.kind}`, node.line);
    }
  }

  /**
   * `if` / `if and` / `if or`: `00D6` + int8 de logica + condiciones crudas +
   * `004D` a la rama else (o al final) + cuerpo + `0002` al final + rama else.
   * goldens 04 (if/else) y 11 (if or e if).
   *
   * La forma INLINE (`if <condicion> then` en una linea) NO lleva `004D`: el cuerpo
   * cae justo detras y el flujo sigue por el final del bloque. goldens: ninguno de M1
   * (por eso M1 no lo soportaba); verificado con las sondas `k_cmp`/`l_ifbody`.
   */
  emitIf(node) {
    const writer = this.writer;
    const logic = ifLogicByte(node.logic, node.conditions);
    if (logic === null) {
      throw this.inferenceError(
        `"${node.logic}" no es un bloque de condiciones conocido`,
        node
      );
    }
    writer.put([OP_IF & 0xff, (OP_IF >> 8) & 0xff]);
    // El int8 de logica siempre se emite como int8 crudo (tipo 04 + byte 0..255): con
    // la regla lineal los valores >= 128 existen (and-256 -> 0xFF) y `encodeInt` los
    // promoveria a int16, que sanny no hace (RE 2026-10, fixture zz_and256).
    writer.put([0x04, logic & 0xff]);
    for (const condition of node.conditions) this.emitCondition(condition);

    if (node.inline) {
      if (node.else) {
        const err = new CompileError('la forma inline de "if" no admite "else" todavia', node.line);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      this.emitStatements(node.then);
      return;
    }

    const elseLabel = this.nextLabel('else');
    const endLabel = this.nextLabel('endif');
    this.emitJump(OP_GOTO_IF_FALSE, elseLabel);
    this.emitStatements(node.then);
    if (node.else) this.emitJump(OP_JUMP, endLabel);
    writer.bindLabel(elseLabel);
    if (node.else) {
      this.emitStatements(node.else);
      writer.bindLabel(endLabel);
    }
  }

  /**
   * Forma de salto explicito de Sanny: `if <condiciones> jf @label`. Emite la
   * cabecera `00D6` + logica + condiciones y un unico `004D` al label; no abre
   * bloque, asi que no lleva END ni cuerpo propio.
   */
  emitIfJump(node) {
    const logic = ifLogicByte(node.logic, node.conditions);
    if (logic === null) {
      throw this.inferenceError(`"${node.logic}" no es un bloque de condiciones conocido`, node);
    }
    this.writer.put([OP_IF & 0xff, (OP_IF >> 8) & 0xff]);
    this.writer.put([0x04, logic & 0xff]);
    for (const condition of node.conditions) this.emitCondition(condition);
    this.emitJump(OP_GOTO_IF_FALSE, node.target.name);
  }

  /**
   * `IF` huerfano (sin THEN ni JF): sanny emite la cabecera `00D6` y las
   * condiciones que alcance a leer, pero no ningun salto (probe malformed-if).
   */
  emitIfHead(node) {
    const logic = ifLogicByte(node.logic, node.conditions);
    if (logic === null) {
      throw this.inferenceError(`"${node.logic}" no es un bloque de condiciones conocido`, node);
    }
    this.writer.put([OP_IF & 0xff, (OP_IF >> 8) & 0xff]);
    this.writer.put([0x04, logic & 0xff]);
    for (const condition of node.conditions) this.emitCondition(condition);
  }

  /**
   * `while`: condicion + `004D` al final + cuerpo + `0002` a la condicion.
   * golden 14: el salto de vuelta apunta al offset de la condicion, no a un label
   * nombrado, asi que se enlaza a un label sintetico en ese offset.
   */
  emitWhile(node) {
    const writer = this.writer;
    const condName = this.nextLabel('whileCond');
    writer.bindLabelAt(condName, writer.length);
    if (node.condition.kind === 'literal') {
      if (!node.condition.value) {
        // `while false`: sanny omite el cuerpo por completo (probe 2026-11).
        return;
      }
      const exitLabel = this.nextLabel('whileEnd');
      this.controlStack.push({ type: 'loop', breakLabel: exitLabel, continueLabel: condName });
      this.emitStatements(node.body);
      this.controlStack.pop();
      this.emitJump(OP_JUMP, condName);
      writer.bindLabel(exitLabel);
      return;
    }
    this.emitCondition(node.condition);
    const exitLabel = this.nextLabel('whileEnd');
    this.emitJump(OP_GOTO_IF_FALSE, exitLabel);
    this.controlStack.push({ type: 'loop', breakLabel: exitLabel, continueLabel: condName });
    this.emitStatements(node.body);
    this.controlStack.pop();
    this.emitJump(OP_JUMP, condName);
    writer.bindLabel(exitLabel);
  }

  /** `repeat` = cuerpo + condicion + `004D` al inicio del cuerpo. golden 14. */
  emitRepeat(node) {
    const writer = this.writer;
    const backName = this.nextLabel('repeatBack');
    const condName = this.nextLabel('repeatCond');
    const exitLabel = this.nextLabel('repeatEnd');
    writer.bindLabelAt(backName, writer.length);
    this.controlStack.push({ type: 'loop', breakLabel: exitLabel, continueLabel: condName });
    this.emitStatements(node.body);
    this.controlStack.pop();
    writer.bindLabel(condName);
    // Sanny acepta en `until` un comando member que NO es condicion (p. ej.
    // `Streaming.RequestCarRecording(038)`): lo emite como llamada normal y el
    // `004D` de vuelta queda detras (probe until-request 2026-11).
    if (node.condition.kind === 'call' && !this.isConditionCall(node.condition)) {
      this.emitMemberCall(node.condition, false);
    } else {
      this.emitCondition(node.condition);
    }
    this.emitJump(OP_GOTO_IF_FALSE, backName);
    writer.bindLabel(exitLabel);
  }

  /**
   * `switch`: una comparacion `expresion == valor` por CASE, salto al siguiente
   * chequeo si no coincide y `0002` al final tras cada cuerpo (sin fallthrough).
   * El DEFAULT se emite al final, solo si ningun CASE coincidio.
   */
  emitSwitch(node) {
    const writer = this.writer;
    const endLabel = this.nextLabel('switchEnd');
    const defaultLabel = node.defaultBody ? this.nextLabel('switchDefault') : null;
    const checks = node.cases.map(() => this.nextLabel('switchCheck'));
    for (let i = 0; i < node.cases.length; i++) {
      const item = node.cases[i];
      const next = i + 1 < node.cases.length
        ? checks[i + 1]
        : (defaultLabel || endLabel);
      writer.bindLabel(checks[i]);
      this.emitCondition({
        kind: 'cond',
        operator: '==',
        left: node.expression,
        right: item.value,
        line: item.line
      });
      this.emitJump(OP_GOTO_IF_FALSE, next);
      this.controlStack.push({ type: 'switch', breakLabel: endLabel });
      this.emitStatements(item.body);
      this.controlStack.pop();
      // Un `break` del ultimo CASE ya salta al final del switch: sanny no repite
      // el salto de cierre (probe-switch2 2026-11). Con `break` dentro de un loop
      // el destino es el final del loop, asi que el salto de cierre si se emite.
      if (!writer.endsWithJumpTo(endLabel)) this.emitJump(OP_JUMP, endLabel);
    }
    if (defaultLabel) {
      writer.bindLabel(defaultLabel);
      this.emitStatements(node.defaultBody);
    }
    writer.bindLabel(endLabel);
  }

  /**
   * `function name()` ... `end`: Sanny emite el cuerpo inline y despues el
   * retorno CLEO `0AB2` sin valores (`b2 0a 04 00 00` en el probe 2026-11).
   */
  emitFunction(node) {
    this.emitStatements(node.body);
    this.writer.put([0xb2, 0x0a, 0x04, 0x00, 0x00]);
  }

  emitBreak(node) {
    // Sanny liga `break` al bucle mas cercano aunque haya un `switch` entre medias
    // (probe-break 2026-11: en `while true { switch ... case: break }` salta al
    // final del while, no al del switch). Solo si no hay bucle cae al switch.
    for (let i = this.controlStack.length - 1; i >= 0; i--) {
      const block = this.controlStack[i];
      if (block.type === 'loop' && block.breakLabel) {
        return this.emitJump(OP_JUMP, block.breakLabel);
      }
    }
    for (let i = this.controlStack.length - 1; i >= 0; i--) {
      const block = this.controlStack[i];
      if (block.breakLabel) return this.emitJump(OP_JUMP, block.breakLabel);
    }
    const err = new CompileError('"break" fuera de un bucle o switch', node.line);
    err.code = 'EUNVERIFIED';
    throw err;
  }

  emitContinue(node) {
    for (let i = this.controlStack.length - 1; i >= 0; i--) {
      const block = this.controlStack[i];
      if (block.type === 'loop') return this.emitJump(OP_JUMP, block.continueLabel);
    }
    const err = new CompileError('"continue" fuera de un bucle', node.line);
    err.code = 'EUNVERIFIED';
    throw err;
  }

  /**
   * Condiciones de `if`/`while`/`until`. Un nodo `cond` (`10@ == 5`) NO lleva opcode
   * explicito: se infiere con la tabla `CONDITION` de `opcodes.js`. Un nodo `opcode`
   * se emite CRUDO, tal cual, sin el bit 0x8000 — si el fuente lo pone, es suyo.
   */
  emitCondition(node) {
    if (node.kind === 'cond') return this.emitInferredCondition(node);
    if (node.kind === 'call') return this.emitMemberCall(node, true);
    return this.emitOpcodeLine(node);
  }

  isConditionCall(node) {
    if (!this.lookup) return false;
    const dotted = node.call.parts.join('.');
    const entry = this.lookup.commandByMember(dotted);
    return !!(entry && entry.attrs && entry.attrs.is_condition);
  }

  /**
   * Member syntax `Clase.Miembro(args)` (con o sin `target = ...`), y condiciones
   * member (`Char.IsDead(x)` en un `if`). Reglas medidas (RE 2026-10, fixture 21):
   *   - operandos = inputs en orden de `sa.json` y LUEGO los `output[]` crudos.
   *   - `attrs.is_condition` emite opcode + inputs, SIN target; `not` pone el bit
   *     `0x8000` en el opcode.
   *   - N salidas -> N destinos crudos, en orden.
   */
  emitMemberCall(node, asCondition) {
    const dotted = node.call.parts.join('.');
    let entry = this.lookup ? this.lookup.commandByMember(dotted) : null;
    // Sanny resuelve los metodos heredados de AudioStream3D contra AudioStream
    // (Remove/SetVolume/SetState; probe audiostream 2026-11).
    if (!entry && /^Audiostream3D\./i.test(dotted)) {
      entry = this.lookup ? this.lookup.commandByMember(`AudioStream.${dotted.split('.').slice(1).join('.')}`) : null;
    }
    // `Release` es alias de `Remove` en AudioStream/Audiostream/AudioStream3D
    // (probe audiostream-release 2026-11: los tres emiten 0AAE).
    if (!entry && /^Audiostream(?:3D)?\.Release$/i.test(dotted)) {
      entry = this.lookup ? this.lookup.commandByMember('AudioStream.Remove') : null;
    }
    if (!entry) {
      const err = new CompileError(`el miembro "${dotted}" no esta en la biblioteca de comandos (sa.json)`, node.line);
      err.code = 'EUNKNOWNMEMBER';
      throw err;
    }
    const inputs = entry.input || [];
    const outputs = entry.output || [];
    const attrs = entry.attrs || {};
    // Forma con la salida como argumento final: `Char.GetHealth($char, $health)`.
    // Sanny la acepta sin `target =`; los ultimos argumentos son los targets.
    let callTargets = node.targets;
    let argGroups = node.call.args;
    // Varargs de sa.json (`arguments`, p. ej. Debugger.Trace): fijos + resto,
    // terminador `00`. Medido 2026-11; solo soportado sin salidas.
    const varargIndex = inputs.findIndex((param) => param.type === 'arguments' || param.type === '...');
    if (varargIndex >= 0) {
      if (asCondition || outputs.length || callTargets.length || varargIndex !== inputs.length - 1) {
        const err = new CompileError(`varargs de "${dotted}" en esta forma no estan verificados`, node.line);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      const fixedInputs = inputs.slice(0, varargIndex);
      if (argGroups.length < fixedInputs.length) {
        throw new CompileError(`falta el argumento "${fixedInputs[argGroups.length].name}" de "${dotted}"`, node.line);
      }
      const fixedGroups = argGroups.slice(0, fixedInputs.length);
      const varargGroups = argGroups.slice(fixedInputs.length);
      if (varargGroups.some((group) => group.length !== 1)) {
        const err = new CompileError(`varargs de "${dotted}" deben ser valores simples`, node.line);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      const fixedOperands = this.mapCallArgs(fixedGroups, fixedInputs, dotted, node.line);
      this.emitMemberVarargs(parseInt(entry.id, 16), fixedInputs, fixedOperands,
        varargGroups.map((group) => group[0]), node.line);
      return;
    }
    if (!asCondition && outputs.length && !callTargets.length &&
        argGroups.length === inputs.length + outputs.length) {
      const tail = argGroups.slice(inputs.length);
      if (tail.every((group) => group.length === 1)) {
        callTargets = tail.map((group) => group[0]);
        argGroups = argGroups.slice(0, inputs.length);
      }
    }
    const operands = this.mapCallArgs(argGroups, inputs, dotted, node.line);

    if (asCondition) {
      if (!attrs.is_condition) {
        const err = new CompileError(`"${dotted}" no es una condicion (attrs.is_condition) y no vale en un if/while`, node.line);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      if (node.targets.length) {
        const err = new CompileError(`una condicion member no lleva destino: sanny descarta la linea`, node.line);
        err.code = 'EUNVERIFIED';
        throw err;
      }
      let opcode = parseInt(entry.id, 16);
      if (node.negate) opcode |= 0x8000;
      this.emitMemberBytes(opcode, inputs, operands, [], node.line);
      return;
    }

    if (outputs.length && callTargets.length !== outputs.length) {
      throw new CompileError(`"${dotted}" tiene ${outputs.length} salida(s) pero hay ${callTargets.length} destino(s)`, node.line);
    }
    if (!outputs.length && callTargets.length) {
      const err = new CompileError(`"${dotted}" no tiene salidas y se le dio un destino`, node.line);
      err.code = 'EUNVERIFIED';
      throw err;
    }
    this.emitMemberBytes(parseInt(entry.id, 16), inputs, operands, callTargets, node.line);
  }

  emitMemberBytes(opcode, inputTypes, operands, targets, line) {
    const writer = this.writer;
    writer.put([opcode & 0xff, (opcode >> 8) & 0xff]);
    for (let i = 0; i < inputTypes.length; i++) {
      writer.put(this.encodeTyped(inputTypes[i].type, operands[i], line));
    }
    for (const target of targets) writer.put(this.encodeTargetOperand(target, line));
  }

  emitMemberVarargs(opcode, inputTypes, operands, varargs, line) {
    const writer = this.writer;
    writer.put([opcode & 0xff, (opcode >> 8) & 0xff]);
    for (let i = 0; i < inputTypes.length; i++) {
      writer.put(this.encodeTyped(inputTypes[i].type, operands[i], line));
    }
    for (const token of varargs) writer.put(this.encodeValueOperand(token, line));
    writer.put([0x00]);
  }

  /**
   * Ordena los args de una llamada member por posicion o por nombre (`edad: 4`) al
   * `input[]` de `sa.json`. Solo se admite una de las dos formas (sanny no mezcla) y
   * no se admiten expresiones dentro de un arg (sanny descarta esa linea).
   */
  mapCallArgs(argGroups, inputs, dotted, line) {
    const operands = new Array(inputs.length).fill(null);
    let named = false;
    let positional = false;
    let cursor = 0;
    for (const group of argGroups) {
      let name = null;
      let value = null;
      if (group.length === 3 && group[1].kind === T.OP && group[1].text === ':' && group[0].kind === T.WORD) {
        name = group[0].word;
        value = group[2];
        named = true;
      } else if (group.length === 1) {
        value = group[0];
        positional = true;
      } else {
        const err = new CompileError(
          `argumento de "${dotted}" no soportado (usa "valor" o "nombre: valor"; las expresiones se descartan en sanny)`,
          line
        );
        err.code = 'EUNVERIFIED';
        throw err;
      }
      if (name !== null) {
        const index = inputs.findIndex((param) => param.name && param.name.toLowerCase() === name.toLowerCase());
        if (index < 0) throw new CompileError(`"${dotted}" no tiene un parametro "${name}"`, line);
        if (operands[index] !== null) throw new CompileError(`parametro "${name}" repetido en "${dotted}"`, line);
        operands[index] = value;
      } else {
        if (cursor >= inputs.length) throw new CompileError(`"${dotted}" espera ${inputs.length} argumento(s)`, line);
        operands[cursor++] = value;
      }
    }
    if (named && positional) {
      const err = new CompileError(`"${dotted}" mezcla argumentos por posicion y por nombre`, line);
      err.code = 'EUNVERIFIED';
      throw err;
    }
    for (let i = 0; i < operands.length; i++) {
      if (operands[i] === null) throw new CompileError(`falta el argumento "${inputs[i].name}" de "${dotted}"`, line);
    }
    return operands;
  }

  /** Operando tipado por el tipo de `sa.json`: modelo (`model_*`) o enum vs escalar. */
  encodeTyped(saType, token, line) {
    if (!token) throw new CompileError('argumento faltante en una llamada member', line);
    if (token.kind === T.MODEL) return this.encodeModelOperand(token, line);
    if (token.kind === T.DOTTED) return this.encodeEnumOperand(token, line);
    if (token.kind === T.ARRAY) return this.encodeValueOperand(token, line);
    return this.encodeScalar(token, line);
  }

  /**
   * Modelo: inmediato compacto SIN type code propio (`#HMYST`=48 -> `04 30`,
   * `#DYNAMITE`=1654 -> `05 76 06`). Un modelo como variable se emite como operando de
   * variable. `#NOMBRE?ID` es invalido (sanny descarta la linea, RE 2026-10).
   */
  encodeModelOperand(token, line) {
    if (token.kind !== T.MODEL) return this.encodeScalar(token, line);
    if (token.hash && token.id !== null) {
      const err = new CompileError(
        `"#${token.name}?${token.id}" no es valido: sanny descarta "#NOMBRE?ID" (usa "#NOMBRE" o "NOMBRE?ID")`,
        line
      );
      err.code = 'EUNVERIFIED';
      throw err;
    }
    let id = token.id;
    if (id === null && this.objectModels) {
      const negative = this.objectModels.get(token.name.toUpperCase());
      if (negative !== undefined) return format.encodeInt(negative);
    }
    if (id === null) {
      id = this.lookup ? this.lookup.modelId(token.name) : null;
      if (id === null) {
        const err = new CompileError(`el modelo "${token.name}" no esta en la tabla de modelos (.ide del juego)`, line);
        err.code = 'EUNRESOLVEDWORD';
        throw err;
      }
    }
    return format.encodeInt(id);
  }

  /** Miembro de enum (`PedType.CivMale`): entero compacto, sin type code propio. */
  encodeEnumOperand(token, line) {
    const scope = token.parts[0];
    const member = token.parts.slice(1).join('.');
    const value = this.lookup ? this.lookup.enumValue(scope, member) : null;
    if (value === null) {
      const err = new CompileError(`"${token.text}" no es un miembro de enum conocido`, line);
      err.code = 'EUNRESOLVEDWORD';
      throw err;
    }
    return format.encodeInt(value);
  }

  /**
   * `10@ == 5` -> opcode de condicion. La familia (int/float) la decide el LITERAL si
   * lo hay, y si no los tipos declarados: es lo que hace sanny (`10@ == 1.0` sale por
   * la familia float aunque `10@` sea Int, sonda `matrix3`).
   */
  emitInferredCondition(node) {
    const left = this.describe(node.left);
    const right = this.describe(node.right);
    if (left.shape === 'other' || right.shape === 'other') {
      throw this.inferenceError(
        `no se puede inferir la condicion "${node.left.text} ${node.operator} ${node.right.text}": solo se admiten variables y literales`,
        node
      );
    }
    if (left.family === 'string' || right.family === 'string') {
      this.emitStringCondition(node, left, right);
      return;
    }

    let family;
    if (left.shape === 'lit') family = left.family;
    else if (right.shape === 'lit') family = right.family;
    else if (left.family && right.family && left.family !== right.family) {
      throw this.inferenceError(
        `"${node.left.text} ${node.operator} ${node.right.text}" mezcla un ${left.family} y un ${right.family}: sanny 4.2.0 emite un 0x004D generico que pierde el operador, asi que se rechaza en vez de adivinar`,
        node
      );
    } else {
      family = left.family || right.family;
    }
    if (!family || family === 'string') {
      throw this.inferenceError(
        `falta el tipo de "${node.left.text}" o "${node.right.text}": declaralo con "var 10@: Int" para que la condicion sea inequivoca`,
        node
      );
    }

    const crossScope = (left.shape === 'lvar' && right.shape === 'var') || (left.shape === 'var' && right.shape === 'lvar');
    let key = `${left.shape}:${right.shape}`;
    let operands = [node.left, node.right];
    if (crossScope && CROSS_SCOPE_GLOBAL_FIRST.has(node.operator) && left.shape === 'lvar') {
      // sanny normaliza `==`/`<>` a (global, local) pase lo que pase el orden escrito.
      key = 'var:lvar';
      operands = [node.right, node.left];
    }
    if (left.shape === 'lit' && (node.operator === '==' || node.operator === '<>')) {
      // La igualdad tambien se normaliza a (variable, literal), aunque el fuente
      // escriba `10 == $var` (probe lit-var/lit-lvar 2026-11).
      key = `${right.shape}:lit`;
      operands = [node.right, node.left];
    }

    const table = CONDITION[family];
    const row = table ? table[key] : null;
    const opcode = row ? row[node.operator] : undefined;
    if (opcode === undefined) {
      throw this.inferenceError(
        `no hay opcode verificado para "${node.left.text} ${node.operator} ${node.right.text}" (familia ${family}, forma ${key})`,
        node
      );
    }
    this.emitOpcode(opcode, ['value', 'value'], operands, node.line);
  }

  /**
   * Comparacion de strings (`s$A == 'GXT'`). Opcodes medidos 2026-11:
   *   s$ global 8 -> 05AD, 0@s local 8 -> 05AE,
   *   v$ global 16 -> 08F9, 0@v local 16 -> 08FA.
   * Solo `==` y `<>` (con bit 0x8000); el resto no esta verificado.
   */
  emitStringCondition(node, left, right) {
    let variable = null;
    let literal = null;
    if ((left.shape === 'var' || left.shape === 'lvar') && right.shape === 'lit') {
      variable = node.left;
      literal = node.right;
    } else if (left.shape === 'lit' && (right.shape === 'var' || right.shape === 'lvar')) {
      variable = node.right;
      literal = node.left;
    }
    if (!variable || !literal || (node.operator !== '==' && node.operator !== '<>')) {
      throw this.inferenceError(
        `comparacion de strings no verificada: "${node.left.text} ${node.operator} ${node.right.text}"`,
        node
      );
    }
    const width = variable.width === 16 ? 16 : 8;
    let opcode;
    if (variable.kind === T.GLOBAL) opcode = width === 16 ? 0x08f9 : 0x05ad;
    else if (variable.kind === T.LOCAL) opcode = width === 16 ? 0x08fa : 0x05ae;
    else {
      throw this.inferenceError(`comparacion de strings sobre "${variable.text}" no verificada`, node);
    }
    if (node.operator === '<>') opcode |= 0x8000;
    const writer = this.writer;
    writer.put([opcode & 0xff, (opcode >> 8) & 0xff]);
    writer.put(this.encodeScalar(variable, node.line));
    writer.put(this.encodeStringOperand(literal, node.line));
  }

  /** Descriptor de un operando para la inferencia: forma + familia de tipo. */
  describe(token) {
    if (!token) return { shape: 'other', family: null };
    if (token.kind === T.LOCAL) {
      return { shape: 'lvar', family: typeFamily(this.symbols.typeOf(token)) || (token.width === 8 || token.width === 16 ? 'string' : null) };
    }
    if (token.kind === T.GLOBAL) {
      return { shape: 'var', family: typeFamily(this.symbols.typeOf(token)) || (token.width === 8 || token.width === 16 ? 'string' : null) };
    }
    if (token.kind === T.INT) return { shape: 'lit', family: 'int' };
    if (token.kind === T.FLOAT) return { shape: 'lit', family: 'float' };
    if (token.kind === T.STRING || token.kind === T.GXT) return { shape: 'lit', family: 'string' };
    if (token.kind === T.ARRAY) return { shape: 'array', family: null };
    return { shape: 'other', family: null };
  }

  inferenceError(message, node) {
    const err = new CompileError(message, node ? node.line : undefined);
    err.code = 'EUNVERIFIED';
    return err;
  }

  /**
   * Linea `XXXX: ...` escrita a mano (incluidas las RAW del round-trip: opcodes de
   * sa.json y ids con bit `0x8000`). Orden de resolucion:
   *   1. `SIGNATURES`_estatico (goldens M1). `00D6` es una firma mas.
   *   2. sa.json, con la firma del id base cuando el id lleva el bit — el BIT se
   *      emite tal cual: el id escrito en el fuente ES el id del binario.
   * Lo que ninguna de las dos sepa -> `EUNKNOWOPCODE`.
   */
  emitOpcodeLine(node) {
    // Comando por nombre (`is_player_playing 0`): la firma correcta es la de
    // sa.json. SIGNATURES tiene formas minadas con `kw` que solo aplican al
    // texto explicito con nombre (`0256: player 0 defined`).
    if (node.bare) {
      const bareEntry = rawSaEntry(node.opcode, this.lookup);
      if (bareEntry) {
        this.emitOpcode(node.opcode, saSignatureKinds(bareEntry), node.operands, node.line);
        return;
      }
    }
    const staticSig = SIGNATURES[node.opcode];
    if (staticSig && !staticSig.synthetic) {
      // Dos formas legales para las lineas RAW del round-trip: la estatica
      // minada (`0256: player $PLAYER_CHAR defined`) y la que emite el disasm
      // con el nombre de sa.json (`0256: IS_PLAYER_PLAYING $PLAYER_CHAR`). El
      // desempate es la cuenta de operandos con el nombre ya retirado: la
      // forma sa.json solo puede tener tantos operandos como kinds sa.json.
      const entry = rawSaEntry(node.opcode, this.lookup);
      const saName = entry && entry.name ? String(entry.name) : null;
      const first = node.operands[0];
      if (
        saName &&
        first &&
        first.kind === T.WORD &&
        first.word.toLowerCase() === saName.toLowerCase()
      ) {
        const saOperands = this.stripOpcodeName(node, entry);
        const kinds = saSignatureKinds(entry);
        if (saOperands.length === kinds.length) {
          this.emitOpcode(node.opcode, kinds, saOperands, node.line);
          return;
        }
      }
      const operands = this.stripOpcodeName(node, staticSig);
      let kinds = staticSig.args;
      // Una firma minada con `kw` espera las palabras decorativas. El
      // descompilador emite la forma POSICIONAL de sa.json (p. ej.
      // `0A8C: WRITE_MEMORY addr size value 0`); si la cuenta no casa con la
      // firma estatica, se usa la de sa.json.
      if (kinds.includes('kw') && operands.length !== kinds.length) {
        const entry = rawSaEntry(node.opcode, this.lookup);
        const saKinds = entry ? saSignatureKinds(entry) : null;
        if (saKinds && saKinds.length === operands.length) kinds = saKinds;
      }
      // Algunas firmas tienen el target PRIMERO (0209, 0107, 0AF0), pero la
      // forma con nombre de sa.json pone el output al FINAL. Si el primer
      // operando no puede ser destino y el ultimo si, se gira la FIRMA y se
      // respeta el orden del fuente (fixture 57; probe-0209-target).
      if (kinds[0] === 'target' && operands.length > 1 &&
          !this.isTargetToken(operands[0]) && this.isTargetToken(operands[operands.length - 1])) {
        kinds = [...kinds.slice(1), kinds[0]];
      }
      this.emitOpcode(node.opcode, kinds, operands, node.line);
      return;
    }
    const entry = rawSaEntry(node.opcode, this.lookup);
    if (entry) {
      const operands = this.stripOpcodeName(node, entry);
      const kinds = saSignatureKinds(entry);
      this.emitOpcode(node.opcode, kinds, operands, node.line);
      return;
    }
    const err = new CompileError(
      `opcode 0x${node.opcode.toString(16).padStart(4, '0')} sin firma en la tabla M1 ni en sa.json`,
      node.line
    );
    err.code = 'EUNKNOWOPCODE';
    throw err;
  }

  /** `0662: printstring "HELLO"` — el nombre del opcode no emite bytes. */
  stripOpcodeName(node, sig) {
    const operands = node.operands;
    if (!operands.length) return operands;
    const first = operands[0];
    if (first.kind === T.WORD && sig.name && first.word.toLowerCase() === sig.name.toLowerCase()) {
      return operands.slice(1);
    }
    return operands;
  }

  emitOpcode(opcode, kinds, operands, line) {
    const writer = this.writer;
    writer.put([opcode & 0xff, (opcode >> 8) & 0xff]);
    let cursor = 0;
    let varargsTerminator = false;
    for (let index = 0; index < kinds.length; index++) {
      const kind = kinds[index];
      if (kind === 'kw') {
        const operand = operands[cursor++];
        if (!operand || operand.kind !== T.WORD) {
          throw new CompileError(`parametro con nombre esperado en el opcode 0x${opcode.toString(16)}`, line);
        }
        continue;
      }
      if (kind === 'label') {
        const operand = operands[cursor++];
        if (!operand || operand.kind !== T.LABEL_REF) {
          throw new CompileError(`se esperaba una referencia @label en 0x${opcode.toString(16)}`, line);
        }
        writer.reserveLabel(operand.name);
        continue;
      }
      // Varargs sa.json (`arguments`): consume TODOS los operandos menos los que los
      // kinds posteriores van a necesitar. El terminador `00` cierra la instruccion:
      // si el varargs es el ultimo kind va justo despues; si hay outputs detras, el
      // `00` va al FINAL (layout medido en golden 55: `[fijos][varargs][outputs][00]`).
      if (kind === '...') {
        const trailing = kinds.length - index - 1;
        const remaining = operands.length - cursor - trailing;
        if (remaining < 0) {
          throw new CompileError(`varargs insuficientes en 0x${opcode.toString(16)}`, line);
        }
        for (let i = 0; i < remaining; i++) {
          writer.put(this.encodeValueOperand(operands[cursor++], line));
        }
        if (trailing === 0) writer.put([0x00]);
        else varargsTerminator = true;
        continue;
      }
      const operand = operands[cursor++];
      if (!operand) throw new CompileError(`faltan argumentos para 0x${opcode.toString(16)}`, line);
      writer.put(this.encodeOperand(kind, operand, line));
    }
    if (varargsTerminator) writer.put([0x00]);
    if (cursor !== operands.length) {
      throw new CompileError(
        `el opcode 0x${opcode.toString(16)} espera ${kinds.length} operandos, llegaron ${operands.length}`,
        line
      );
    }
  }

  encodeOperand(kind, token, line) {
    switch (kind) {
      case 'target':
        return this.encodeTargetOperand(token, line);
      case 'value':
        return this.encodeValueOperand(token, line);
      case 'str8':
      case 'str':
        // La forma la decide el TEXTO: `'X'` fija (09), `"X"` variable (0E),
        // `"X"/16` fija 16 (0F), `"X"/8` fija 8 (09). El gxt_key y el string de
        // sa.json comparten regla.
        return this.encodeStringOperand(token, line);
      case 'str128':
        return this.encodeStreamOperand(token, line);
      default:
        throw new CompileError(`kind de argumento no soportado: ${kind}`, line);
    }
  }

  isTargetToken(token) {
    return !!token && (token.kind === T.ARRAY || token.kind === T.LOCAL || token.kind === T.GLOBAL);
  }

  /**
   * Destino de escritura. goldens 03/05/13/15.
   */
  encodeTargetOperand(token, line) {
    if (token.kind === T.ARRAY) {
      this.noteLocal(token.ref.slot);
      return format.encodeArray(token.ref, false, token.elementType);
    }
    if (token.kind === T.LOCAL) {
      this.noteLocal(token.index);
      if (token.width === 8 || token.width === 16) {
        return format.encodeStringVariableRef(token.width, false, token.index);
      }
      return format.encodeLocal(token.index);
    }
    if (token.kind === T.GLOBAL) {
      const slot = this.symbols.global(token);
      if (token.width === 8 || token.width === 16) {
        return format.encodeStringVariableRef(token.width, true, slot);
      }
      return format.encodeGlobal(slot);
    }
    throw new CompileError(`"${token.text}" no puede ser destino`, line);
  }

  /** Valor de lectura. goldens 03/11/12/14/15. */
  encodeValueOperand(token, line) {
    if (token.kind === T.ARRAY) {
      this.noteLocal(token.ref.slot);
      return format.encodeArray(token.ref, false, token.elementType);
    }
    return this.encodeScalar(token, line);
  }

  /**
   * String inmediato: la forma la decide EXACTAMENTE el texto escrito.
   *   `'X'`    (GXT)   -> `09` fija 8 (GXT key con padding, incluidos escapes)
   *   `"X"/8`           -> `09` fija 8
   *   `"X"/16`          -> `0F` fija 16
   *   `"X"`             -> `0E` variable
   * El round-trip real necesita las tres formas (`09`=1670, `0E`=3387, `0F`=18).
   */
  encodeStringOperand(token, line) {
    // Parametro `string`/`gxt_key` de sa.json: la forma la decide el TEXTO —
    // `'X'` fija 8 (09), `"X"` variable (0E), `"X"/16` fija 16 (0F), `"X"/8` fija 8
    // (09). Una VARIABLE de string (`s$X`/`v$X`, `0@s`/`0@v`) o un escalar tambien
    // vale: el binario puede llevar cualquier type code en un parametro loose
    // (main.scm real, 06D1: destino `v$TEXT_BOX` = type `10`).
    if (token.kind === T.STRING || token.kind === T.GXT) {
      if (token.forceWidth === 16) return format.encodeString16Fixed(token.value);
      if (token.forceWidth === 8) return format.encodeString8Fixed(token.value);
      if (token.kind === T.GXT) {
        // Sanny auto-promociona comillas simples a 16 bytes si no caben en 8
        // (probe gxt-width 2026-11: 7 -> 09, 8..15 -> 0F).
        const rawLength = Buffer.from(token.value, 'latin1').length;
        return rawLength > 7
          ? format.encodeString16Fixed(token.value)
          : format.encodeString8Fixed(token.value);
      }
      return format.encodeStringVariable(token.value);
    }
    return this.encodeScalar(token, line);
  }

  /** Stream inmediato (`05B6`): 128 bytes crudos desde el texto. */
  encodeStreamOperand(token, line) {
    if (token.kind !== T.STRING && token.kind !== T.GXT) {
      throw new CompileError(`se esperaba una cadena, llegó "${token.text}"`, line);
    }
    return format.encodeString128(token.value);
  }

  encodeScalar(token, line) {
    switch (token.kind) {
      case T.INT:
        // `42L` fuerza int32 (`01`); sin L, la codificacion canonica compacta (04/05/01).
        return token.forcedInt32 ? format.encodeInt32(token.value) : format.encodeInt(token.value);
      case T.FLOAT:
        return format.encodeFloat(token.value);
      case T.GXT:
        return format.encodeString8Fixed(token.value);
      case T.STRING:
        return format.encodeStringVariable(token.value);
      case T.LOCAL:
        this.noteLocal(token.index);
        if (token.width === 8 || token.width === 16) {
          return format.encodeStringVariableRef(token.width, false, token.index);
        }
        return format.encodeLocal(token.index);
      case T.GLOBAL: {
        const slot = this.symbols.global(token);
        if (token.width === 8 || token.width === 16) {
          return format.encodeStringVariableRef(token.width, true, slot);
        }
        return format.encodeGlobal(slot);
      }
      case T.MODEL:
        return this.encodeModelOperand(token, line);
      case T.DOTTED:
        return this.encodeEnumOperand(token, line);
      case T.LABEL_REF:
        throw new CompileError('una referencia @label solo vale como destino de salto', line);
      case T.WORD:
        return this.encodeWordOperand(token, line);
      default:
        throw new CompileError(`operando no soportado: ${token.kind}`, line);
    }
  }

  /**
   * Identificadores sueltos en posicion de valor. Lo unico que se puede resolver con
   * prueba byte-exacta son las CONSTANTES de `constants.txt` (`true`/`false` -> int8
   * 1/0, verificado con la sonda `h_member` sobre `0A8C write_memory ... value true`).
   * Los miembros de enum y las opciones de SCM.INI se consultan en `lookup` pero NO se
   * emiten: no hay oraculo con el que verificarlos todavia.
   */
  encodeWordOperand(token, line) {
    if (this.lookup) {
      const value = this.lookup.constValue(token.text) ??
        this.lookup.constValue(token.text.toLowerCase()) ??
        this.lookup.constValue(token.text.toUpperCase());
      if (value !== null && value !== undefined) return format.encodeInt(value);
    }
    const err = new CompileError(
      `el identificador "${token.text}" en posicion de valor no se puede resolver todavia (constantes de constants.txt si; enums y opciones de SCM.INI no)`,
      line
    );
    err.code = 'EUNRESOLVEDWORD';
    throw err;
  }

  /**
   * Expresion sin opcode explicito (`10@ = 5`, `40@ += 50@`, `0@ = 10@ + 11@`).
   * goldens 03 y 12 para la asignacion; el resto sale de las sondas de M2.
   */
  emitInferredExpression(node) {
    if (node.value && node.value.kind === 'binop') return this.emitBinaryExpression(node);
    if (node.operator !== '=') return this.emitCompoundAssignment(node);

    const target = node.target;
    const value = node.value;
    const isArrayTarget = target.kind === T.ARRAY;
    const isLocal = target.kind === T.LOCAL;
    const isGlobal = target.kind === T.GLOBAL;
    if (!isArrayTarget && !isLocal && !isGlobal) {
      throw new CompileError(`"${target.text}" no puede ser destino de una asignacion`, node.line);
    }

    const valueDesc = this.describe(value);
    const targetDesc = this.describe(target);
    const family = this.literalFamily(value);
    let opcode;
    if (value.kind === T.LOCAL || value.kind === T.GLOBAL) {
      const varFamily = targetDesc.family || valueDesc.family;
      const shape = `${targetDesc.shape === 'array' ? 'lvar' : targetDesc.shape}:` +
        `${valueDesc.shape === 'array' ? 'lvar' : valueDesc.shape}`;
      if (targetDesc.family && valueDesc.family && targetDesc.family !== valueDesc.family) {
        throw this.inferenceError(
          `tipos incompatibles en "${node.target.text} = ${value.text}" (${targetDesc.family} vs ${valueDesc.family})`,
          node
        );
      }
      opcode = varFamily ? (VARIABLE_ASSIGNMENT[varFamily] || {})[shape] : undefined;
    } else {
      opcode = isLocal
        ? INFERRED_ASSIGNMENT.local[family]
        : INFERRED_ASSIGNMENT.global[family];
      if (family === 'string' && target.width !== undefined) {
        const short = target.width === 8;
        opcode = isLocal
          ? (short ? 0x05aa : 0x06d2)
          : (short ? 0x05a9 : 0x06d1);
      }
    }
    if (opcode === undefined) {
      throw new CompileError(`no se puede inferir el opcode para "${node.target.text} = ${value.text}"`, node.line);
    }
    this.emitOpcode(opcode, ['target', 'value'], [target, value], node.line);
  }

  /**
   * `x <op>= y` — matriz completa en `COMPOUND_ASSIGN` (opcodes.js). La familia la
   * decide el LITERAL si lo hay (sanny: `20@ += 1` -> `000A`, la familia int aunque
   * `20@` sea Float) y si no el tipo declarado del operando, que tiene que coincidir
   * con el del destino.
   */
  emitCompoundAssignment(node) {
    const target = this.describe(node.target);
    const value = this.describe(node.value);
    // Un elemento de array se codifica como local (`target[0] += 1.0` -> 000B).
    if (target.shape === 'array') target.shape = 'lvar';
    if (target.shape !== 'lvar' && target.shape !== 'var') {
      throw this.inferenceError(`"${node.target.text}" no puede ser destino de "${node.operator}"`, node);
    }
    if (value.shape === 'array') value.shape = 'lvar';
    if (value.shape !== 'lit' && value.shape !== 'lvar' && value.shape !== 'var') {
      throw this.inferenceError(
        `"${node.target.text} ${node.operator} ${node.value.text}" necesita un literal o una variable`,
        node
      );
    }

    const family = value.family;
    if (!family || family === 'string') {
      throw this.inferenceError(
        `falta el tipo de "${node.value.text}": declaralo con "var ${node.value.text}: Int" para que el opcode sea inequivoco`,
        node
      );
    }
    if (value.shape !== 'lit' && target.family && target.family !== family) {
      throw this.inferenceError(
        `"${node.target.text} ${node.operator} ${node.value.text}" mezcla ${target.family} y ${family}: sanny 4.2.0 descarta esa linea`,
        node
      );
    }

    const shape = `${target.shape}:${value.shape}`;
    const table = COMPOUND_ASSIGN[node.operator];
    const pair = table ? table[shape] : null;
    if (!pair) {
      throw this.inferenceError(`no hay opcode verificado para "${node.target.text} ${node.operator} ..." con forma ${shape}`, node);
    }
    this.emitOpcode(pair[family === 'float' ? 1 : 0], ['target', 'value'], [node.target, node.value], node.line);
  }

  /**
   * `x = a <op> b` — opcode generico por operador con el DESTINO AL FINAL
   * (`0@ = 10@ + 11@` -> `8E 0A | 10@ | 11@ | 0@`). Sondas `q_arith3` y `matrix`.
   */
  emitBinaryExpression(node) {
    const binop = node.value;
    const opcode = BINARY_ASSIGN[binop.operator];
    if (opcode === undefined) {
      throw this.inferenceError(`operador "${binop.operator}" sin opcode verificado`, node);
    }
    for (const operand of [node.target, binop.left, binop.right]) {
      const shape = this.describe(operand).shape;
      if (shape !== 'lvar' && shape !== 'var' && shape !== 'lit') {
        throw this.inferenceError(`"${operand.text}" no puede ser operando de "${binop.operator}"`, node);
      }
    }
    this.emitOpcode(opcode, ['value', 'value', 'target'], [binop.left, binop.right, node.target], node.line);
  }

  /** Familia del literal: `int` / `float` / `string`. goldens 03 y 12. */
  literalFamily(token) {
    if (token.kind === T.FLOAT) return 'float';
    if (token.kind === T.INT) return 'int';
    if (token.kind === T.STRING || token.kind === T.GXT) return 'string';
    return null;
  }
}

/** Emite el codigo de un AST ya parseado. Devuelve un Buffer. */
function generate(ast, options) {
  const codegen = new Codegen(options);
  codegen.emitStatements(ast);
  return { code: codegen.writer.resolve(), writer: codegen.writer, localUses: codegen.localUses };
}

module.exports = { generate, Codegen, ByteWriter, CompileError, OP_IF, OP_GOTO_IF_FALSE, OP_JUMP, ifLogicByte };
