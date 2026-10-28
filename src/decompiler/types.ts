/** Contrato minimo de `core/lookup.js` que necesita el descompilador M4. */
export interface DecompileLookup {
    commandById(id: number): any;
    modelName?(id: number): string | null;
    /** true si el modelo viene de los .ide que lista default.dat (Sanny no lo apendea a OBJECTS). */
    isDefaultModel?(name: string): boolean;
}

export interface DecompileOptions {
    /** Indice de datos de Sanny (`sa.json` + IDE). Solo hace falta para opcodes member/modelos. */
    lookup?: DecompileLookup | null;
    /** `script.img` que acompaña a un `main.scm` con scripts externos. */
    image?: Buffer | null;
    /** Extension del contenedor para el fuente sintetizado (`.cs`, `.cm`, ...). */
    extension?: string;
    /** Ignora el `SRC` embebido y fuerza el desensamblado. */
    forceDisassembly?: boolean;
}

export interface MainHeader {
    headerLength: number;
    codeStart: number;
    objects: string[];
    missions: {
        a: number;
        b: number;
        d: number;
        labels: number[];
    };
    external: {
        a: number;
        entries: Array<{ name: string; x: number; size: number }>;
    };
    emptySegment: number;
    threadsMemory: number;
    globalSlots: number;
}
