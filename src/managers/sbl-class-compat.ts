import { Singleton, StorageKey, isFileExists } from '@utils';
import { promises as fsp } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { StorageDataManager } from './storage-data-manager';

const COMPAT_DIRNAME = 'sbl-compat';
const COMPAT_MARKER = 'VB4 compat';
const CLASS_ALIAS: Record<string, string> = { Actor: 'Char' };

export interface CompatClass {
    name: string;
    body: string[];
}

export interface CompatReport {
    modeId: string;
    modeXml: string;
    file: string;
    classes: number;
    aliases: number;
    patched: boolean;
}

export function parseClassesDb(text: string): CompatClass[] {
    const classes: CompatClass[] = [];
    let inClasses = false;
    let current: CompatClass | undefined;

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();

        if (line.startsWith('#')) {
            inClasses = line.slice(1).toUpperCase() === 'CLASSES';
            current = undefined;
            continue;
        }

        if (!inClasses || !line || line.startsWith(';')) {
            continue;
        }

        if (/^\$(begin|end)$/i.test(line)) {
            continue;
        }

        if (/^\$[A-Za-z0-9_]+$/.test(line)) {
            current = { name: line.slice(1), body: [] };
            classes.push(current);
            continue;
        }

        current?.body.push(line);
    }

    return classes;
}

function memberName(line: string): string {
    return line.split(',')[0].replace(/^\^/, '').trim();
}

function memberOpcode(line: string): number | undefined {
    const match = /0x?([0-9A-Fa-f]{1,4})\b/.exec(line);
    return match ? parseInt(match[1], 16) : undefined;
}

function findByOpcode(body: string[], opcode: number): string | undefined {
    return body.find(line => memberOpcode(line) === opcode);
}

/**
 * Nombres de miembro de la librería de clases clásica 1.0 aceptados como alias de
 * los de SBL, emparejando por opcode: la retrocompatibilidad real está en el
 * opcode, no en el nombre (AudioStream.PerformAction es 0xAAD, que SBL llama
 * AudioStream.SetState). Solo métodos: las propiedades (`^Nombre,[...]`) no tienen
 * sintaxis equivalente en SBL y se descartan.
 */
export function buildAliases(classic: CompatClass[], sbl: CompatClass[]): { classes: CompatClass[]; aliases: number } {
    const sblByName = new Map(sbl.map(c => [c.name.toLowerCase(), c]));
    const globalByOpcode = new Map<number, { cls: CompatClass; line: string }>();

    for (const cls of sbl) {
        for (const line of cls.body) {
            const opcode = memberOpcode(line);
            if (opcode !== undefined && !globalByOpcode.has(opcode)) {
                globalByOpcode.set(opcode, { cls, line });
            }
        }
    }

    const merged = new Map<string, CompatClass>();
    const added = new Set<string>();
    let aliases = 0;

    for (const classicClass of classic) {
        let target = sblByName.get(classicClass.name.toLowerCase());
        if (!target) {
            const alias = CLASS_ALIAS[classicClass.name] ?? CLASS_ALIAS[titleCase(classicClass.name)];
            target = alias ? sblByName.get(alias.toLowerCase()) : undefined;
        }
        if (!target) {
            continue;
        }

        const existing = new Set(target.body.map(line => memberName(line).toLowerCase()));

        for (const line of classicClass.body) {
            const name = memberName(line);
            if (!/^[A-Za-z_]\w*$/.test(name) || existing.has(name.toLowerCase()) || line.startsWith('^')) {
                continue;
            }

            const opcode = memberOpcode(line);
            if (opcode === undefined) {
                continue;
            }

            let host = target;
            let sblLine = findByOpcode(target.body, opcode);
            if (!sblLine) {
                const hit = globalByOpcode.get(opcode);
                if (!hit) {
                    continue;
                }
                host = hit.cls;
                sblLine = hit.line;
            }

            const key = `${host.name}.${name.toLowerCase()}`;
            if (added.has(key)) {
                continue;
            }
            added.add(key);

            const record = merged.get(host.name) ?? { name: host.name, body: host.body.slice() };
            record.body.push(name + sblLine.slice(sblLine.indexOf(',')));
            merged.set(host.name, record);
            aliases++;
        }
    }

    // Clases con otro nombre en 1.0 (Actor -> Char): SB4 descarta el miembro si el
    // tipo "self:" no coincide con la clase que lo declara, asi que la clase alias
    // se emite como copia del cuerpo SBL con los tipos retipados.
    const classicNames = new Set(classic.map(c => c.name.toLowerCase()));
    for (const [alias, target] of Object.entries(CLASS_ALIAS)) {
        if (!classicNames.has(alias.toLowerCase()) || sblByName.get(alias.toLowerCase())) {
            continue;
        }
        const source = sblByName.get(target.toLowerCase());
        if (!source || merged.has(alias)) {
            continue;
        }
        const pattern = new RegExp(`\\b${escapeRegExp(target)}\\b`, 'gi');
        merged.set(alias, { name: alias, body: source.body.map(line => line.replace(pattern, alias)) });
    }

    return { classes: [...merged.values()], aliases };
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function titleCase(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

export function renderCompatDb(classes: CompatClass[]): string {
    const eol = '\r\n';
    const header = [
        '; VB4 - nombres de clase/metodo de GTA 1.0 aceptados en modo SBL.',
        '; Generado automaticamente, no editar a mano. Se regenera en cada arranque.',
        '; Solo anade alias: ningun miembro propio de SBL se quita o renombra.',
        '; Un <classes> posterior REEMPLAZA la clase, por eso va el cuerpo SBL',
        '; completo mas los alias, no solo los alias.'
    ].join(eol);

    const list = classes.map(c => c.name).join(eol);
    const body = classes
        .map(c => [`$${c.name}`, '$BEGIN', ...c.body, '$END'].join(eol))
        .join(eol + eol);

    return [header, '', '#CLASSESLIST', list, '', '#CLASSES', body, '', '#EOF', ''].join(eol);
}

function escapeXml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function patchModeXml(xml: string, compatPath: string): { xml: string; changed: boolean } {
    const eol = xml.includes('\r\n') ? '\r\n' : '\n';
    const line = `    <classes>${escapeXml(compatPath)}</classes><!-- ${COMPAT_MARKER} -->`;
    const lines = xml.split(/\r?\n/);

    const current = lines.findIndex(l => l.includes('<classes') && l.includes(COMPAT_MARKER));
    if (current >= 0) {
        if (lines[current].trim() === line.trim()) {
            return { xml, changed: false };
        }
        lines[current] = line;
        return { xml: lines.join(eol), changed: true };
    }

    let anchor = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('<classes')) {
            anchor = i;
        }
    }
    if (anchor < 0) {
        anchor = lines.findIndex(l => l.includes('<library'));
    }
    if (anchor < 0) {
        return { xml, changed: false };
    }

    lines.splice(anchor + 1, 0, line);
    return { xml: lines.join(eol), changed: true };
}

function readModeGame(xml: string): string | undefined {
    const match = /<mode\b[^>]*\bgame="([^"]+)"/.exec(xml);
    return match?.[1];
}

export class SblClassCompatManager extends Singleton {

    private context!: vscode.ExtensionContext;
    private storageDataManager: StorageDataManager = StorageDataManager.getInstance();

    public init(context: vscode.ExtensionContext): void {
        this.context = context;
    }

    public compatDir(): string {
        return path.join(this.context.globalStorageUri.fsPath, COMPAT_DIRNAME);
    }

    /**
     * ¿La capa está puesta de verdad? El include vive en el `mode.xml` de cada
     * modo SBL, y ese archivo lo reescribe sanny (guarda sus ajustes al salir)
     * y lo reescriben las actualizaciones de SB4: si el include desaparece,
     * TODOS los nombres clásicos vuelven a dar `Unknown directive
     * AudioStream.PerformAction(...)` y la pista es cero.
     *
     * Por eso `sync()` no basta al arrancar: se comprueba antes de compilar y
     * se regenera lo que falte. La comprobación es barata (un read y un stat
     * por modo SBL) y devuelve si tuvo que reparar algo.
     */
    public async ensureLayer(): Promise<boolean> {
        try {
            const sb4Folder = this.storageDataManager.get<string>(StorageKey.Sb4FolderPath);
            if (!sb4Folder) {
                return false;
            }

            const dataDir = path.join(sb4Folder, 'data');
            const entries = await fsp.readdir(dataDir, { withFileTypes: true });
            const missing: string[] = [];

            for (const entry of entries) {
                if (!entry.isDirectory() || !entry.name.endsWith('_sbl')) {
                    continue;
                }
                const modeXmlPath = path.join(dataDir, entry.name, 'mode.xml');
                if (!await isFileExists(modeXmlPath)) {
                    continue;
                }
                const xml = await fsp.readFile(modeXmlPath, 'utf-8');
                const reference = /<classes>([^<]*sbl-compat[^<]*)<\/classes>/.exec(xml)?.[1]?.trim();
                if (!reference || !await isFileExists(reference)) {
                    missing.push(entry.name);
                }
            }

            if (missing.length === 0) {
                return false;
            }

            const reports = await this.sync();
            return reports.some(report => missing.includes(report.modeId));
        } catch {
            // La capa es una comodidad: si no se puede reparar, se compila igual.
            return false;
        }
    }

    /**
     * Genera la capa de alias por cada modo SBL con equivalente clásico y la
     * registra en su mode.xml. Es idempotente: si la línea ya está, sólo se
     * actualiza la ruta; el mode.xml original se guarda una sola vez.
     */
    public async sync(): Promise<CompatReport[]> {
        const reports: CompatReport[] = [];

        try {
            const sb4Folder = this.storageDataManager.get<string>(StorageKey.Sb4FolderPath);
            if (!sb4Folder) {
                return reports;
            }

            const dataDir = path.join(sb4Folder, 'data');
            const entries = await fsp.readdir(dataDir, { withFileTypes: true });

            for (const entry of entries) {
                if (!entry.isDirectory() || !entry.name.endsWith('_sbl')) {
                    continue;
                }

                const report = await this.syncMode(dataDir, entry.name);
                if (report) {
                    reports.push(report);
                }
            }
        } catch {
            // Nunca debe romper el arranque: la capa es una comodidad.
        }

        return reports;
    }

    private async syncMode(dataDir: string, modeId: string): Promise<CompatReport | undefined> {
        const modeDir = path.join(dataDir, modeId);
        const modeXmlPath = path.join(modeDir, 'mode.xml');
        const sblDbPath = path.join(modeDir, 'classes.db');

        if (!await isFileExists(modeXmlPath) || !await isFileExists(sblDbPath)) {
            return undefined;
        }

        const modeXml = await fsp.readFile(modeXmlPath, 'utf-8');
        const classicId = readModeGame(modeXml) ?? modeId.replace(/_sbl$/, '');
        const classicDbPath = path.join(dataDir, classicId, 'classes.db');

        if (!await isFileExists(classicDbPath)) {
            return undefined;
        }

        const classic = parseClassesDb(await fsp.readFile(classicDbPath, 'latin1'));
        const sbl = parseClassesDb(await fsp.readFile(sblDbPath, 'latin1'));
        const { classes, aliases } = buildAliases(classic, sbl);

        if (!aliases || !classes.length) {
            return undefined;
        }

        const file = path.join(this.compatDir(), `${modeId}.db`);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, Buffer.from(renderCompatDb(classes), 'latin1'));

        const backup = path.join(this.compatDir(), `${modeId}.mode.xml.orig`);
        if (!await isFileExists(backup)) {
            await fsp.writeFile(backup, modeXml, 'utf-8');
        }

        const patched = patchModeXml(modeXml, file);
        if (patched.changed) {
            await fsp.writeFile(modeXmlPath, patched.xml, 'utf-8');
        }

        return {
            modeId,
            modeXml: modeXmlPath,
            file,
            classes: classes.length,
            aliases,
            patched: patched.changed
        };
    }
}
