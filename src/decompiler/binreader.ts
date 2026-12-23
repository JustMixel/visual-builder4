/**
 * Lector del bloque "extra info" que Sanny Builder 4.2.0 escribe al final de un
 * script compilado con `Compiler::AddExtraInfo=1` (por defecto).
 *
 * El bloque no es un "formato de referencia": tiene un contrato de lectura
 * determinista, verificado con 15 goldens de sanny 4.2.0 (`compilador-propio.md`
 * §2.1c). Se lee de atras hacia adelante y NO usa heuristicas:
 *
 *   1. los ultimos 8 bytes deben ser `"__SBFTR\0"`
 *   2. el `u32` en `[len-12, len-9)` es `tableStart` = fin del codigo
 *   3. de `tableStart` a `len-12` hay chunks `<nombre\0><payload>`, con nombres
 *      `VAR` (globales con nombre y su slot), `FLAG` (`04` + V de 3 bytes) y
 *      `SRC` (`<len u32>` + el fuente verbatim)
 *   4. el parseo tiene que cerrar EXACTAMENTE en `len-12`
 *
 * Si algo no cuadra se devuelve `null` y toca desensamblar: preferimos perder el
 * fuente embebido antes que devolver basura.
 *
 * Cuando hay chunk `SRC`, su contenido es el fuente tal cual lo escribio el
 * usuario (comentarios, `const`, nombres de labels y variables, `if/then/end`
 * anidados). Esa es la salida que da F7 en la GUI de SB4 y es byte a byte lo
 * que hay que devolver, sin pasar por el desensamblado.
 *
 * M1b implementa solo esta parte del lector; el iterador bytes -> opcodes del
 * mismo modulo es trabajo de M2/M4.
 */

/** Los ultimos 8 bytes de todo script con extra info. */
export const FOOTER = '__SBFTR\0';

/** Nombres de chunk conocidos. Cualquier otro -> el parseo falla. */
export const CHUNK_NAMES = ['VAR\0', 'FLAG\0', 'SRC\0'];

export interface ExtraInfoVariable {
    /** Nombre del global tal cual aparece en el fuente. */
    name: string;
    /** Slot que le asigno sanny (202 el primero si el fuente no fija el slot). */
    slot: number;
}

export interface ExtraInfo {
    /** Offset del primer chunk = fin del codigo. */
    tableStart: number;
    /** Alias de `tableStart`: los scripts con extra info no tienen otra seccion. */
    codeLength: number;
    /** V del chunk `FLAG` (0x14 / 0x04 / 0x00 segun formato y si hay `SRC`), o null. */
    version: number | null;
    variables: ExtraInfoVariable[];
    /** Fuente embebido, o null si el binario no lo trae. */
    source: string | null;
    /** Offset del fuente dentro del fichero (solo si hay `SRC`). */
    sourceOffset?: number;
    /** Longitud del fuente en bytes (solo si hay `SRC`). */
    sourceLength?: number;
}

/** Longitud del footer + del u32 que lo precede. */
const TRAILER_LENGTH = 12;

/**
 * Parsea el bloque extra info de un binario de sanny.
 *
 * @returns La informacion del bloque, o `null` si el binario no la trae o si el
 *          parseo no cuadra exactamente (en ese caso hay que desensamblar).
 */
export function readExtraInfo(buf: Buffer): ExtraInfo | null {
    const length = buf.length;
    if (length < TRAILER_LENGTH + 9) {
        return null;
    }
    if (buf.toString('latin1', length - 8) !== FOOTER) {
        return null;
    }

    const tableEnd = length - TRAILER_LENGTH;
    const tableStart = buf.readUInt32LE(tableEnd);
    if (tableStart >= tableEnd) {
        return null;
    }

    const info: ExtraInfo = { tableStart, codeLength: tableStart, version: null, variables: [], source: null };
    let pos = tableStart;

    while (pos < tableEnd) {
        let nameEnd = pos;
        while (nameEnd < tableEnd && buf[nameEnd] !== 0x00) {
            nameEnd++;
        }
        if (nameEnd >= tableEnd) {
            return null;
        }
        const name = buf.toString('latin1', pos, nameEnd);
        pos = nameEnd + 1;

        if (name === 'VAR') {
            if (pos + 4 > tableEnd) {
                return null;
            }
            const count = buf.readUInt32LE(pos);
            pos += 4;
            for (let i = 0; i < count; i++) {
                let nameStop = pos;
                while (nameStop < tableEnd && buf[nameStop] !== 0x00) {
                    nameStop++;
                }
                if (nameStop + 5 > tableEnd) {
                    return null;
                }
                info.variables.push({ name: buf.toString('latin1', pos, nameStop), slot: buf.readUInt32LE(nameStop + 1) });
                pos = nameStop + 5;
            }
        } else if (name === 'FLAG') {
            // `04` + V de 3 bytes. El 04 es fijo en los 15 goldens.
            if (pos + 4 > tableEnd || buf[pos] !== 0x04) {
                return null;
            }
            info.version = buf[pos + 1] | (buf[pos + 2] << 8) | (buf[pos + 3] << 16);
            pos += 4;
        } else if (name === 'SRC') {
            if (pos + 4 > tableEnd) {
                return null;
            }
            const sourceLength = buf.readUInt32LE(pos);
            pos += 4;
            if (pos + sourceLength > tableEnd) {
                return null;
            }
            info.source = buf.toString('latin1', pos, pos + sourceLength);
            info.sourceOffset = pos;
            info.sourceLength = sourceLength;
            pos += sourceLength;
        } else {
            // Nombre desconocido: el layout es otro y no sabemos leerlo.
            return null;
        }
    }

    // El parseo tiene que cerrar justo en el final de la tabla; si sobra o falta
    // un byte, el u32 no apuntaba a donde creiamos.
    return pos === tableEnd ? info : null;
}

/**
 * Guarda contra falso positivos: un payload de texto tiene que traer al menos un
 * salto de linea, no puede contener NUL y tiene que ser casi todo imprimible.
 * Sirve para no tomar basura binaria por fuente cuando el bloque esta corrupto.
 */
export function isPlausibleScriptSource(text: string): boolean {
    if (!text || text.indexOf('\0') !== -1) {
        return false;
    }
    if (text.indexOf('\n') === -1) {
        return false;
    }

    let printable = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e) || code >= 0xa0) {
            printable++;
        }
    }
    return printable / text.length > 0.95;
}

/**
 * Devuelve el fuente embebido en el binario, o `null` si no lo trae.
 *
 * @returns El fuente tal cual (latin1), listo para escribir en disco.
 */
export function extractEmbeddedSource(buf: Buffer): string | null {
    const info = readExtraInfo(buf);
    if (info && info.source !== null && isPlausibleScriptSource(info.source)) {
        return info.source;
    }
    return null;
}
