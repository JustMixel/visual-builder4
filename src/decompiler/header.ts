/**
 * Lector del header de un `main.scm` de SB4/SA.
 *
 * Layout medido en `compiler/core/writer.js` y en los 54 goldens:
 *
 *   6 x [02 00 01 <GOTO u32> <chunk>]
 *   chunk 0 OBJECTS, 1 MISSIONS, 2 EXTERNAL_SCRIPTS, 3 UNKNOWN_EMPTY_SEGMENT,
 *   4 UNKNOWN_THREADS_MEMORY, 5 marca el inicio del codigo (GOTO = codeStart).
 *
 * No se acepta un header "parecido": si cualquiera de los seis GOTO no cierra o
 * el id de seccion no es el esperado se devuelve `null` y el llamador trata el
 * fichero como `.cs` headerless.
 */
import { MainHeader } from './types';

function fixedName(buf: Buffer, start: number, length: number): string {
    let end = start;
    const limit = start + length;
    while (end < limit && buf[end] !== 0x00) {
        end++;
    }
    return buf.toString('latin1', start, end);
}

function u32(buf: Buffer, offset: number): number {
    return buf.readUInt32LE(offset);
}

export function parseMainHeader(buf: Buffer): MainHeader | null {
    if (buf.length < 7 * 6) {
        return null;
    }

    const header: MainHeader = {
        headerLength: 0,
        codeStart: 0,
        objects: [],
        missions: { a: 0, b: 0, d: 0, labels: [] },
        external: { a: 0, entries: [] },
        emptySegment: 0,
        threadsMemory: 0,
        globalSlots: 0
    };

    let pos = 0;
    for (let index = 0; index < 6; index++) {
        if (pos + 7 > buf.length || buf[pos] !== 0x02 || buf[pos + 1] !== 0x00 || buf[pos + 2] !== 0x01) {
            return null;
        }
        const goto = u32(buf, pos + 3);
        if (goto < pos + 7 || goto > buf.length) {
            return null;
        }
        const section = pos + 7;
        const end = goto;

        // El primer chunk es la cabecera `s` + espacio de globales; despues vienen
        // las cinco tablas con ids 0..4 (OBJECTS..UNKNOWN_THREADS_MEMORY).
        if (index === 0) {
            if (buf[section] !== 0x73) return null;
        } else if (index === 1) {
            // id 0, count u32, count x nombre fijo de 24 B
            if (buf[section] !== 0 || section + 5 > end) return null;
            const count = u32(buf, section + 1);
            if (section + 5 + count * 24 > end) return null;
            for (let i = 0; i < count; i++) {
                header.objects.push(fixedName(buf, section + 5 + i * 24, 24));
            }
        } else if (index === 2) {
            // id 1, A u32, B u32, count u16, exclusive u16, D u32, labels[count]
            if (buf[section] !== 1 || section + 17 > end) return null;
            const count = buf.readUInt16LE(section + 9);
            if (section + 17 + count * 4 > end) return null;
            header.missions.a = u32(buf, section + 1);
            header.missions.b = u32(buf, section + 5);
            header.missions.d = u32(buf, section + 13);
            for (let i = 0; i < count; i++) {
                header.missions.labels.push(u32(buf, section + 17 + i * 4));
            }
        } else if (index === 3) {
            // id 2, A u32, count u32, count x [nombre(20) + X u32 + C u32]
            if (buf[section] !== 2 || section + 9 > end) return null;
            const count = u32(buf, section + 5);
            if (section + 9 + count * 28 > end) return null;
            header.external.a = u32(buf, section + 1);
            for (let i = 0; i < count; i++) {
                const entry = section + 9 + i * 28;
                header.external.entries.push({
                    name: fixedName(buf, entry, 20),
                    x: u32(buf, entry + 20),
                    size: u32(buf, entry + 24)
                });
            }
        } else if (index === 4) {
            if (buf[section] !== 3 || section + 5 > end) return null;
            header.emptySegment = u32(buf, section + 1);
        } else {
            if (buf[section] !== 4 || section + 9 > end) return null;
            header.globalSlots = Math.floor(u32(buf, section + 1) / 4);
            header.threadsMemory = u32(buf, section + 5);
            header.codeStart = goto;
            header.headerLength = goto;
        }

        pos = goto;
    }

    if (header.codeStart <= 0 || header.codeStart > buf.length) {
        return null;
    }
    return header;
}

