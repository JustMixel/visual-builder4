import { BubbleProvider } from '../components/bubble.component';
import { RecentFileAutosave } from '../components/recent-file-autosave.component';
import { VirtualDocumentProvider } from '../components/virtual-document-provider.component';

/**
 * Cambio de carpeta de trabajo (juego o Sanny Builder): los cachés persistidos
 * pertenecen a la carpeta anterior, así que se olvidan.
 *
 * Se invoca DESPUÉS de persistir la carpeta nueva: el ámbito se resuelve
 * leyendo el storage, de modo que lo purgado es exactamente lo de la carpeta
 * anterior. Los managers de carpeta no borran los cachés: no los conocen.
 */
export async function purgeFolderScopedCaches(): Promise<{ tabs: number; files: number }> {
	const virtual = VirtualDocumentProvider.getInstance();
	const autosave = RecentFileAutosave.getInstance();
	const tabs = virtual.isInitialized() ? await virtual.purgeForeignScope() : 0;
	const files = autosave.isInitialized() ? autosave.purgeForeignScope() : 0;
	const bubble = BubbleProvider.getInstance();
	if (bubble.isInitialized()) {
		bubble.refreshScope();
	}
	return { tabs, files };
}
