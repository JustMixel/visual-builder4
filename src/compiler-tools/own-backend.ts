import * as path from 'path';
import { createLookup } from '../compiler/core/lookup';
import { compile } from '../compiler/core/writer';
import { decompile } from '../decompiler';

/**
 * Backend propio (M5): F6/F7 sin `sanny.exe`.
 *
 * El compilador vive en `src/compiler/core` (JS CommonJS, entra al build vía
 * `allowJs`) y el decompilador en `src/decompiler` (TS). Ambos fueron
 * verificados byte-exacto contra sanny 4.2.0 (ver `compilador-propio.md`,
 * baterías en `src/compiler/harness`).
 *
 * El lookup de datos (`sa.json` + `SCM.INI` + `.ide` del juego) se construye
 * desde la carpeta de Sanny y la del juego que ya maneja la extensión, y se
 * cachea: indexar los `.ide` cuesta cientos de ms y F6/F7 se usan en bucle.
 */

/** Stats que el report de compilación muestra en la barra de estado. */
export interface CompileStatsMission {
    count: number;
    /** Tamaño en bytes de la misión más grande (campo B de MISSIONS). */
    largest: number;
    /** Mayor número de variables locales de una misión (campo D de MISSIONS). */
    locals: number;
}

export interface CompileStatsExternals {
    count: number;
    /** Tamaño en bytes del cuerpo externo más grande (campo A de EXTERNAL_SCRIPTS). */
    largest: number;
}

export interface CompileStats {
    /** `main` (main.scm con header unificado) o `cleo`/`external` (headerless). */
    format: string;
    /** Bytes del cuerpo del script principal (el "MAIN size" del report de sanny). */
    mainSize: number;
    /** Longitud del header unificado (0 en contenedores headerless). */
    headerLength: number;
    /** Espacio de variables globales del header en dwords (4 · S bytes). */
    globalSlots: number;
    missions: CompileStatsMission | null;
    externals: CompileStatsExternals | null;
}

export interface OwnCompileResult {
    /** Binario compilado (`.scm`/`.cs`/...). */
    buffer: Buffer;
    /** `script.img` que acompaña a un `main.scm` con scripts externos; null si no aplica. */
    image: Buffer | null;
    /** Formato detectado (`main` o `cleo`). */
    format: string;
    /** Métricas para el report de compilación (null en errores de layout parciales). */
    stats: CompileStats | null;
}

export interface OwnErrorInfo {
    message: string;
    /** Línea 1-based del fuente; `undefined` si el error no apunta a una línea. */
    line?: number;
    /** Fichero real del error cuando el preprocesador lo remapeó desde un include. */
    file?: string;
}

/** Único modo que el compilador propio soporta hoy (objetivo declarado M0-M4). */
export const OWN_BACKEND_MODE = 'sa_sbl';

export class OwnBackend {

    private static lookupKey: string | undefined;
    private static lookup: any;

    /**
     * Lookup de datos para el modo SA, o `null` si falta el `sa.json` del modo.
     * La clave de caché es el par (dataDir, gamePath): cambiar de juego o de
     * carpeta de Sanny reconstruye. El tipo es `any`: es un objeto JS del core
     * sin tipos TS (la forma exacta la fija `Lookup` en `lookup.js`).
     */
    public static getLookup(sannyRoot: string | undefined, gamePath: string | undefined): any | null {
        const dataDir = sannyRoot ? path.join(sannyRoot, 'data', OWN_BACKEND_MODE) : undefined;
        if (!dataDir) {
            return null;
        }
        const key = `${dataDir}|${gamePath ?? ''}`;
        if (this.lookupKey === key && this.lookup) {
            return this.lookup;
        }
        this.lookup = createLookup({ dataDir, gamePath: gamePath || null });
        this.lookupKey = key;
        return this.lookup;
    }

    /** Compila un fuente SB con el backend propio. Lanza `ParseError`/`WriterError` (JS). */
    public static compile(source: string, lookup: any, baseDir: string): OwnCompileResult {
        const result = compile(source, { lookup, baseDir });
        return {
            buffer: result.buffer,
            image: result.image ? result.image.buffer : null,
            format: result.format,
            stats: (result.stats as CompileStats | undefined) ?? null
        };
    }

    /**
     * Descompila un binario con el backend propio (usa el `SRC` embebido si
     * existe). Un `main.scm` con scripts externos exige el `script.img` que
     * vive junto a él; sin él el decompilador lanza `EMISSINGIMAGE`.
     */
    public static decompile(bytes: Buffer, lookup: any, extension: string, image?: Buffer | null): string {
        return decompile(bytes, { lookup, extension, image: image ?? null });
    }

    /**
     * Normaliza un error del backend propio para la UI. Los errores del
     * compilador traen `line` 1-based FIABLE (a diferencia de sanny, cuyos
     * números hay que re-anclar por texto culpable).
     */
    public static toErrorInfo(error: unknown): OwnErrorInfo {
        const err = error as { message?: string; line?: unknown; file?: unknown } | null | undefined;
        const message = err?.message ?? String(error);
        const line = typeof err?.line === 'number' && Number.isFinite(err.line) && err.line > 0
            ? err.line
            : undefined;
        const rawFile = err?.file;
        const file = typeof rawFile === 'string' && rawFile.length > 0 ? rawFile : undefined;
        return { message, line, file };
    }
}
