import { CommandType } from './types';

export const VAR_NOTATIONS: Record<string, string> = {
    'var_any': 'var',
    'var_global': 'global var',
    'var_local': 'local var'
};

export const SEARCH_TYPE: Record<string, CommandType> = {
    'Opcodes': CommandType.OPCODE,
    'Classes/members': CommandType.CLASS_MEMBER
};

export const CONFIG = Object.freeze({
    LANGUAGE_SELECTOR: { language: 'sannybuilder' },
    SANNY_EXE: 'sanny.exe'
});

export const INCLUDE_PATTERN = /\{\$INCLUDE\s+([^\}]+)\}/g;

export const DETECT_LANG_FILE_PATTERNS = [
    /\bscript_name\s+'\w+'/,
    /\bDEFINE OBJECT SANNY BUILDER/
];

/** Extensiones registradas como scripts de Sanny Builder (`contributions.languages`). */
export const SB4_SCRIPT_EXTENSIONS = [
    '.sb', '.scm', '.cs', '.cs3', '.cs4', '.s', '.cm', '.csa', '.csi'
];

/**
 * Marcas de contenido de un script SB (SBL o CLEO). Sirven para "rescatar" un
 * `.cs`/`.s`/... que otra extensión (p. ej. el C# de VS Code que también
 * reclama `.cs`) se quedó como lenguaje propio: si el archivo lleva estos
 * marcadores NO es de esa otra extensión y se vuelve a `sannybuilder`.
 */
export const SB4_SOURCE_MARKERS = [
    ...DETECT_LANG_FILE_PATTERNS,
    /\{\$(?:CLEO|USE|VERSION|INCLUDE|DEFINE)\b/i,
    /(?:^|[^\w])-?\d+@/,
    /\$[A-Za-z_]\w*/,
    /^[ \t]*[0-9A-Fa-f]{2,4}:\s/m
];