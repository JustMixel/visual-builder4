/**
 * Desensamblador M4 para los binarios que NO traen `SRC`:
 *   - `.cs` con `{$NOSOURCE}` (fixture 06)
 *   - `main.scm` (goldens 07/23-54 y el `main.scm` real del juego)
 *
 * No intenta reconstruir el AST original (ifs, bucles, member calls inferidos):
 * emite una linea canonica por instruccion. La prioridad es el round-trip
 * byte-exacto, no la legibilidad del fuente recuperado.
 *
 * Dos fuentes de firma, en ese orden:
 *   1. `STATIC` — formas con formatter propio (`10@ = 5`, `wait`, saltos,
 *      `name_thread`, `NOP`, member `Object.Create`). Es lo que ejercitan los
 *      goldens de `harness/golden/`.
 *   2. `lookup.commandById` (sa.json) — toda la biblioteca. Los tipos de
 *      `input[]` definen el modo de lectura:
 *        label     -> `01` + int32 con el signo del contenedor
 *        string /
 *        gxt_key   -> el type code DEL BINARIO decide la forma (09 fija,
 *                     0E variable, 0F fija de 16)
 *        string128 -> 128 bytes crudos
 *        arguments -> lista de operandos hasta el terminador `00`
 *        model_*   -> escalar con `#NOMBRE` cuando el id es resolvible
 *        resto     -> escalar con type code
 *      Los `output[]` van como operandos crudos al FINAL (layout inputs-primero)
 *      o al INICIO (layout canonico output-primero). La regla de decision esta en
 *      `isOutputFirst`: los outputs SCM siempre son variables, asi que un ultimo
 *      operando no-var implica output-primero (medido en el main.scm real de SD:
 *      11 casos — 0107 x2, 0AF0 x9; 769 inputs-primero; ambiguo -> inputs-primero).
 *
 * El bit `0x8000` de las condiciones vanilla se respeta POR SU BIT en el
 * contenedor `main.scm` (los opcodes escritos `8039:` conservan el id completo;
 * la firma sale del id base `& 0x7fff`). En un `.cs` NO hay bit: los ids altos
 * son legales de CLEO. Medido 2026-10: MAIN 1082/33153, TRADER 1/91 y
 * WSWITCH 1/70 instrucciones con bit.
 *
 * Extensiones de representacion propias para recompilar el binario real sin
 * perder bytes (RE 2026-10):
 *   - int32 (`01`)            -> `<n>L`  (el codegen fuerza la codificacion 01)
 *   - 0F                      -> `"..." /16`
 *   - escapes `\\ \' \"` en strings (el binario real lleva 131 backslashes)
 *
 * Un opcode sin firma lanza `EUNSUPPORTEDOPCODE`; un `09`/`0F`/stream con datos
 * tras el NUL lanza `EUNSUPPORTEDTYPE` (no es representable en texto).
 */
import { ExtraInfoVariable } from './binreader';
import { DecompileError } from './errors';
import { DecompileLookup } from './types';

/** Target de un salto: `addr` ya resuelto y `absolute` si el raw venia positivo. */
interface InsnTarget {
    addr: number;
    absolute?: boolean;
}

interface RawInsn {
    addr: number;
    opcode: number;
    parts: Part[];
    targets: InsnTarget[];
    raw?: boolean;
}

type Part = string | { label: number };

interface DecodedOperand {
    text: string;
    target?: number;
    model?: number;
    /** Label guardado con raw positivo: offset absoluto de fichero, no relativo. */
    absolute?: boolean;
}

interface StaticSignature {
    inputs: string[];
    outputs?: number;
    member?: string;
}

/** Modos de lectura de los tipos de sa.json; todo lo no listado es escalar. */
type ReadMode = 'scalar' | 'label' | 'loose' | 'stream' | 'varargs';

function readModeOf(type: string | undefined): ReadMode {
    switch (type) {
        case 'label': return 'label';
        case 'string':
        case 'gxt_key': return 'loose';
        case 'string128': return 'stream';
        case 'arguments': return 'varargs';
        default: return 'scalar';
    }
}

const STATIC: Record<number, StaticSignature> = {
    0x0000: { inputs: [] },
    0x0001: { inputs: ['int'] },
    0x0002: { inputs: ['label'] },
    0x0004: { inputs: ['target', 'int'] },
    0x0005: { inputs: ['target', 'float'] },
    0x0006: { inputs: ['target', 'int'] },
    0x0007: { inputs: ['target', 'float'] },
    0x03a4: { inputs: ['string'] },
    0x0a93: { inputs: [] },
    0x0107: { inputs: ['model', 'float', 'float', 'float'], outputs: 1, member: 'Object.Create' }
};

export interface SaCommandEntry {
    id?: string | number;
    name?: string;
    input?: Array<{ type?: string; name?: string }>;
    output?: unknown[];
    attrs?: unknown;
    [key: string]: unknown;
}

interface ResolvedSignature {
    opcode: number;
    name: string | null;
    modes: ReadMode[];
    varargsAt: number | null;
    outputs: number;
}

/**
 * Firma de un opcode RAW: STATIC o sa.json (con drop del bit 0x8000 solo cuando
 * el contenedor lo permite, `DisasmContext.bitMask`).
 */
function rawSignature(opcode: number, ctx: DisasmContext): ResolvedSignature {
    const staticSig = STATIC[opcode];
    if (staticSig) {
        return {
            opcode,
            name: null,
            modes: staticSig.inputs.map((kind) => (kind === 'label' ? 'label' : 'scalar')),
            varargsAt: null,
            outputs: staticSig.outputs || 0
        };
    }
    let entry: SaCommandEntry | null | undefined = ctx.lookup ? ctx.lookup.commandById(opcode) : null;
    if (!entry && ctx.bitMask && (opcode & 0x8000) && ctx.lookup) {
        entry = ctx.lookup.commandById(opcode & 0x7fff);
    }
    if (!entry || typeof entry !== 'object') {
        throw new DecompileError(
            `opcode 0x${opcode.toString(16).padStart(4, '0')} sin firma de desensamblado`,
            'EUNSUPPORTEDOPCODE'
        );
    }
    const modes: ReadMode[] = [];
    let varargsAt: number | null = null;
    (entry.input || []).forEach((param, index) => {
        const mode = readModeOf(param && param.type);
        if (mode === 'varargs') varargsAt = index;
        modes.push(mode);
    });
    return {
        opcode,
        name: entry.name ? String(entry.name) : null,
        modes,
        varargsAt,
        outputs: Array.isArray(entry.output) ? entry.output.length : 0
    };
}

class Reader {
    pos = 0;
    readonly end: number;

    constructor(private readonly buf: Buffer) {
        this.end = buf.length;
    }

    need(n: number): void {
        if (this.pos + n > this.end) {
            throw new DecompileError(`operando truncado en +0x${this.pos.toString(16)}`, 'ETRUNCATED');
        }
    }

    u8(): number {
        this.need(1);
        return this.buf[this.pos++];
    }

    u16(): number {
        this.need(2);
        const value = this.buf.readUInt16LE(this.pos);
        this.pos += 2;
        return value;
    }

    i32(): number {
        this.need(4);
        const value = this.buf.readInt32LE(this.pos);
        this.pos += 4;
        return value;
    }

    bytes(n: number): Buffer {
        this.need(n);
        const value = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return value;
    }

    peek(): number {
        this.need(1);
        return this.buf[this.pos];
    }
}

/** Escapa `\\` y la comilla del estilo; el resto va tal cual (latin1). */
function quoteRaw(text: string, quote: string): string {
    let out = '';
    const raw = String(text);
    for (const ch of raw) {
        if (ch === '\\') out += '\\\\';
        else if (ch === quote) out += '\\' + ch;
        else out += ch;
    }
    return quote + out + quote;
}

function floatText(value: number): string {
    if (!Number.isFinite(value)) {
        throw new DecompileError('float no finito en el binario', 'EUNSUPPORTEDFLOAT');
    }
    if (Object.is(value, -0)) return '0.0';
    const text = String(value);
    return /[.eE]/.test(text) ? text : text + '.0';
}

/**
 * Contenido de un string con relleno NUL (`09` 8 B, `0F` 16 B, stream): va hasta el
 * primer NUL y SIEMPRE tiene que quedar padding a cero. Un byte distinto de cero
 * tras el NUL no es representable en texto -> `EUNSUPPORTEDTYPE`.
 */
function nullPaddedText(buf: Buffer): string {
    let end = 0;
    while (end < buf.length && buf[end] !== 0x00) end++;
    for (let i = end + 1; i < buf.length; i++) {
        if (buf[i] !== 0x00) {
            throw new DecompileError(
                'string con datos tras el NUL: no es representable en texto (round-trip imposible)',
                'EUNSUPPORTEDTYPE'
            );
        }
    }
    return buf.toString('latin1', 0, end);
}

function globalVarName(offset: number, names: Map<number, string>, maxSlot: number): string {
    const named = names.get(offset);
    if (named !== undefined) return named;
    // El operando guarda `slot * 4` modulo 2^16. Si el header reserva mas de
    // 16384 slots hay que recuperar el candidato alto para que el puntero DMA
    // (y el tamano del header) vuelvan a cuadrar.
    let slot = Math.floor(offset / 4);
    while (slot + 16384 <= maxSlot) slot += 16384;
    return String(slot);
}

function modelText(value: number, objects: string[], lookup?: DecompileLookup | null): string {
    // Modelo 0: la primera entrada de una tabla auto-agregada desde
    // `DEFINE OBJECTS -1` (indice -0; el writer lo emite como int8). Sin
    // tabla es el literal 0.
    if (value === 0) {
        if (objects.length > 0) return '#' + objects[0];
        return '0';
    }
    // Indice negativo: entrada de la tabla OBJECTS del propio fichero.
    if (value < 0) {
        const name = objects[-value];
        if (!name) {
            throw new DecompileError(`modelo con indice de OBJECTS ${value} fuera de la tabla`, 'EBADMODEL');
        }
        return '#' + name;
    }
    // Id positivo de un modelo del manifiesto default.dat: `#NOMBRE` es
    // seguro (el writer no apendea los default y el id se resuelve igual).
    if (lookup && lookup.modelName && lookup.isDefaultModel) {
        const name = lookup.modelName(value);
        if (name && lookup.isDefaultModel(String(name).toUpperCase())) {
            return '#' + String(name).toUpperCase();
        }
    }
    // Resto de ids positivos: escalar puro. El nombre no distingue si sanny
    // apendaria el modelo a OBJECTS o no (golden 51 apendea #DYNAMITE; el
    // main real de SD mantiene 3626 positivo — la config del modder difiere):
    // el numero no depende de esa decision y es byte-exacto (`3626` -> `05 2a 0e`).
    return String(value);
}

function globalOffsetName(offset: number, names: Map<number, string>, maxSlot: number): string {
    return '$' + globalVarName(offset, names, maxSlot);
}

export interface DisasmContext {
    labelSign: 'positive' | 'negative';
    objects: string[];
    variables: ExtraInfoVariable[];
    lookup?: DecompileLookup | null;
    /** Ultimo slot global que cabe en el header (`globalSlots - 3`). */
    maxGlobalSlot?: number;
    /** Labels que ya tienen nombre (misiones, scripts externos, ...). */
    labels?: Map<number, string>;
    /**
     * Solo en el contenedor `main.scm` (o sus scripts externos): el bit 0x8000 es un
     * flag del id y la firma sale del id base. En un `.cs` es false: los ids altos
     * son legales de CLEO.
     */
    bitMask?: boolean;
    /**
     * Diagnostico: en vez de lanzar `EBADLABEL` cuando un target no cae sobre una
     * instruccion, lo acumula en `badTargets` del resultado y sigue.
     */
    lenientLabels?: boolean;
    /** Prefijo para los labels automaticos (`M0_` en el cuerpo de una mision). */
    autoLabelPrefix?: string;
}

interface NameMaps {
    names: Map<number, string>;
    maxSlot: number;
}

function makeNameMaps(ctx: DisasmContext): NameMaps {
    const names = new Map<number, string>();
    for (const variable of ctx.variables) {
        const offset = (variable.slot * 4) & 0xffff;
        if (!names.has(offset)) names.set(offset, variable.name);
    }
    return { names, maxSlot: ctx.maxGlobalSlot === undefined ? 0 : ctx.maxGlobalSlot };
}

/** Escalar con type code. `01` se emite `<n>L` para no perder la codificacion. */
function readScalar(reader: Reader, maps: NameMaps): DecodedOperand {
    const type = reader.u8();
    if (type === 0x01) {
        const value = reader.i32();
        return { text: `${value}L` };
    }
    if (type === 0x02) {
        return { text: globalOffsetName(reader.u16(), maps.names, maps.maxSlot) };
    }
    if (type === 0x03) {
        return { text: `${reader.u16()}@` };
    }
    if (type === 0x04) {
        return { text: String(reader.u8() << 24 >> 24) };
    }
    if (type === 0x05) {
        return { text: String((reader.u16() << 16) >> 16) };
    }
    if (type === 0x06) {
        reader.need(4);
        const value = reader.bytes(4).readFloatLE(0);
        return { text: floatText(value) };
    }
    if (type === 0x07 || type === 0x08) {
        const base = reader.u16();
        const index = reader.u16();
        const size = reader.u8();
        const element = reader.u8();
        const elementName = element === 0x00 ? 'i' : element === 0x01 ? 'f' : element === 0x02 ? 's' : 'v';
        const baseText = type === 0x07 ? globalOffsetName(base, maps.names, maps.maxSlot) : `${base}@`;
        return { text: `${baseText}(${index},${size}${elementName})` };
    }
    if (type === 0x09) {
        return { text: quoteRaw(nullPaddedText(reader.bytes(8)), "'") };
    }
    if (type === 0x0e) {
        const length = reader.u8();
        return { text: quoteRaw(reader.bytes(length).toString('latin1'), '"') };
    }
    if (type === 0x0f) {
        return { text: quoteRaw(nullPaddedText(reader.bytes(16)), '"') + '/16' };
    }
    // Referencias a variables de string: `0A/0B` (8 B) y `10/11` (16 B). El prefijo
    // de sanny ya lleva el `$` (`s$NAME`/`v$NAME`), asi que el nombre va SIN dolar.
    if (type === 0x0a || type === 0x0b || type === 0x10 || type === 0x11) {
        const index = reader.u16();
        if (type === 0x0a || type === 0x10) {
            const prefix = type === 0x0a ? 's$' : 'v$';
            return { text: prefix + globalVarName(index, maps.names, maps.maxSlot) };
        }
        return { text: `${index}@${type === 0x0b ? 's' : 'v'}` };
    }
    throw new DecompileError(`type-code de operando no soportado: 0x${type.toString(16)}`, 'EUNSUPPORTEDTYPE');
}

/**
 * Parametro `string`/`gxt_key`: el TIPO DEL BINARIO decide la forma (`09`, `0E`,
 * `0F`). Un escalar en un parametro de string se desanda como valor normal.
 */
function readLoose(reader: Reader, maps: NameMaps): DecodedOperand {
    const type = reader.peek();
    if (type === 0x09) {
        reader.u8();
        return { text: quoteRaw(nullPaddedText(reader.bytes(8)), "'") };
    }
    if (type === 0x0e) {
        reader.u8();
        const length = reader.u8();
        return { text: quoteRaw(reader.bytes(length).toString('latin1'), '"') };
    }
    if (type === 0x0f) {
        reader.u8();
        return { text: quoteRaw(nullPaddedText(reader.bytes(16)), '"') + '/16' };
    }
    return readScalar(reader, maps);
}

/** Stream de 128 bytes crudos: texto hasta el NUL con padding verificable. */
function readStream(reader: Reader): DecodedOperand {
    return { text: quoteRaw(nullPaddedText(reader.bytes(128)), '"') };
}

/**
 * Varargs sa.json (`arguments`): operandos hasta el terminador `00`, que se consume.
 * Cada item se desanda como escalar con type code.
 */
function readVarargs(reader: Reader, maps: NameMaps): string[] {
    const items: string[] = [];
    while (reader.peek() !== 0x00) items.push(readScalar(reader, maps).text);
    reader.u8();
    return items;
}

/** Payload (sin el type byte) de cada type code de operando; 0E es variable. */
const OPERAND_PAYLOAD: Record<number, number> = {
    0x01: 4, 0x02: 2, 0x03: 2, 0x04: 1, 0x05: 2, 0x06: 4,
    0x07: 6, 0x08: 6, 0x09: 8, 0x0a: 2, 0x0b: 2, 0x0f: 16, 0x10: 2, 0x11: 2
};

/** Los outputs SCM siempre son variables; los inputs pueden serlo. */
const VAR_TYPES = new Set([0x02, 0x03, 0x07, 0x08, 0x0a, 0x0b, 0x10, 0x11]);

/** Camina `count` operandos solo por type codes (sin decodificar) y rebobina. */
function peekOperandTypes(reader: Reader, count: number): number[] | null {
    const start = reader.pos;
    const types: number[] = [];
    for (let i = 0; i < count; i++) {
        const type = reader.u8();
        if (type === 0x0e) {
            types.push(type);
            const length = reader.u8();
            reader.bytes(length);
            continue;
        }
        const payload = OPERAND_PAYLOAD[type];
        if (payload === undefined) {
            reader.pos = start;
            return null;
        }
        reader.bytes(payload);
        types.push(type);
    }
    reader.pos = start;
    return types;
}

/**
 * Layout de un comando con outputs. Regla medida en el main.scm real de SD
 * (scan 2026-10): los outputs SIEMPRE son variables, asi que si el ULTIMO
 * operando no es var el output no puede estar al final y el binario usa el
 * orden canonico output-primero. Si ambos extremos son var queda ambiguo y se
 * queda inputs-primero (el dominante: 769 vs 11; el texto consume los mismos
 * bytes en el mismo orden, solo cambia el rol semantico).
 */
function isOutputFirst(types: number[] | null, nInputs: number, nOutputs: number): boolean {
    if (!types || nOutputs === 0) return false;
    const tailVar = types.slice(nInputs).every((t) => VAR_TYPES.has(t));
    if (tailVar) return false;
    return types.slice(0, nOutputs).every((t) => VAR_TYPES.has(t));
}

function decodeOne(
    reader: Reader,
    base: number,
    ctx: DisasmContext,
    maps: NameMaps
): RawInsn {
    const addr = base + reader.pos;
    const opcode = reader.u16();
    const signature = rawSignature(opcode, ctx);

    if (STATIC[opcode]) {
        const staticSig = STATIC[opcode];
        const nOutputs = staticSig.outputs || 0;
        const outFirst =
            nOutputs > 0 &&
            isOutputFirst(
                peekOperandTypes(reader, staticSig.inputs.length + nOutputs),
                staticSig.inputs.length,
                nOutputs
            );

        const operands: DecodedOperand[] = [];
        const outputs: DecodedOperand[] = [];
        const readInputs = () => {
            for (const kind of staticSig.inputs) {
                if (kind === 'model') {
                    const scalar = readScalar(reader, maps);
                    const value = Number(scalar.text.replace(/L$/, ''));
                    // Indice NEGATIVO o 0: referencia a la tabla OBJECTS -> `#NOMBRE`.
                    // Id positivo default.dat -> `#NOMBRE` (roundtrip seguro). Resto
                    // de positivos: escalar puro (`3626` -> `05 2a 0e`) porque sanny
                    // decide el append segun la config y el escalar no depende de ella.
                    if (Number.isFinite(value) && value <= 0) {
                        operands.push({ text: modelText(value, ctx.objects), model: value });
                    } else if (Number.isFinite(value)) {
                        const named = modelText(value, ctx.objects, ctx.lookup);
                        if (named.startsWith('#')) {
                            operands.push({ text: named, model: value });
                        } else {
                            operands.push(scalar);
                        }
                    } else {
                        operands.push(scalar);
                    }
                    continue;
                }
                if (kind === 'label') {
                    operands.push(readLabel(reader, ctx.labelSign));
                    continue;
                }
                operands.push(readScalar(reader, maps));
            }
        };
        const readOutputs = () => {
            for (let i = 0; i < nOutputs; i++) outputs.push(readScalar(reader, maps));
        };
        if (outFirst) {
            readOutputs();
            readInputs();
        } else {
            readInputs();
            readOutputs();
        }

        const targets = operands
            .filter((operand) => operand.target !== undefined)
            .map((operand) => ({ addr: operand.target as number, absolute: operand.absolute }));

        if (outFirst) {
            // Layout canonico (output primero): linea CRUDA `XXXX: op1 ... opN` en
            // orden de binario y sin nombre — la firma estatica del compilador lleva
            // los kinds en ese mismo orden y re-emite verbatim.
            const parts: Part[] = [];
            for (const operand of [...outputs, ...operands]) {
                if (parts.length) parts.push(' ');
                parts.push(operand.text);
            }
            return { addr, opcode, parts, targets };
        }

        if (staticSig.member) {
            const target = outputs[0] ? outputs[0].text : '';
            // El texto de cada operando ya es final (los modelos resueltos viajan
            // en `operand.text`), asi que no hay que re-renderizar el primero.
            const args = operands.map((operand) => operand.text);
            return {
                addr,
                opcode,
                parts: [`${target} = ${staticSig.member}(${args.join(', ')})`],
                targets,
                raw: true
            };
        }

        if (opcode === 0x0004 || opcode === 0x0005 || opcode === 0x0006 || opcode === 0x0007) {
            return { addr, opcode, parts: [`${operands[0].text} = ${operands[1].text}`], targets };
        }
        if (opcode === 0x0001) {
            // `wait n` — el literal SIEMPRE sale con la codificacion original: si el
            // binario trae int32 (`01`), el operando ya lleva el sufijo L.
            return { addr, opcode, parts: [`wait ${operands[0].text}`], targets };
        }
        if (opcode === 0x0002) {
            const target = operands[0].target;
            if (target === undefined) throw new DecompileError('jump sin label', 'EBADLABEL');
            return { addr, opcode, parts: ['jump ', { label: target }], targets };
        }
        if (opcode === 0x03a4) {
            return { addr, opcode, parts: [`name_thread ${operands[0].text}`], targets };
        }
        if (opcode === 0x0000) {
            return { addr, opcode, parts: ['NOP'], targets };
        }
        if (opcode === 0x0a93) {
            return { addr, opcode, parts: ['terminate_this_custom_script'], targets };
        }
        throw new DecompileError(`opcode 0x${opcode.toString(16)} sin formateador`, 'EUNSUPPORTEDOPCODE');
    }

    const parts: Part[] = [];
    const targets: InsnTarget[] = [];
    const outFirst =
        signature.outputs > 0 &&
        signature.varargsAt === null &&
        isOutputFirst(
            peekOperandTypes(reader, signature.modes.length + signature.outputs),
            signature.modes.length,
            signature.outputs
        );

    if (outFirst) {
        // Layout canonico (output primero): linea CRUDA `XXXX: op1 ... opN` en orden
        // de binario y SIN nombre — con el nombre sa.json el compilador reordenaria
        // inputs-then-target y permutaria los bytes.
        const outputParts: Part[] = [];
        for (let i = 0; i < signature.outputs; i++) {
            if (outputParts.length) outputParts.push(' ');
            outputParts.push(readScalar(reader, maps).text);
        }
        const inputParts: Part[] = [];
        for (const mode of signature.modes) {
            if (mode === 'label') {
                const operand = readLabel(reader, ctx.labelSign);
                if (operand.target !== undefined) {
                    targets.push({ addr: operand.target, absolute: operand.absolute });
                }
                if (inputParts.length) inputParts.push(' ');
                inputParts.push({ label: operand.target as unknown as number });
                continue;
            }
            if (inputParts.length) inputParts.push(' ');
            if (mode === 'loose') {
                inputParts.push(readLoose(reader, maps).text);
                continue;
            }
            if (mode === 'stream') {
                inputParts.push(readStream(reader).text);
                continue;
            }
            inputParts.push(readScalar(reader, maps).text);
        }
        return { addr, opcode, parts: [...outputParts, ' ', ...inputParts], targets };
    }

    if (signature.name) parts.push(signature.name);
    let outputsDone = false;
    for (let i = 0; i < signature.modes.length; i++) {
        const mode = signature.modes[i];
        if (mode === 'varargs') {
            if (signature.outputs > 0) {
                // Layout medido (golden 55, 0AA7/0AA8/2705/2706/2707): los outputs
                // van ENTRE los varargs y el terminador: `[fijos][varargs][outputs][00]`.
                // Se leen todos los operandos hasta el `00` y los ultimos `outputs`
                // son los outputs; el texto queda en orden de binario.
                const items: string[] = [];
                while (reader.peek() !== 0x00) items.push(readScalar(reader, maps).text);
                reader.u8();
                const outs = items.splice(items.length - signature.outputs);
                for (const item of items) {
                    if (parts.length) parts.push(' ');
                    parts.push(item);
                }
                for (const item of outs) {
                    if (parts.length) parts.push(' ');
                    parts.push(item);
                }
                outputsDone = true;
                continue;
            }
            const items = readVarargs(reader, maps);
            for (const item of items) {
                if (parts.length) parts.push(' ');
                parts.push(item);
            }
            continue;
        }
        if (parts.length) parts.push(' ');
        if (mode === 'label') {
            const operand = readLabel(reader, ctx.labelSign);
            if (operand.target !== undefined) targets.push({ addr: operand.target, absolute: operand.absolute });
            parts.push({ label: operand.target as unknown as number });
            continue;
        }
        if (mode === 'loose') {
            parts.push(readLoose(reader, maps).text);
            continue;
        }
        if (mode === 'stream') {
            parts.push(readStream(reader).text);
            continue;
        }
        parts.push(readScalar(reader, maps).text);
    }
    if (!outputsDone) {
        for (let i = 0; i < signature.outputs; i++) {
            if (parts.length) parts.push(' ');
            parts.push(readScalar(reader, maps).text);
        }
    }
    return { addr, opcode, parts, targets };
}

function lineFor(insn: RawInsn, labels: Map<number, string>, lenient = false): string {
    const body = insn.parts
        .map((part) => {
            if (typeof part === 'string') return part;
            const name = labels.get(part.label);
            if (!name) {
                if (lenient) return '@BAD_0x' + (part.label >>> 0).toString(16).toUpperCase();
                throw new DecompileError(`label sin nombre: 0x${part.label.toString(16)}`, 'EBADLABEL');
            }
            return '@' + name;
        })
        .join('');
    return insn.raw ? body : `${insn.opcode.toString(16).padStart(4, '0').toUpperCase()}: ${body}`;
}

function readLabel(reader: Reader, labelSign: 'positive' | 'negative'): DecodedOperand {
    const type = reader.u8();
    if (type !== 0x01) {
        throw new DecompileError(`label sin type-code 01 (0x${type.toString(16)})`, 'EBADLABEL');
    }
    const raw = reader.i32();
    if (labelSign === 'positive') return { text: '', target: raw };
    // En un cuerpo de mision el signo del raw decide la convencion (medido en el
    // main.scm real de SD: 159 refs cruzadas, todas a instrucciones del cuerpo
    // principal): raw<0 -> offset relativo al inicio de la mision; raw>0 -> offset
    // ABSOLUTO de fichero (un label del cuerpo principal).
    return { text: '', target: raw < 0 ? -raw : raw, absolute: raw > 0 };
}

export function disassemble(
    code: Buffer,
    base: number,
    context: DisasmContext
): { lines: string[]; labels: Map<number, string>; badTargets: Array<{ addr: number; target: number }>; addresses: Set<number> } {
    const reader = new Reader(code);
    const maps = makeNameMaps(context);

    const instructions: RawInsn[] = [];
    while (reader.pos < reader.end) {
        instructions.push(decodeOne(reader, base, context, maps));
    }

    const labels = new Map<number, string>(context.labels || []);
    const addresses = new Set(instructions.map((insn) => insn.addr));
    const wanted: number[] = [];
    const badTargets: Array<{ addr: number; target: number }> = [];
    for (const insn of instructions) {
        for (const target of insn.targets) {
            // En un bloque con labels negativos (mision, script externo) un target
            // fuera del rango local no puede ser relativo: es una referencia cruzada
            // con offset absoluto de fichero. Medido en el main.scm real de SD: las
            // misiones la guardan con raw POSITIVO y los scripts externos (TRADER/
            // WSWITCH) con raw NEGATIVO; las 159+8 refs caen en instrucciones del
            // cuerpo principal.
            const isCross = context.labelSign === 'negative' && (target.absolute === true || target.addr >= code.length);
            if (isCross) {
                if (!labels.has(target.addr)) {
                    if (context.lenientLabels) {
                        badTargets.push({ addr: insn.addr, target: target.addr });
                        continue;
                    }
                    throw new DecompileError(`referencia cruzada 0x${target.addr.toString(16)} sin label (instruccion 0x${insn.addr.toString(16)}, opcode 0x${insn.opcode.toString(16)})`, 'EBADLABEL');
                }
                continue;
            }
            if (!addresses.has(target.addr)) {
                if (context.lenientLabels) {
                    badTargets.push({ addr: insn.addr, target: target.addr });
                    continue;
                }
                throw new DecompileError(`label ${target.addr} en la instruccion 0x${insn.addr.toString(16)} (opcode 0x${insn.opcode.toString(16)}) no apunta a una instruccion`, 'EBADLABEL');
            }
            if (!labels.has(target.addr) && !wanted.includes(target.addr)) wanted.push(target.addr);
        }
    }
    let auto = 0;
    const autoPrefix = context.autoLabelPrefix || '';
    for (const target of wanted) {
        let name: string;
        if (auto === 0 && context.labelSign === 'positive') name = 'MAIN_LOOP';
        else name = `${autoPrefix}L_${auto}`;
        auto++;
        labels.set(target, name);
    }

    const lines: string[] = [];
    const emitted = new Set<number>();
    for (const insn of instructions) {
        const label = labels.get(insn.addr);
        if (label && !emitted.has(insn.addr)) {
            lines.push(':' + label);
            emitted.add(insn.addr);
        }
        lines.push(lineFor(insn, labels, context.lenientLabels === true));
    }
    const endLabel = labels.get(base + code.length);
    if (endLabel && !emitted.has(base + code.length)) {
        lines.push(':' + endLabel);
    }
    return { lines, labels, badTargets, addresses };
}
