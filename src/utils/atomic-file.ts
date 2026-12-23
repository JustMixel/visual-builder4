import { promises as fsp } from 'fs';
import * as path from 'path';

let seq = 0;

/**
 * Escritura atómica de un JSON de caché: se escribe en un temporal y se renombra
 * encima del destino. Así un lector (el arranque de la extensión) nunca ve un
 * archivo a medio escribir, y dos escrituras solapadas no se pisan dejando un
 * JSON corrupto, que se leería como "no hay caché" y perdería las pestañas.
 */
export async function writeFileAtomic(file: string, payload: string): Promise<void> {
	const tmp = `${file}.${process.pid}.${++seq}.tmp`;
	try {
		await fsp.mkdir(path.dirname(file), { recursive: true });
		await fsp.writeFile(tmp, payload, 'utf-8');
		await fsp.rename(tmp, file);
	} catch {
		// Un fallo de escritura no debe romper la sesión ni el arranque.
		try {
			await fsp.unlink(tmp);
		} catch {
			// Nada que limpiar.
		}
	}
}
