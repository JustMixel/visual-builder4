/**
 * Punto de entrada M4: binario -> fuente.
 *
 * Dos caminos, en este orden:
 *   1. Si el bloque extra info trae `SRC`, se devuelve el fuente embebido. Es lo
 *      mismo que hace F7 y conserva comentarios, `const`, labels, etc.
 *   2. Si no hay `SRC` (main.scm y `.cs` con `{$NOSOURCE}`), se reconstruye un
 *      fuente canonico: header `DEFINE ...` + una linea por instruccion.
 *
 * El objetivo de M4 es que `compile(decompile(bin))` vuelva a producir el mismo
 * binario (y el mismo `script.img`), no recuperar el texto original cuando sanny
 * no lo guardó.
 */
import { readExtraInfo } from './binreader';
import { DecompileError } from './errors';
import { parseMainHeader } from './header';
import { findScriptBody, parseScriptImage } from './image';
import { disassemble, DisasmContext } from './disasm';
import { DecompileOptions, MainHeader } from './types';

const DEFAULT_OBJECT_NAME = 'SANNY BUILDER 4.2.0';
const AAA_SCRIPT_NAME = 'AAA';

function labelName(text: string): string {
    const clean = String(text).replace(/[^A-Za-z0-9_]/g, '_');
    if (!clean) return 'LABEL';
    return /^[0-9]/.test(clean) ? `L_${clean}` : clean;
}

function scriptLabel(text: string): string {
    return 'S_' + labelName(text).toUpperCase();
}

function quoteAlloc(name: string, slot: number): string {
    return `Alloc($${name}, ${slot})`;
}

function objectDefines(objects: string[]): string[] {
    if (objects.length === 0) return ['DEFINE OBJECTS -1'];
    if (objects[0] !== DEFAULT_OBJECT_NAME) return ['DEFINE OBJECTS -1'];
    if (objects.length === 1) return [];
    const lines = [`DEFINE OBJECTS ${objects.length}`];
    // La PRIMERA linea se pisa con el rotulo del compilador; las demas llenan
    // las entradas 1..n-1 de la tabla.
    lines.push('DEFINE OBJECT DUMMY');
    for (let i = 1; i < objects.length; i++) lines.push(`DEFINE OBJECT ${objects[i]}`);
    return lines;
}

function contiguousTag(label: string): string {
    return label.replace(/\s+/g, '_');
}

function mainSource(buf: Buffer, header: MainHeader, variables: Array<{ name: string; slot: number }>, options: DecompileOptions): string {
    const info = readExtraInfo(buf);
    const codeEnd = info ? info.tableStart : buf.length;
    if (codeEnd < header.codeStart) {
        throw new DecompileError('el bloque extra info empieza antes del codigo', 'EBADLAYOUT');
    }

    const realScripts = header.external.entries.filter((entry) => entry.name !== AAA_SCRIPT_NAME);
    const image = parseScriptImage(options.image || Buffer.alloc(0));
    if (realScripts.length && !options.image) {
        throw new DecompileError('main.scm con scripts externos sin script.img', 'EMISSINGIMAGE');
    }

    const lines: string[] = [];
    // Alloc/USE antes de los DEFINE hace que sanny trate el main como top-level
    // CLEO: EXTERNAL count=0 y sin stub AAA. Es el caso de los fixtures 39/41/42.
    if (header.external.entries.length === 0 && variables.length) {
        for (const variable of variables) lines.push(quoteAlloc(variable.name, variable.slot));
    }

    lines.push(...objectDefines(header.objects));

    lines.push(`DEFINE MISSIONS ${header.missions.labels.length}`);
    for (let i = 0; i < header.missions.labels.length; i++) {
        lines.push(`DEFINE MISSION ${i} AT @M${i}`);
    }

    const hasAaa = header.external.entries.some((entry) => entry.name === AAA_SCRIPT_NAME);
    let externalCount: number;
    if (header.external.entries.length === 0) {
        externalCount = variables.length ? 0 : -1;
    } else if (realScripts.length === 0 && hasAaa) {
        externalCount = 0;
    } else {
        externalCount = realScripts.length;
    }
    lines.push(`DEFINE EXTERNAL_SCRIPTS ${externalCount}`);
    for (const entry of realScripts) {
        lines.push(`DEFINE SCRIPT ${entry.name} AT @${scriptLabel(entry.name)}`);
    }
    lines.push(`DEFINE UNKNOWN_EMPTY_SEGMENT ${header.emptySegment}`);
    lines.push(`DEFINE UNKNOWN_THREADS_MEMORY ${header.threadsMemory}`);
    lines.push('');

    // Con scripts externos las Alloc van DESPUES de los DEFINE (extension del
    // round-trip real 2026-10): fijan los slots de las tablas VAR sin activar el
    // modo top-level CLEO y conservan el orden del chunk VAR.
    if (header.external.entries.length !== 0) {
        for (const variable of variables) lines.push(quoteAlloc(variable.name, variable.slot));
    }

    // Cuerpo principal + cuerpos de mision (round-trip real 2026-10). Cada mision se
    // desensambla como bloque aparte con base 0, la convencion de un `.cs`: el
    // main.scm real guarda los saltos internos de una mision como -(offset desde el
    // inicio de la mision). Ademas una mision puede referenciar labels del cuerpo
    // principal con raw POSITIVO (offset absoluto de fichero; 159 refs medidas en el
    // main de SD, las 159 apuntan a instrucciones del cuerpo principal), asi que:
    //   A) misiones y scripts externos en modo leniente -> recolecta las direcciones cruzadas;
    //   B) cuerpo principal con esas direcciones pre-nombradas (X_n);
    //   C) misiones con los labels del cuerpo principal pre-sembrados.
    const missionAddresses = header.missions.labels;
    const firstMission = missionAddresses.length ? missionAddresses[0] : codeEnd;
    const context = (sign: 'positive' | 'negative', extra: Partial<DisasmContext>) => ({
        labelSign: sign,
        objects: header.objects,
        variables,
        lookup: options.lookup,
        maxGlobalSlot: Math.max(0, header.globalSlots - 3),
        bitMask: true,
        ...extra
    } as DisasmContext);

    const externalBodies = new Map<string, Buffer>();
    for (const entry of realScripts) {
        const body = findScriptBody(image, `${entry.name}.scm`) || findScriptBody(image, entry.name);
        if (!body && entry.size !== 0) {
            throw new DecompileError(`falta el script externo ${entry.name}.scm en script.img`, 'EMISSINGIMAGE');
        }
        if (body && entry.size > body.length) {
            throw new DecompileError(`el script externo ${entry.name} excede el sector de la IMG`, 'ETRUNCATED');
        }
        externalBodies.set(entry.name, body ? body.subarray(0, entry.size) : Buffer.alloc(0));
    }

    const crossRefs = new Set<number>();
    for (let i = 0; i < missionAddresses.length; i++) {
        const start = missionAddresses[i];
        const end = i + 1 < missionAddresses.length ? missionAddresses[i + 1] : codeEnd;
        const probe = disassemble(buf.subarray(start, end), 0, context('negative', {
            labels: new Map([[0, `M${i}`]]),
            autoLabelPrefix: `M${i}_`,
            lenientLabels: true
        }));
        for (const bad of probe.badTargets) crossRefs.add(bad.target);
    }
    // Los scripts externos tambien referencian labels del cuerpo principal (TRADER/
    // WSWITCH: 8 refs, raw NEGATIVO con el offset absoluto de fichero).
    for (const entry of realScripts) {
        const probe = disassemble(externalBodies.get(entry.name) as Buffer, 0, context('negative', {
            labels: new Map([[0, scriptLabel(entry.name)]]),
            lenientLabels: true
        }));
        for (const bad of probe.badTargets) crossRefs.add(bad.target);
    }

    const mainSeed = new Map<number, string>();
    [...crossRefs].sort((a, b) => a - b).forEach((addr, n) => mainSeed.set(addr, `X_${n}`));
    const main = disassemble(buf.subarray(header.codeStart, firstMission), header.codeStart, context('positive', { labels: mainSeed }));
    lines.push(...main.lines);

    for (let i = 0; i < missionAddresses.length; i++) {
        const start = missionAddresses[i];
        const end = i + 1 < missionAddresses.length ? missionAddresses[i + 1] : codeEnd;
        const labels = new Map<number, string>(main.labels);
        labels.set(0, `M${i}`);
        const mission = disassemble(buf.subarray(start, end), 0, context('negative', { labels, autoLabelPrefix: `M${i}_` }));
        lines.push('');
        lines.push(...mission.lines);
    }

    for (const entry of realScripts) {
        const name = scriptLabel(entry.name);
        const labels = new Map<number, string>(main.labels);
        labels.set(0, name);
        // Prefijo propio por script (`S_TRADER_L_1`): sin el, los auto labels de un
        // externo colisionan con los `L_n` del cuerpo principal en el fuente
        // recompilable (fleco cerrado 2026-10).
        const external = disassemble(externalBodies.get(entry.name) as Buffer, 0, context('negative', { labels, autoLabelPrefix: `${name}_` }));
        lines.push('');
        lines.push(...external.lines);
    }

    return lines.join('\r\n') + '\r\n';
}

function cleoSource(buf: Buffer, variables: Array<{ name: string; slot: number }>, options: DecompileOptions, hasSource: boolean): string {
    const info = readExtraInfo(buf);
    const codeEnd = info ? info.tableStart : buf.length;
    const extension = options.extension || '.cs';
    const lines: string[] = [`{$CLEO ${extension}}`];
    // Si el binario no trae SRC (o lo estamos ignorando), hay que marcar el
    // fuente para que al recompilar no se añada un bloque SRC distinto.
    if (!hasSource) lines.push('{$NOSOURCE}');
    const result = disassemble(buf.subarray(0, codeEnd), 0, {
        labelSign: 'negative',
        objects: [],
        variables,
        lookup: options.lookup,
        labels: new Map()
    });
    lines.push(...result.lines);
    return lines.join('\r\n') + '\r\n';
}

/**
 * Descompila un binario de SB4.
 *
 * @throws DecompileError si el binario no se puede leer/reconstruir.
 */
export function decompile(buf: Buffer, options: DecompileOptions = {}): string {
    if (!Buffer.isBuffer(buf)) {
        throw new DecompileError('se esperaba un Buffer', 'EBADINPUT');
    }
    const info = readExtraInfo(buf);
    if (!options.forceDisassembly && info && info.source !== null) {
        return info.source;
    }

    const variables = info ? info.variables : [];
    const header = parseMainHeader(buf);
    if (header) {
        return mainSource(buf, header, variables, options);
    }
    return cleoSource(buf, variables, options, Boolean(info && info.source !== null));
}

export { parseMainHeader } from './header';
export { readExtraInfo, extractEmbeddedSource } from './binreader';
export { DecompileError } from './errors';
export type { DecompileOptions, DecompileLookup, MainHeader } from './types';
