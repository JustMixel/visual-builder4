import { Singleton, isForeignScope, isPathUnderScope, writeFileAtomic } from '@utils';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as iconv from 'iconv-lite';
import * as path from 'path';
import * as vscode from 'vscode';
import { StorageDataManager } from '../managers/storage-data-manager';
import { SyntaxColoringProvider } from '../providers/syntax/syntax-coloring-provider';
import { belongsToWorkspace, isTabOpen, openDocumentText, scheduleHardDrop, tabInputUri, workspaceRoots } from './cache-session';

export const SB4_AUTOSAVE_SCHEME = 'sb4-recent';

const AUTOSAVE_FILE = 'sb4-recent-autosave.json';
const AUTOSAVE_LANGUAGES = new Set(['sannybuilder', 'sannybuilder-fxt']);
const SNAPSHOT_DEBOUNCE_MS = 400;
const PERSIST_DEBOUNCE_MS = 500;
const MAX_ALL_ENTRIES = 20;

interface AutosaveEntry {
	fsPath: string;
	content: string;
	updatedAt: number;
}

interface AutosaveSnapshot {
	scope?: string;
	entries: Record<string, AutosaveEntry>;
	closed?: Record<string, true>;
}

export class RecentFileAutosave extends Singleton implements vscode.FileSystemProvider {
	private readonly entries = new Map<string, AutosaveEntry>();
	private readonly contents = new Map<string, string>();
	private readonly onDidChangeFileEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();

	private context: vscode.ExtensionContext | undefined;
	private snapshotTimer: NodeJS.Timeout | undefined;
	private persistTimer: NodeJS.Timeout | undefined;
	private pendingSnapshotUri: vscode.Uri | undefined;
	private currentScope = '';
	private initialized = false;
	/** Archivos cuya tab se cerró sin cambios: se olvidan en el próximo arranque. */
	private readonly closedKeys = new Set<string>();

	public readonly onDidChangeFile = this.onDidChangeFileEmitter.event;

	public init(context: vscode.ExtensionContext) {
		this.context = context;
		this.currentScope = StorageDataManager.getInstance().folderScope();

		const disk = this.loadFromDisk();
		// El caché es global (globalStorage): si se guardó bajo otro ámbito de
		// carpeta, sus archivos son de otro proyecto y no se deben reabrir.
		if (disk && !isForeignScope(disk.scope, this.currentScope)) {
			for (const entry of Object.values(disk.entries)) {
				if (entry && typeof entry.content === 'string' && entry.fsPath) {
					this.entries.set(this.keyOf(entry.fsPath), entry);
					this.contents.set(this.virtualUriFor(entry.fsPath).toString(), entry.content);
				}
			}
			for (const key of Object.keys(disk.closed ?? {})) {
				this.closedKeys.add(key);
			}
		} else if (disk) {
			this.flushPersistNow();
		}

		context.subscriptions.push(
			this.onDidChangeFileEmitter,
			vscode.workspace.onDidChangeTextDocument((event) => this.handleChange(event)),
			vscode.workspace.registerFileSystemProvider(SB4_AUTOSAVE_SCHEME, this, {
				isCaseSensitive: true,
				isReadonly: false
			}),
			vscode.window.tabGroups?.onDidChangeTabs((event) => this.handleClosedTabs(event.closed))
		);

		this.initialized = true;
		void this.runSweep().then(() => this.scheduleAutoRestore(context));
	}

	/**
	 * Cambio de carpeta (juego o SB4): se olvidan las entradas cacheadas de la
	 * carpeta anterior. Solo se borra caché: las pestañas `sb4-recent` abiertas
	 * las cierra el usuario (guardar ahí sí es una acción suya sobre el archivo
	 * real).
	 */
	public purgeForeignScope(): number {
		this.currentScope = StorageDataManager.getInstance().folderScope();
		if (!this.currentScope) {
			return 0;
		}
		let removed = 0;
		for (const [key, entry] of [...this.entries]) {
			if (isPathUnderScope(entry.fsPath, this.currentScope)) {
				continue;
			}
			this.forget(key);
			removed++;
		}
		if (removed > 0) {
			this.flushPersistNow();
		}
		return removed;
	}

	public isInitialized(): boolean {
		return this.initialized;
	}

	/**
	 * Reglas de sesión (ver `cache-session.ts`), antes de reabrir nada:
	 * 0. sin carpeta abierta **ni** carpeta de juego/SB4 configurada = no hay
	 *    ninguna evidencia de a qué proyecto pertenecen los archivos: no se
	 *    reabre nada (ventana vacía, p. ej. el host de desarrollo de F5);
	 * 1. entrada marcada como cerrada y **no** abierta (el workbench no la
	 *    restauró → el usuario la cerró de verdad) = olvidada;
	 * 2. marcada y **sí** abierta = el cierre fue el del apagado: la marca se
	 *    descarta y la entrada sobrevive;
	 * 3. archivo fuera de la carpeta abierta = olvidado.
	 */
	public applySessionRules(): number {
		let removed = 0;
		let discarded = 0;
		if (workspaceRoots().length === 0 && !this.currentScope) {
			for (const key of [...this.entries.keys()]) {
				if (this.forget(key)) {
					removed++;
				}
			}
		} else {
			for (const key of [...this.closedKeys]) {
				const entry = this.entries.get(key);
				if (!entry) {
					this.closedKeys.delete(key);
					discarded++;
					continue;
				}
				if (isTabOpen(this.virtualUriFor(entry.fsPath).toString())) {
					// El workbench la restauró: el cierre fue el del apagado, no del usuario.
					this.closedKeys.delete(key);
					discarded++;
					continue;
				}
				if (this.forget(key)) {
					removed++;
				}
			}
			for (const [key, entry] of [...this.entries]) {
				if (!belongsToWorkspace(entry.fsPath)) {
					this.forget(key);
					removed++;
				}
			}
		}
		// También hay que escribir cuando solo se descartaron marcas: si no, la
		// marca sobrevive en disco y el siguiente arranque volvería a aplicarla.
		if (removed > 0 || discarded > 0) {
			this.flushPersistNow();
		}
		return removed;
	}

	private forget(key: string): boolean {
		const entry = this.entries.get(key);
		this.closedKeys.delete(key);
		const had = this.entries.delete(key);
		if (entry) {
			this.contents.delete(this.virtualUriFor(entry.fsPath).toString());
		}
		return had;
	}

	/** Volver a usar el archivo (editarlo o guardarlo) cancela la marca. */
	private rememberTouched(key: string) {
		if (this.closedKeys.delete(key)) {
			this.flushPersistNow();
		}
	}

	/**
	 * Tab `sb4-recent` cerrada por el usuario: si el texto es el mismo que el
	 * cacheado ("sin cambios"), se marca para el próximo arranque y, si sigue
	 * trabajando, se olvida a los 4 s. Al cerrar VS Code se cierran todas, pero el
	 * workbench las restaura y la marca se descarta.
	 */
	private handleClosedTabs(closed: readonly vscode.Tab[]) {
		for (const tab of closed) {
			const uri = tabInputUri(tab);
			if (uri?.scheme !== SB4_AUTOSAVE_SCHEME) {
				continue;
			}
			const fsPath = this.realFsPathOf(uri);
			if (!fsPath) {
				continue;
			}
			const key = this.keyOf(fsPath);
			const entry = this.entries.get(key);
			if (!entry) {
				continue;
			}
			const text = openDocumentText(uri.toString());
			if (text !== undefined && text !== entry.content) {
				continue;
			}
			this.closedKeys.add(key);
			this.schedulePersist();
			scheduleHardDrop(key, () => {
				// Solo si sigue marcada: si el usuario reabrió el archivo, su
				// marca ya se quitó y no se toca.
				if (this.closedKeys.has(key) && this.forget(key)) {
					this.flushPersistNow();
				}
			});
		}
	}

	/**
	 * Limpieza automática al arrancar: descarta entradas cuyo archivo real ya no
	 * existe en disco, o que superan el límite de edad configurado (0 = sin tope).
	 */
	public async runSweep(): Promise<number> {
		if (!this.isEnabled() || this.entries.size === 0) {
			return 0;
		}
		const ttl = this.getMaxAgeDays() > 0 ? this.getMaxAgeDays() * 86400000 : Number.POSITIVE_INFINITY;
		const now = Date.now();
		let removed = 0;
		for (const [key, entry] of [...this.entries]) {
			const expired = now - entry.updatedAt > ttl;
			const foreign = !isPathUnderScope(entry.fsPath, this.currentScope);
			let gone = foreign;
			if (!expired && !gone) {
				try {
					await fsp.access(entry.fsPath);
				} catch {
					gone = true;
				}
			}
			if (expired || gone) {
				this.forget(key);
				removed++;
			}
		}
		if (removed > 0) {
			this.flushPersistNow();
		}
		return removed;
	}

	private isEnabled(): boolean {
		return vscode.workspace.getConfiguration('sb4').get<boolean>('autosave.enabled', true);
	}

	private getMode(): 'recent' | 'all' {
		return vscode.workspace.getConfiguration('sb4').get<'recent' | 'all'>('autosave.mode', 'recent');
	}

	private getMaxAgeDays(): number {
		const days = vscode.workspace.getConfiguration('sb4').get<number>('autosave.maxAgeDays', 7);
		return Number.isFinite(days) && days >= 0 ? Math.floor(days) : 7;
	}

	private keyOf(fsPath: string): string {
		const normalized = path.normalize(fsPath);
		return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
	}

	private virtualUriFor(realFsPath: string): vscode.Uri {
		const p = '/' + realFsPath.split(/[\\/]+/).join('/');
		return vscode.Uri.parse(`${SB4_AUTOSAVE_SCHEME}:${p}`);
	}

	private realFsPathOf(uri: vscode.Uri): string | undefined {
		const p = uri.path.replace(/^\//, '');
		if (!p) {
			return undefined;
		}
		return process.platform === 'win32' ? p.replace(/\//g, '\\') : '/' + p;
	}

	private handleChange(event: vscode.TextDocumentChangeEvent) {
		if (!this.isEnabled()) {
			return;
		}
		const doc = event.document;
		if (doc.uri.scheme !== 'file' || doc.isUntitled || !AUTOSAVE_LANGUAGES.has(doc.languageId)) {
			return;
		}
		this.pendingSnapshotUri = doc.uri;
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotTimer = setTimeout(() => this.flushSnapshot(), SNAPSHOT_DEBOUNCE_MS);
	}

	private store(entry: AutosaveEntry) {
		const key = this.keyOf(entry.fsPath);
		const virtualKey = this.virtualUriFor(entry.fsPath).toString();
		if (this.getMode() === 'recent') {
			for (const k of [...this.entries.keys()]) {
				if (k !== key) {
					this.forget(k);
				}
			}
		}
		this.rememberTouched(key);
		this.entries.set(key, entry);
		this.contents.set(virtualKey, entry.content);
		if (this.getMode() === 'all' && this.entries.size > MAX_ALL_ENTRIES) {
			const sorted = [...this.entries.values()].sort((a, b) => b.updatedAt - a.updatedAt);
			for (const old of sorted.slice(MAX_ALL_ENTRIES)) {
				this.forget(this.keyOf(old.fsPath));
			}
		}
	}

	private flushSnapshot() {
		this.snapshotTimer = undefined;
		const uri = this.pendingSnapshotUri;
		this.pendingSnapshotUri = undefined;
		if (!uri || !this.isEnabled()) {
			return;
		}
		const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
		if (!doc) {
			return;
		}
		this.store({ fsPath: uri.fsPath, content: doc.getText(), updatedAt: Date.now() });
		this.schedulePersist();
	}

	private schedulePersist() {
		if (this.persistTimer) {
			return;
		}
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			this.flushPersistNow();
		}, PERSIST_DEBOUNCE_MS);
	}

	private writeQueue: Promise<void> = Promise.resolve();

	private flushPersistNow() {
		const file = this.cacheFilePath();
		if (!file) {
			return;
		}
		// Instantánea ya serializada y escritura atómica: dos escrituras
		// solapadas producirían un JSON corrupto.
		const payload = JSON.stringify({
			scope: this.currentScope,
			entries: Object.fromEntries(this.entries),
			closed: Object.fromEntries([...this.closedKeys].map((key) => [key, true] as const))
		} satisfies AutosaveSnapshot);
		this.writeQueue = this.writeQueue.then(() => writeFileAtomic(file, payload));
	}

	private cacheFilePath(): string | undefined {
		return this.context ? path.join(this.context.globalStorageUri.fsPath, AUTOSAVE_FILE) : undefined;
	}

	private loadFromDisk(): AutosaveSnapshot | undefined {
		const file = this.cacheFilePath();
		if (!file) {
			return undefined;
		}
		try {
			const raw = fs.readFileSync(file, 'utf-8');
			const parsed = JSON.parse(raw) as AutosaveSnapshot;
			if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
				return parsed;
			}
		} catch {
		}
		return undefined;
	}

	public async clearCache(): Promise<void> {
		this.entries.clear();
		this.contents.clear();
		this.closedKeys.clear();
		this.flushPersistNow();
	}

	public getSnapshotInfo(): { count: number; lastFile: string | undefined; lastUpdatedAt: number } {
		let lastFile: string | undefined;
		let lastUpdatedAt = 0;
		for (const entry of this.entries.values()) {
			if (entry.updatedAt > lastUpdatedAt) {
				lastUpdatedAt = entry.updatedAt;
				lastFile = entry.fsPath;
			}
		}
		return { count: this.entries.size, lastFile, lastUpdatedAt };
	}

	/**
	 * Antes de reabrir se aplican las reglas de sesión (cerrada sin cambios =
	 * olvidada; archivo fuera de la carpeta abierta = olvidado), de modo que un
	 * archivo de otra carpeta o una tab que el usuario descartó no reaparezcan.
	 */
	public async restoreTabs(): Promise<void> {
		this.applySessionRules();
		const open = new Set(vscode.workspace.textDocuments.map((doc) => doc.uri.toString()));
		for (const entry of this.entries.values()) {
			const realUri = vscode.Uri.file(entry.fsPath);
			const virtualUri = this.virtualUriFor(entry.fsPath);
			const virtualKey = virtualUri.toString();
			if (open.has(realUri.toString()) || open.has(virtualKey)) {
				continue;
			}
			const onDisk = this.readDiskText(entry.fsPath);
			if (onDisk !== undefined && onDisk === entry.content) {
				continue;
			}
			try {
				const document = await vscode.workspace.openTextDocument(virtualUri);
				await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
				const language = entry.fsPath.toLowerCase().endsWith('.fxt') ? 'sannybuilder-fxt' : 'sannybuilder';
				void vscode.languages.setTextDocumentLanguage(document, language).then(() => {
					try {
						const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === virtualKey);
						if (editor) {
							SyntaxColoringProvider.getInstance().applyToEditor(editor);
						}
					} catch {
					}
				}, () => { });
			} catch {
			}
		}
	}

	private scheduleAutoRestore(context: vscode.ExtensionContext) {
		let restored = false;
		const run = () => {
			if (restored || !vscode.window.state.focused) {
				return;
			}
			restored = true;
			void this.restoreTabs();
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

	private readDiskText(fsPath: string): string | undefined {
		try {
			return iconv.decode(fs.readFileSync(fsPath), 'cp1252');
		} catch {
			return undefined;
		}
	}

	private encodeDiskText(text: string): Buffer {
		const ansi = iconv.encode(text, 'cp1252');
		return iconv.decode(ansi, 'cp1252') === text ? ansi : Buffer.from(text, 'utf-8');
	}

	public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const content = this.contents.get(uri.toString());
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
		const text = Buffer.from(content).toString('utf-8');
		const realFsPath = this.realFsPathOf(uri);
		if (realFsPath) {
			this.rememberTouched(this.keyOf(realFsPath));
		}
		this.contents.set(uri.toString(), text);
		if (realFsPath) {
			this.store({ fsPath: realFsPath, content: text, updatedAt: Date.now() });
			try {
				await fsp.mkdir(path.dirname(realFsPath), { recursive: true });
				await fsp.writeFile(realFsPath, this.encodeDiskText(text));
			} catch {
			}
		}
		this.schedulePersist();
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