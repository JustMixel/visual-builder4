/**
 * Lector minimo del `script.img` que acompaña a un `main.scm`.
 *
 * Formato IMG de SA:
 *   "VER2" + count u32
 *   count x [sectorOffset u32, sectorCount u32, nombre latin1(24)]
 *   datos desde el sector 1 (2048 B por sector)
 *
 * El tamaño REAL de cada script no es `sectorCount * 2048` (la IMG se rellena
 * por sectores): lo da el campo C del chunk EXTERNAL_SCRIPTS del `main.scm`.
 */
export interface ScriptImageEntry {
    name: string;
    sectorOffset: number;
    sectorCount: number;
    data: Buffer;
}

const SECTOR_SIZE = 2048;

function fixedName(buf: Buffer, start: number, length: number): string {
    let end = start;
    const limit = start + length;
    while (end < limit && buf[end] !== 0x00) {
        end++;
    }
    return buf.toString('latin1', start, end);
}

export function parseScriptImage(buf: Buffer): Map<string, ScriptImageEntry> {
    const entries = new Map<string, ScriptImageEntry>();
    if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'VER2') {
        return entries;
    }
    const count = buf.readUInt32LE(4);
    if (8 + count * 32 > buf.length) {
        return entries;
    }
    for (let i = 0; i < count; i++) {
        const at = 8 + i * 32;
        const sectorOffset = buf.readUInt32LE(at);
        const sectorCount = buf.readUInt32LE(at + 4);
        const name = fixedName(buf, at + 8, 24);
        if (!name) continue;
        const start = sectorOffset * SECTOR_SIZE;
        const end = start + sectorCount * SECTOR_SIZE;
        if (start > buf.length) continue;
        entries.set(name.toLowerCase(), {
            name,
            sectorOffset,
            sectorCount,
            data: buf.subarray(start, Math.min(end, buf.length))
        });
    }
    return entries;
}

export function findScriptBody(image: Map<string, ScriptImageEntry>, name: string): Buffer | null {
    const entry = image.get(name.toLowerCase());
    return entry ? entry.data : null;
}

export { SECTOR_SIZE };
