import { normalizeScopePath, Singleton, StorageKey, writeFileAtomic } from '@utils';
import { LocaleManager } from '@i18n';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { StorageDataManager } from '../managers/storage-data-manager';
import { SyntaxColoringProvider, HighlightSegment } from '../providers/syntax/syntax-coloring-provider';
import { SyntaxColorManager, SyntaxColorStyle } from '../managers/syntax-color-manager';

export const BUBBLE_VIEW_TYPE = 'sb4-bubble-panel';

const BUBBLE_FILE = 'sb4-bubble.json';
const PERSIST_DEBOUNCE_MS = 300;
const GLOBAL_SCOPE = 'global';
const MAX_LINES = 2000;

interface BubbleEntry {
	lines: string[];
	updatedAt: number;
}

interface BubbleSnapshot {
	version: 2;
	scopes: Record<string, BubbleEntry>;
}

export class BubbleProvider extends Singleton {
	private readonly entries = new Map<string, BubbleEntry>();

	private context: vscode.ExtensionContext | undefined;
	private panel: vscode.WebviewPanel | undefined;
	private currentScope = GLOBAL_SCOPE;
	private persistTimer: NodeJS.Timeout | undefined;
	private writeQueue: Promise<void> = Promise.resolve();
	private initialized = false;
	private focusOnReady = false;

	public init(context: vscode.ExtensionContext) {
		this.context = context;
		this.loadFromDisk();
		this.currentScope = this.scopeKey();

		const unsubscribeLocale = LocaleManager.getInstance().onDidChange(() => {
			if (this.panel) {
				this.panel.title = this.title();
				this.postState(false);
			}
		});

		const themeDisposable = new vscode.Disposable(SyntaxColorManager.getInstance().onDidChange(() => {
			if (this.panel) {
				this.postStyles();
				this.postHighlights();
			}
		}));

		context.subscriptions.push(
			new vscode.Disposable(() => this.flushSync()),
			new vscode.Disposable(unsubscribeLocale),
			themeDisposable,
			vscode.commands.registerCommand('sb4.openBubble', () => this.open()),
			vscode.window.registerWebviewPanelSerializer(BUBBLE_VIEW_TYPE, {
				deserializeWebviewPanel: (panel, state) => this.deserialize(panel, state)
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshScope())
		);

		this.initialized = true;
	}

	public isInitialized(): boolean {
		return this.initialized;
	}

	public async open(): Promise<void> {
		this.refreshScope();
		if (this.panel) {
			this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Active);
			this.postStyles();
			this.postState(true);
			return;
		}
		this.focusOnReady = true;
		const panel = vscode.window.createWebviewPanel(
			BUBBLE_VIEW_TYPE,
			this.title(),
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true
			}
		);
		this.bindPanel(panel);
		this.render(panel);
	}

	public refreshScope(): void {
		if (!this.initialized) {
			return;
		}
		const next = this.scopeKey();
		if (next === this.currentScope) {
			return;
		}
		this.currentScope = next;
		if (this.panel) {
			this.panel.title = this.title();
		}
		this.postStyles();
		this.postState(false);
	}

	public async flush(): Promise<void> {
		this.flushPersistNow();
		await this.writeQueue;
	}

	public flushSync(): void {
		const file = this.cacheFilePath();
		if (!file) {
			return;
		}
		const payload = JSON.stringify({
			version: 2,
			scopes: Object.fromEntries(this.entries)
		} satisfies BubbleSnapshot);
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(tmp, payload, 'utf-8');
			fs.renameSync(tmp, file);
		} catch {
			try {
				fs.unlinkSync(tmp);
			} catch {
			}
		}
	}

	private async deserialize(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
		this.mergeWebviewState(state);
		this.bindPanel(panel);
		this.render(panel);
	}

	private mergeWebviewState(state: unknown): void {
		if (!state || typeof state !== 'object') {
			return;
		}
		const saved = state as { scope?: unknown; lines?: unknown; updatedAt?: unknown };
		if (typeof saved.scope !== 'string' || saved.scope.length === 0 || !Array.isArray(saved.lines)) {
			return;
		}
		const updatedAt = typeof saved.updatedAt === 'number' ? saved.updatedAt : 0;
		const current = this.entries.get(saved.scope);
		if (current && current.updatedAt > updatedAt) {
			return;
		}
		this.entries.set(saved.scope, {
			lines: this.sanitizeLines(saved.lines),
			updatedAt: Math.max(updatedAt, current?.updatedAt ?? 0)
		});
	}

	private bindPanel(panel: vscode.WebviewPanel): void {
		this.panel = panel;
		panel.title = this.title();
		const icon = this.context ? vscode.Uri.joinPath(this.context.extensionUri, 'images', 'language-icon-16.png') : undefined;
		if (icon) {
			panel.iconPath = { light: icon, dark: icon };
		}
		panel.onDidDispose(() => {
			if (this.panel === panel) {
				this.panel = undefined;
			}
			this.flushPersistNow();
		});
		panel.webview.onDidReceiveMessage((message) => this.onMessage(message));
	}

	private render(panel: vscode.WebviewPanel): void {
		const html = this.html(panel.webview);
		if (html) {
			panel.webview.html = html;
		}
	}

	private onMessage(message: unknown): void {
		if (!message || typeof message !== 'object') {
			return;
		}
		const data = message as { type?: unknown; scope?: unknown; lines?: unknown; updatedAt?: unknown };
		if (data.type === 'ready') {
			try {
				this.postStyles();
			} catch {
			}
			this.postState(this.takeFocus());
			return;
		}
		if (data.type === 'copy') {
			const text = (data as { text?: unknown }).text;
			if (typeof text === 'string' && text.length > 0) {
				void vscode.env.clipboard.writeText(text);
			}
			return;
		}
		if (data.type === 'update' && data.scope === this.currentScope && Array.isArray(data.lines)) {
			const updatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : Date.now();
			this.setLines(this.currentScope, this.sanitizeLines(data.lines), updatedAt);
			this.schedulePersist();
			this.postHighlights();
		}
	}

	private postState(focus: boolean): void {
		const panel = this.panel;
		if (!panel) {
			return;
		}
		const lines = this.linesFor(this.currentScope);
		void panel.webview.postMessage({
			type: 'state',
			scope: this.currentScope,
			lines,
			highlights: this.computeHighlights(lines),
			texts: {
				placeholder: this.t('bubble.placeholder'),
				remove: this.t('bubble.remove'),
				cut: this.t('bubble.cut'),
				drag: this.t('bubble.drag')
			},
			focus
		});
	}

	private postStyles(): void {
		const panel = this.panel;
		if (!panel) {
			return;
		}
		const colorManager = SyntaxColorManager.getInstance();
		const styles: Record<string, SyntaxColorStyle> = {};
		for (const category of colorManager.getCategories()) {
			styles[category] = colorManager.getStyle(category);
		}
		void panel.webview.postMessage({
			type: 'styles',
			styles
		});
	}

	private postHighlights(): void {
		const panel = this.panel;
		if (!panel) {
			return;
		}
		const lines = this.linesFor(this.currentScope);
		void panel.webview.postMessage({
			type: 'highlights',
			scope: this.currentScope,
			lines,
			highlights: this.computeHighlights(lines)
		});
	}

	private computeHighlights(lines: string[]): HighlightSegment[][] {
		try {
			const provider = SyntaxColoringProvider.getInstance();
			if (!provider.isInitialized()) {
				return lines.map(() => []);
			}
			return provider.highlightLines(lines);
		} catch {
			return lines.map(() => []);
		}
	}

	private takeFocus(): boolean {
		const focus = this.focusOnReady;
		this.focusOnReady = false;
		return focus;
	}

	private title(): string {
		const title = this.t('bubble.title');
		const storage = StorageDataManager.getInstance();
		const source = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
			|| storage.get<string>(StorageKey.GameFolderPath)
			|| storage.get<string>(StorageKey.Sb4FolderPath);
		if (!source) {
			return title;
		}
		const base = path.basename(path.normalize(source));
		return base ? `${title} — ${base}` : title;
	}

	private t(key: string): string {
		return LocaleManager.getInstance().t(key);
	}

	private scopeKey(): string {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const configured = StorageDataManager.getInstance().folderScope();
		return normalizeScopePath(root) || configured || GLOBAL_SCOPE;
	}

	private linesFor(scope: string): string[] {
		return this.entries.get(scope)?.lines ?? [];
	}

	private setLines(scope: string, lines: string[], updatedAt: number): void {
		this.entries.set(scope, { lines, updatedAt });
	}

	private sanitizeLines(input: unknown): string[] {
		if (!Array.isArray(input)) {
			return [];
		}
		const lines: string[] = [];
		for (const value of input) {
			if (typeof value === 'string') {
				lines.push(value.replace(/[\r\n]+/g, ' '));
			}
		}
		while (lines.length > 0 && lines[lines.length - 1] === '') {
			lines.pop();
		}
		return lines.slice(0, MAX_LINES);
	}

	private schedulePersist(): void {
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
		}
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			this.flushPersistNow();
		}, PERSIST_DEBOUNCE_MS);
	}

	private flushPersistNow(): void {
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
			this.persistTimer = undefined;
		}
		const file = this.cacheFilePath();
		if (!file) {
			return;
		}
		const payload = JSON.stringify({
			version: 2,
			scopes: Object.fromEntries(this.entries)
		} satisfies BubbleSnapshot);
		this.writeQueue = this.writeQueue.then(() => writeFileAtomic(file, payload));
	}

	private cacheFilePath(): string | undefined {
		return this.context ? path.join(this.context.globalStorageUri.fsPath, BUBBLE_FILE) : undefined;
	}

	private loadFromDisk(): void {
		const file = this.cacheFilePath();
		if (!file) {
			return;
		}
		try {
			const raw = fs.readFileSync(file, 'utf-8');
			const parsed = JSON.parse(raw) as { scopes?: Record<string, unknown> };
			const scopes = parsed?.scopes;
			if (!scopes || typeof scopes !== 'object') {
				return;
			}
			for (const [scope, value] of Object.entries(scopes)) {
				if (!value || typeof value !== 'object') {
					continue;
				}
				const entry = value as { lines?: unknown; content?: unknown; updatedAt?: unknown };
				let lines: string[] = [];
				if (Array.isArray(entry.lines)) {
					lines = this.sanitizeLines(entry.lines);
				} else if (typeof entry.content === 'string') {
					lines = this.sanitizeLines(entry.content.split(/\r?\n/));
				} else {
					continue;
				}
				this.entries.set(scope, { lines, updatedAt: Number(entry.updatedAt) || 0 });
			}
		} catch {
		}
	}

	private html(webview: vscode.Webview): string {
		const context = this.context;
		if (!context) {
			return '';
		}
		const base = vscode.Uri.joinPath(context.extensionUri, 'src', 'views', 'bubble');
		const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'styles.css')).toString();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'script.js')).toString();
		const bootText = this.escapeHtml(this.t('bubble.placeholder'));
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
</head>
<body>
<div id="bubble-boot">${bootText}</div>
<div id="list" role="list"></div>
<script src="${scriptUri}"></script>
</body>
</html>`;
	}

	private escapeHtml(value: string): string {
		return value
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;');
	}
}
