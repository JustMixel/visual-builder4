import * as vscode from 'vscode';
import { isPathUnderAnyRoot } from '@utils';

/**
 * Reglas de sesión de los cachés de archivos (pestañas virtuales `sb4-tab` y
 * autosave del archivo reciente).
 *
 * Los cachés son globales (viven en el `globalStorage` de la extensión) pero lo
 * que el usuario quiere recuperar es "los archivos de la sesión previa, de la
 * carpeta en la que estoy trabajando". Por eso, además del ámbito de carpeta
 * configurada, valen estas reglas al reabrir:
 *
 * 1. **Cerrada sin cambios = olvidada**: si el usuario cierra una tab cacheada
 *    sin haberla tocado, no se le vuelve a ofrecer en el próximo arranque. No se
 *    borra en el momento del cierre (al cerrar la ventana se cierran TODAS las
 *    tabs, y eso no es una decisión del usuario): se marca y se decide en el
 *    siguiente arranque, cuando se sabe si el workbench la restauró — si la
 *    restauró, el usuario no la había cerrado y la marca se descarta.
 * 2. **Carpeta ajena = olvidada**: si la carpeta abierta no contiene el archivo
 *    (destino de compilación / ruta real), el caché se vacía y no se reabre
 *    nada: así un `main.scm` de un proyecto no aparece en un folder que no tiene
 *    nada que ver.
 * 3. **Sin evidencia no se restaura**: si no hay carpeta abierta NI carpeta de
 *    juego/SB4 configurada, no hay nada que vincule el caché con un proyecto
 *    (es el caso de la ventana vacía del host de desarrollo que se lanza con F5,
 *    donde se colaba un `main.scm` de otro proyecto).
 */

/** Carpetas de la ventana actual (multi-root incluido). Vacío = sin folder. */
export function workspaceRoots(): string[] {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders) {
        return [];
    }
    return folders.map((folder) => folder.uri.fsPath).filter((fsPath) => !!fsPath);
}

/**
 * ¿El archivo pertenece a la carpeta abierta? Sin folder abierto no se puede
 * juzgar, así que no se descarta nada (el criterio de la regla 2 es "la carpeta
 * abierta no lo contiene").
 */
export function belongsToWorkspace(fsPath: string): boolean {
    const roots = workspaceRoots();
    if (roots.length === 0 || !fsPath) {
        return true;
    }
    return isPathUnderAnyRoot(fsPath, roots);
}

/** Uri del input de una tab (las de texto la traen; el resto, no). */
export function tabInputUri(tab: vscode.Tab): vscode.Uri | undefined {
    const input = tab.input as { uri?: vscode.Uri } | undefined;
    return input?.uri;
}

/** ¿Hay alguna tab (en cualquier grupo) con esa uri? */
export function isTabOpen(uriString: string): boolean {
    const groups = vscode.window.tabGroups;
    if (!groups) {
        return false;
    }
    for (const group of groups.all) {
        for (const tab of group.tabs) {
            const uri = tabInputUri(tab);
            if (uri && uri.toString() === uriString) {
                return true;
            }
        }
    }
    return false;
}

/** Texto actual de un documento, si sigue abierto. */
export function openDocumentText(uriString: string): string | undefined {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriString);
    return doc ? doc.getText() : undefined;
}

const HARD_DROP_MS = 4000;
const pendingDrops = new Map<string, () => void>();
let dropTimer: NodeJS.Timeout | undefined;

/**
 * Borrado diferido del caché tras un cierre, solo con la ventana ENFOCADA: si
 * el proceso muere antes (se cerró VS Code), la entrada sobrevive en disco y el
 * marcado escrito al cerrar la resuelve el arranque siguiente. Con la ventana
 * enfocada, 4 s después del cierre el usuario sigue trabajando: ahí sí se
 * olvida de verdad.
 */
export function scheduleHardDrop(key: string, drop: () => void): void {
    if (pendingDrops.has(key)) {
        return;
    }
    pendingDrops.set(key, drop);
    const tick = () => {
        dropTimer = undefined;
        if (!vscode.window.state.focused) {
            dropTimer = setTimeout(tick, 2000);
            return;
        }
        const batch = [...pendingDrops.values()];
        pendingDrops.clear();
        for (const fn of batch) {
            try {
                fn();
            } catch {
                // Un fallo al olvidar una entrada no puede arrastrar a las demás.
            }
        }
    };
    if (!dropTimer) {
        dropTimer = setTimeout(tick, HARD_DROP_MS);
    }
}
