import { Singleton } from '@utils';
import * as vscode from 'vscode';

interface CompileError {
    /**
     * Línea que da sanny. Es **0-based** (medido: un error en la línea 63
     * se reporta como 62) pero NO es de fiar: para un fuente vacío reporta 8
     * y para uno de solo comentarios 0, así que se usa como último recurso.
     */
    line: number;
    /** Primera línea del mensaje, ya sin el prefijo de la ruta del temporal. */
    message: string;
    /** Texto literal que sanny identifica como culpable, para anclar por búsqueda. */
    needle?: string;
}

export class CompilerTools extends Singleton {

    // NOgreedy: el archivo va antes que el mensaje, y un mensaje puede traer
    // sus propios ":12 " (p. ej. `Unknown directive Foo:12 x`); con `(.+)` el
    // último coincidente se comía la línea real.
    private readonly errorRe = /error:\s(.+?):(\d+)\s([^\r\n]*)/g;

    /**
     * Patrones con los que sanny identifica el texto culpable. El orden
     * importa: primero los que nombran el token tal cual aparece en el
     * fuente, después los que solo dan un opcode suelto.
     */
    private readonly needleRes: RegExp[] = [
        /^Unknown\s+directive\s+(.+)$/i,
        /^Unknown\s+opcode\s+(.+)$/i,
        /^Unknown\s+identifier\s+(.+)$/i,
        /^Unknown\s+label\s+(.+)$/i,
        /^Opcode\s+([0-9A-Fa-f]{4})\b/,
        /\bOpcode\s+([0-9A-Fa-f]{4})\b.*\bnot found\b/i
    ];

    /**
     * Extrae los errores del compile.log de sanny (`error: <archivo>:<línea> <mensaje>`).
     * Devuelve línea y mensaje ya sin el prefijo de la ruta (que para fuentes
     * temporales apunta al temp y confunde al usuario).
     */
    public parseCompileErrors(errorMessage: string): CompileError[] {
        const errors: CompileError[] = [];
        for (const match of errorMessage.matchAll(this.errorRe)) {
            const line = parseInt(match[2], 10);
            const message = match[3].trim();
            if (!isNaN(line) && message.length > 0) {
                errors.push({ line, message, needle: this.extractNeedle(message) });
            }
        }
        return errors;
    }

    /** El token culpable que nombra sanny, o `undefined` si no lo nombra. */
    private extractNeedle(message: string): string | undefined {
        const first = message.split(/\r?\n/)[0].trim();
        for (const re of this.needleRes) {
            const match = re.exec(first);
            const needle = match?.[1]?.trim();
            // Muy corto no sirve: `end` o `0@` aparecen en cualquier parte.
            if (needle && needle.length >= 4) {
                return needle;
            }
        }
        return undefined;
    }

    /**
     * Línea real del error en el documento del usuario.
     *
     * El número de sanny **no se usa a ciegas**: cuando nombra el token
     * culpable se busca esa línea en el fuente y se usa la coincidencia más
     * cercana a lo que dijo sanny. Motivo (medido con el CLI real): con un
     * archivo de 60 líneas de comentario + la llamada mala en la 63, sanny
     * acierta (62), pero en otros casos sus números son inventados y el
     * diagnóstico caía en la línea 0 —la de arriba, donde solo hay comentarios—.
     * Si no hay needle se usa su línea, acotada al documento.
     */
    public resolveErrorLine(needle: string | undefined, sannyLine: number, docText?: string): number {
        if (needle && docText) {
            const lines = docText.split(/\r?\n/);
            let best = -1;
            let bestDistance = Number.POSITIVE_INFINITY;
            for (let i = 0; i < lines.length; i++) {
                if (!lines[i].includes(needle)) {
                    continue;
                }
                const distance = Math.abs(i - sannyLine);
                if (distance < bestDistance) {
                    best = i;
                    bestDistance = distance;
                }
            }
            if (best >= 0) {
                return best;
            }
        }

        if (docText === undefined) {
            // Sin el texto del documento no hay contra qué acotar: se toma la
            // línea de sanny tal cual (solo el suelo en 0).
            return Math.max(0, sannyLine);
        }

        const lines = docText.split(/\r?\n/);
        return Math.min(Math.max(0, sannyLine), Math.max(0, lines.length - 1));
    }

    /**
     * Texto legible para el toast de error: cada mensaje sin el prefijo de ruta.
     * Si no se puede parsear, devuelve el contenido crudo recortado.
     */
    public formatErrors(errorMessage: string): string {
        const errors = this.parseCompileErrors(errorMessage);
        return errors.length > 0 ? errors.map(e => e.message).join('\n') : errorMessage.trim();
    }

    /**
     * Diagnostics de los errores de compilación. `docText` es el texto del
     * documento donde se muestran (el del usuario, no el temporal): con él la
     * línea se ancla por el texto culpable en vez de por el número de sanny.
     */
    public createFileLevelDiagnostics(errorMessage: string, docText?: string): vscode.Diagnostic[] {
        const errors = this.parseCompileErrors(errorMessage);

        if (errors.length === 0) {
            return [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), errorMessage.trim(), vscode.DiagnosticSeverity.Error)];
        }

        return errors.map(error => {
            const line = this.resolveErrorLine(error.needle, error.line, docText);
            const range = new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER);
            return new vscode.Diagnostic(range, error.message, vscode.DiagnosticSeverity.Error);
        });
    }
}
