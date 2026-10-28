import { Singleton, isPathUnderScope, isForeignScope, writeFileAtomic } from '@utils';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { StorageDataManager } from '../managers/storage-data-manager';
import { SyntaxColoringProvider } from '../providers/syntax/syntax-coloring-provider';
import { belongsToWorkspace, isTabOpen, openDocumentText, scheduleHardDrop, tabInputUri, workspaceRoots } from './cache-session';

export const SB4_VIRTUAL_SCHEME = 'sb4-tab';

/**
 * Pestañas virtuales editables (ej. la pestaña `main.scm` que muestra el
 * fuente que se compiló).
 *
 * Se registra como `FileSystemProvider` (NO como `TextDocumentContentProvider`):
 * un esquema servido solo por content provider se abre READ-ONLY en VS Code
 * actual, y la pestaña compilada quedaría sin edición posible. Con un
 * FileSystemProvider escribible el contenido vive en memoria (mapa uri→texto),
 * se puede editar y recompilar desde la misma pestaña.
 */
export class VirtualDocumentProvider extends Singleton implements vscode.FileSystemProvider {
	private readonly contents = new Map<string, string>();
	// Destino de compilación asociado a cada pestaña virtual (uri → outputPath).
	// Persistido para que tras recargar el dev host, F6 sobre la tab restaurada
	// recompile al MISMO destino sin volver a pedir el diálogo de guardado.
	private readonly targets = new Map<string, string>();
	private readonly onDidChangeFileEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();

	/** Caché persistida en disco (NO en globalState: el contenido de main.scm
	 *  es ~1.5 MB y VS Code avisa `large extension state detected` por carreras
	 *  grandes de estado global en cada arranque). */
	private static readonly STATE_KEY = 'sb4Tab.virtualDocs';
	private static readonly TARGET_STATE_KEY = 'sb4Tab.virtualTargets';
	private static readonly CACHE_FILE = 'sb4-virtual-tabs.json';

	private context: vscode.ExtensionContext | undefined;
	private persistTimer: NodeJS.Timeout | undefined;
	private currentScope = '';
	private initialized = false;
	/** Tabs que el usuario cerró sin tocar: se olvidan en el próximo arranque. */
	private readonly closedUris = new Set<string>();

	public readonly onDidChangeFile = this.onDidChangeFileEmitter.event;

	public init(context: vscode.ExtensionContext) {
		this.context = context;
		this.currentScope = StorageDataManager.getInstance().folderScope();

		// Hidratar el caché: primero desde disco, y si aún no existe, migrar el
		// contenido (y destino) que la sesión anterior guardó en globalState.
		// Al migrar se borra el estado global grande: ya no se transfiere ~1.5
		// MB por IPC en cada arranque.
		//
		// El caché es GLOBAL (vive en el globalStorage de la extensión), así que
		// pertenece a UNA carpeta: si se guardó con otro ámbito (se cambió la
		// carpeta del juego/SB4 desde la última corrida), se descarta entero en
		// vez de reabrir un main de otro proyecto en cualquier carpeta.
		const disk = this.loadFromDisk();
		if (disk && isForeignScope(disk.scope, this.currentScope)) {
			this.clearCache();
		} else if (disk) {
			for (const [uri, content] of Object.entries(disk.contents)) {
				if (typeof content === 'string') {
					this.contents.set(uri, content);
				}
			}
			for (const [uri, output] of Object.entries(disk.targets)) {
				if (typeof output === 'string') {
					this.targets.set(uri, output);
				}
			}
			for (const uri of Object.keys(disk.closed ?? {})) {
				this.closedUris.add(uri);
			}
		} else {
			const legacyContents = context.globalState.get<Record<string, string>>(VirtualDocumentProvider.STATE_KEY);
			if (legacyContents && typeof legacyContents === 'object') {
				for (const [uri, content] of Object.entries(legacyContents)) {
					if (typeof content === 'string') {
						this.contents.set(uri, content);
					}
				}
				void context.globalState.update(VirtualDocumentProvider.STATE_KEY, undefined);
			}
			const legacyTargets = context.globalState.get<Record<string, string>>(VirtualDocumentProvider.TARGET_STATE_KEY);
			if (legacyTargets && typeof legacyTargets === 'object') {
				for (const [uri, output] of Object.entries(legacyTargets)) {
					if (typeof output === 'string') {
						this.targets.set(uri, output);
					}
				}
				void context.globalState.update(VirtualDocumentProvider.TARGET_STATE_KEY, undefined);
			}
			if (this.contents.size > 0 || this.targets.size > 0) {
				this.persist();
			}
		}

		context.subscriptions.push(
			this.onDidChangeFileEmitter,
			vscode.workspace.registerFileSystemProvider(SB4_VIRTUAL_SCHEME, this, {
				isCaseSensitive: true,
				isReadonly: false
			}),
			vscode.window.tabGroups?.onDidChangeTabs((event) => this.handleClosedTabs(event.closed))
		);

		this.initialized = true;
		this.scheduleAutoRestore(context);
	}

	private cacheFilePath(): string | undefined {
		return this.context ? path.join(this.context.globalStorageUri.fsPath, VirtualDocumentProvider.CACHE_FILE) : undefined;
	}

	private loadFromDisk(): { scope?: string; contents: Record<string, string>; targets: Record<string, string>; closed?: Record<string, true> } | undefined {
		const file = this.cacheFilePath();
		if (!file) {
			return undefined;
		}
		try {
			const raw = fs.readFileSync(file, 'utf-8');
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') {
				return {
					scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
					contents: typeof parsed.contents === 'object' && parsed.contents ? parsed.contents : {},
					targets: typeof parsed.targets === 'object' && parsed.targets ? parsed.targets : {},
					closed: typeof parsed.closed === 'object' && parsed.closed ? parsed.closed : undefined
				};
			}
		} catch {
			// Sin caché en disco (primera vez) o corrupto: empezar de cero.
		}
		return undefined;
	}

	/** Escribe el caché completo a disco con debounce (250 ms) y en silencio. */
	private writeQueue: Promise<void> = Promise.resolve();
	private writeSeq = 0;

	private persist() {
		if (!this.context) {
			return;
		}
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
		}
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			const file = this.cacheFilePath();
			if (!file) {
				return;
			}
			// Instantánea en el momento de encolar y escritura ATÓMICA
			// (tmp + rename): dos escrituras solapadas se pisarían y dejarían un
			// JSON corrupto, que en el arranque se lee como "sin caché".
			const payload = JSON.stringify({
				scope: this.currentScope,
				contents: Object.fromEntries(this.contents),
				targets: Object.fromEntries(this.targets),
				closed: Object.fromEntries([...this.closedUris].map((key) => [key, true] as const))
			});
			this.writeQueue = this.writeQueue.then(() => writeFileAtomic(file, payload));
		}, 250);
	}

	public setContent(uri: vscode.Uri, content: string) {
		this.rememberTouched(uri.toString());
		this.contents.set(uri.toString(), content);
		this.persist();
		this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
	}

	/** Asocia el destino de compilación a una pestaña virtual (F6 sin diálogo). */
	public setTarget(uri: vscode.Uri, outputPath: string) {
		this.rememberTouched(uri.toString());
		this.targets.set(uri.toString(), outputPath);
		this.persist();
	}

	public getTarget(uri: vscode.Uri): string | undefined {
		return this.targets.get(uri.toString());
	}

	/**
	 * ¿Esta pestaña virtual tiene el código fuente en el caché?
	 *
	 * Un destino sin contenido (`main.scm` con target pero sin `contents`) es una
	 * pestaña MUERTA: el proveedor sirve un documento vacío, así que cualquier
	 * acción sobre ella compilaría una cadena vacía. Hay que distinguirla de una
	 * pestaña real cuyo script el usuario vació a propósito, porque solo el
	 * caché sabe si el texto se perdió o nunca existió.
	 */
	public hasContent(uri: vscode.Uri): boolean {
		return this.contents.has(uri.toString());
	}

	/** Texto cacheado de la pestaña, o `undefined` si nunca se registró. */
	public getContent(uri: vscode.Uri): string | undefined {
		return this.contents.get(uri.toString());
	}

	/**
	 * URIs de las pestañas virtuales reabribles al arrancar: solo las que tienen
	 * CÓDIGO. Una entrada con destino pero sin contenido se omite a propósito:
	 * reabrirla mostraría un buffer vacío sin fuente que compilar (la `main.scm`
	 * fantasma). El destino se conserva, así que si el usuario recupera el
	 * código en la pestaña, F6 vuelve a compilar al mismo sitio.
	 */
	public persistedUris(): vscode.Uri[] {
		return [...this.contents.keys()].map((key) => vscode.Uri.parse(key));
	}

	public isInitialized(): boolean {
		return this.initialized;
	}

	/** Entradas persistidas (contenido o destino). */
	public cachedCount(): number {
		return new Set([...this.contents.keys(), ...this.targets.keys()]).size;
	}

	/** Vacía el caché en memoria y lo reescribe en disco con el ámbito actual. */
	public clearCache(): number {
		const removed = this.cachedCount();
		this.contents.clear();
		this.targets.clear();
		this.closedUris.clear();
		this.persist();
		return removed;
	}

	/**
	 * Vacía el caché y cierra las tabs `sb4-tab` abiertas: si se dejaran, el
	 * workbench las restauraría vacías en el próximo arranque (el proveedor ya
	 * no tiene contenido). El cierre es sin robar foco y cada tab va en
	 * try/catch: una sucia que el usuario cancele no puede romper la purga.
	 */
	public async clearCacheAndCloseTabs(): Promise<number> {
		await this.closeOpenVirtualTabs();
		return this.clearCache();
	}

	/**
	 * Cambio de carpeta (juego o SB4): el caché pertenece a la carpeta anterior,
	 * así que se olvida.
	 */
	public async purgeForeignScope(): Promise<number> {
		this.currentScope = StorageDataManager.getInstance().folderScope();
		return this.clearCacheAndCloseTabs();
	}

	/**
	 * Entradas que no pertenecen a la carpeta vigente: destino fuera del ámbito
	 * o destino que ya no existe en disco (el binario se movió/borró: no hay
	 * ningún script activo al que recompilar).
	 */
	public async pruneForeignEntries(): Promise<number> {
		let removed = 0;
		for (const [key, target] of [...this.targets]) {
			if (isPathUnderScope(target, this.currentScope) && fs.existsSync(target)) {
				continue;
			}
			this.forget(key);
			removed++;
		}
		if (removed > 0) {
			this.persist();
		}
		return removed;
	}

	/**
	 * Reglas de sesión (ver `cache-session.ts`), que corren justo antes de
	 * reabrir, cuando el workbench ya restauró sus propias tabs:
	 *
	 * 0. sin NINGUNA evidencia de a qué proyecto pertenece (ni carpeta abierta
	 *    ni carpeta de juego/SB4 configurada) = no se restaura nada;
	 * 1. tab marcada como cerrada y **no** abierta (el workbench no la restauró
	 *    → el usuario la cerró de verdad) = olvidada;
	 * 2. tab marcada y **sí** abierta = el cierre fue el del apagado, la marca se
	 *    descarta y la entrada sobrevive;
	 * 3. destino fuera de la carpeta abierta = olvidada (no hay nada que
	 *    recuperar en un folder ajeno).
	 */
	public applySessionRules(): number {
		let removed = 0;
		let discarded = 0;
		if (workspaceRoots().length === 0 && !this.currentScope) {
			removed = this.forgetAll();
		} else {
			for (const key of [...this.closedUris]) {
				if (isTabOpen(key)) {
					this.closedUris.delete(key);
					discarded++;
					continue;
				}
				if (this.forget(key)) {
					removed++;
				}
			}
			for (const key of [...new Set([...this.contents.keys(), ...this.targets.keys()])]) {
				const target = this.targets.get(key);
				if (target && !belongsToWorkspace(target)) {
					this.forget(key);
					removed++;
				}
			}
		}
		// También hay que escribir cuando solo se descartaron marcas: si no, la
		// marca sobrevive en disco y el siguiente arranque volvería a aplicarla.
		if (removed > 0 || discarded > 0) {
			this.persist();
		}
		return removed;
	}

	private forgetAll(): number {
		let removed = 0;
		for (const key of [...new Set([...this.contents.keys(), ...this.targets.keys()])]) {
			if (this.forget(key)) {
				removed++;
			}
		}
		return removed;
	}

	private forget(key: string): boolean {
		this.closedUris.delete(key);
		// Sin cortocircuito: hay que quitar contenido Y destino, y avisar si
		// estaba alguna de las dos.
		const hadContent = this.contents.delete(key);
		const hadTarget = this.targets.delete(key);
		return hadContent || hadTarget;
	}

	/** Volver a usar una tab (compilar, guardar) cancela la marca de cierre. */
	private rememberTouched(key: string) {
		if (this.closedUris.delete(key)) {
			this.persist();
		}
	}

	/**
	 * Tab `sb4-tab` cerrada por el usuario. Si el contenido es el mismo que el
	 * cacheado, es decir "sin cambios": se marca para el próximo arranque y, si el
	 * usuario sigue trabajando, se olvida a los 4 s. Al cerrar la ventana se
	 * cierran todas las tabs, pero entonces el workbench las restaura y la marca
	 * se descarta: el caché sobrevive al apagado.
	 */
	private handleClosedTabs(closed: readonly vscode.Tab[]) {
		for (const tab of closed) {
			const uri = tabInputUri(tab);
			if (uri?.scheme !== SB4_VIRTUAL_SCHEME) {
				continue;
			}
			const key = uri.toString();
			if (!this.contents.has(key) && !this.targets.has(key)) {
				continue;
			}
			const text = openDocumentText(key);
			if (text !== undefined && text !== this.contents.get(key)) {
				continue;
			}
			this.closedUris.add(key);
			this.persist();
			scheduleHardDrop(key, () => {
				// Solo si sigue marcada: si el usuario la reabrió y editó, la
				// marca ya se quitó y su búfer no se toca.
				if (this.closedUris.has(key) && this.forget(key)) {
					this.persist();
				}
			});
		}
	}

	private async closeOpenVirtualTabs(): Promise<void> {
		const groups = vscode.window.tabGroups;
		if (!groups) {
			return;
		}
		for (const group of groups.all) {
			for (const tab of [...group.tabs]) {
				const input = tab.input as { uri?: vscode.Uri } | undefined;
				if (input?.uri?.scheme !== SB4_VIRTUAL_SCHEME) {
					continue;
				}
				try {
					await groups.close(tab, true);
				} catch {
					// Una tab que no se puede cerrar (sucia, cancelada) no
					// debe impedir purgar el resto.
				}
			}
		}
	}

	/**
	 * Restauración garantizada: VS Code solo reabre la tab `sb4-tab` si la
	 * conserva en su historia del workbench; este pase reabre desde el caché
	 * cualquier virtual persistida que no haya aparecido, reaplica idioma
	 * sannybuilder + coloreo y no roba foco.
	 *
	 * IMPORTANTE (crash): solo toca pestañas que NO están abiertas. Las que
	 * el workbench ya restauró se DEJAN como están: aplicarles aquí
	 * `setTextDocumentLanguage` mientras el workbench restaura/pinta la sesión
	 * crasheó el extension host (SIGABRT, code 134). Idempotente y con cada
	 * tab en try/catch (una irrecuperable no rompe las demás).
	 *
	 * Antes de reabrir, se purga lo que quedó sin destino válido (binario
	 * borrado o de otra carpeta) y se aplican las reglas de sesión (cerrada sin
	 * cambios = olvidada; carpeta ajena = olvidada): una tab virtual sin script
	 * al que recompilar es exactamente la `main.scm` fantasma que se colaba en
	 * cada carpeta.
	 */
	public async restoreOpenTabs(): Promise<void> {
		await this.pruneForeignEntries();
		this.applySessionRules();
		const open = new Set(vscode.workspace.textDocuments.map((doc) => doc.uri.toString()));
		for (const uri of this.persistedUris()) {
			const key = uri.toString();
			if (open.has(key)) {
				continue;
			}
			try {
				const document = await vscode.workspace.openTextDocument(uri);
				await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
				void vscode.languages.setTextDocumentLanguage(document, 'sannybuilder').then(() => {
					try {
						const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === key);
						if (editor) {
							SyntaxColoringProvider.getInstance().applyToEditor(editor);
						}
					} catch {
						// Nunca dejar que un fallo de coloreo se propague fuera.
					}
				}, () => { });
			} catch {
				// Una tab irrecuperable no debe romper la restauración de las demás.
			}
		}
	}

	private scheduleAutoRestore(context: vscode.ExtensionContext) {
		// IMPORTANTE (crash): NO correr el restore en los primeros ms del
		// arranque. A los ~200 ms el workbench todavía está restaurando su
		// sesión de editores, y abrir/tocar la tab virtual en ese momento
		// crasheó el extension host (SIGABRT, code 134). El pase corre tras
		// asentarse la restauración (~1 s), y las tabs que reabre son las que
		// YA no estaban en la sesión, así que nunca compite con el workbench.
		let restored = false;
		const run = () => {
			if (restored || !vscode.window.state.focused) {
				return;
			}
			restored = true;
			void this.restoreOpenTabs();
		};
		if (vscode.window.state.focused) {
			setTimeout(run, 1000);
		}
		const sub = vscode.window.onDidChangeWindowState((state) => {
			if (restored || !state.focused) {
				return;
			}
			setTimeout(run, 800);
		});
		context.subscriptions.push(sub);
	}

	// --- vscode.FileSystemProvider: esquema editable en memoria ---

	public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const content = this.contents.get(uri.toString());
		// Tolerante: durante la restauración de sesión no hay error por ausencia;
		// se sirve un archivo vacío para que VS Code no falle al resolver la tab.
		return {
			type: vscode.FileType.File,
			ctime: 0,
			mtime: 0,
			size: content === undefined ? 0 : Buffer.byteLength(content, 'utf-8')
		};
	}

	public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const content = this.contents.get(uri.toString());
		return Buffer.from(content === undefined ? '' : content, 'utf-8');
	}

	public async writeFile(uri: vscode.Uri, content: Uint8Array, _options: { create: boolean; overwrite: boolean }): Promise<void> {
		this.rememberTouched(uri.toString());
		this.contents.set(uri.toString(), Buffer.from(content).toString('utf-8'));
		this.persist();
		this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
	}

	public async readDirectory(_uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
		return [];
	}

	public createDirectory(_uri: vscode.Uri): void | Thenable<void> {
		throw vscode.FileSystemError.NoPermissions('Not supported');
	}

	public delete(_uri: vscode.Uri): void | Thenable<void> {
		throw vscode.FileSystemError.NoPermissions('Not supported');
	}

	public rename(_oldUri: vscode.Uri, _newUri: vscode.Uri): void | Thenable<void> {
		throw vscode.FileSystemError.NoPermissions('Not supported');
	}

	public watch(_uri: vscode.Uri, _options: { recursive: boolean; excludes: string[] }): vscode.Disposable {
		return new vscode.Disposable(() => { });
	}
}