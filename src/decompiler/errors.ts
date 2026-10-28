export class DecompileError extends Error {
    code: string;

    constructor(message: string, code = 'EDECOMPILE') {
        super(message);
        this.name = 'DecompileError';
        this.code = code;
    }
}
