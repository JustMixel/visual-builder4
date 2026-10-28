import * as path from 'path';

/**
 * Ámbito de carpeta de los cachés persistidos (pestañas virtuales `sb4-tab` y
 * autosave del archivo reciente).
 *
 * Esos cachés viven en el `globalStorage` de la extensión, que es GLOBAL a la
 * máquina: sin un ámbito, la pestaña `sb4-tab:/main.scm` de un proyecto se
 * reabre en cualquier carpeta abierta, aunque allí no haya ningún script
 * activo. El ámbito ata cada caché a la carpeta de trabajo; al cambiarla, el
 * caché se descarta.
 */

/** Normaliza una ruta para compararla como ámbito o como miembro de un ámbito. */
export function normalizeScopePath(value: string | undefined): string {
    const trimmed = (value ?? '').trim();
    if (!trimmed) {
        return '';
    }
    const normalized = path.normalize(trimmed);
    // Sin separador final (salvo una raíz como `g:\`): el diálogo de carpetas
    // puede devolverla y dos capturas de la MISMA carpeta no deben diferir.
    const stripped = normalized.replace(/[\\/]+$/, '');
    const isDriveRoot = process.platform === 'win32' && /^[a-z]:$/i.test(stripped);
    const resolved = isDriveRoot ? stripped + path.sep : stripped;
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Ámbito vigente: la carpeta del juego (dónde viven los scripts) y, si todavía
 * no está configurada, la de Sanny Builder. Sin ninguna de las dos, el ámbito
 * es '' y los cachés NO se filtran (no hay con qué juzgarlos).
 */
export function folderScopeOf(gameFolderPath: string | undefined, sb4FolderPath: string | undefined): string {
    return normalizeScopePath(gameFolderPath) || normalizeScopePath(sb4FolderPath);
}

/** Un caché guardado con `persisted` ya no vale si el ámbito vigente es otro. */
export function isForeignScope(persisted: string | undefined, current: string): boolean {
    const saved = normalizeScopePath(persisted);
    return !!saved && !!current && saved !== current;
}

/** ¿La ruta está dentro del ámbito? Un ámbito vacío no filtra nada. */
export function isPathUnderScope(fsPath: string, scope: string): boolean {
    const target = normalizeScopePath(fsPath);
    const root = normalizeScopePath(scope);
    if (!root) {
        return true;
    }
    if (target === root) {
        return true;
    }
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return target.startsWith(prefix);
}

/** ¿La ruta está dentro de alguno de los ámbitos? Una lista vacía no filtra. */
export function isPathUnderAnyRoot(fsPath: string, roots: string[]): boolean {
    if (roots.length === 0) {
        return true;
    }
    return roots.some((root) => isPathUnderScope(fsPath, root));
}
