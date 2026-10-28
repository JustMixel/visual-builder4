import { normalizeScopePath, Singleton, StorageKey, writeFileAtomic } from '@utils';
import { LocaleManager } from '@i18n';
import { randomBytes } from 'crypto';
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
		panel.webview.html = this.html();
	}

	private onMessage(message: unknown): void {
		if (!message || typeof message !== 'object') {
			return;
		}
		const data = message as { type?: unknown; scope?: unknown; lines?: unknown; updatedAt?: unknown };
		if (data.type === 'ready') {
			this.postStyles();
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
				remove: this.t('bubble.remove')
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
		const provider = SyntaxColoringProvider.getInstance();
		if (!provider.isInitialized()) {
			return lines.map(() => []);
		}
		try {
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

	private html(): string {
		const nonce = randomBytes(16).toString('base64');
		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
html, body {
	height: 100%;
}
body {
	margin: 0;
	padding: 8px 0;
	background: var(--vscode-editor-background);
	color: var(--vscode-editor-foreground);
	font-family: var(--vscode-editor-font-family, monospace);
	font-size: var(--vscode-editor-font-size, 13px);
	overflow: auto;
}
#list {
	display: flex;
	flex-direction: column;
	min-height: 100%;
}
.row {
	display: flex;
	align-items: center;
	min-height: 28px;
	padding: 0 10px 0 18px;
	border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
}
.row:first-child {
	border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
}
.row.focused {
	background: var(--vscode-editor-lineHighlightBackground, rgba(128, 128, 128, 0.08));
}
.editor-wrap {
	position: relative;
	flex: 1;
	min-width: 0;
	height: 28px;
	overflow: hidden;
}
.highlight {
	position: absolute;
	inset: 0;
	overflow: hidden;
	white-space: pre;
	pointer-events: none;
	color: inherit;
	font: inherit;
	line-height: 28px;
}
.highlight .plainText {
	color: var(--vscode-editor-foreground);
}
.highlight .comments { color: #6A9955; }
.highlight .labels { color: #DCDCAA; }
.highlight .variables { color: #9CDCFE; }
.highlight .keywords { color: #C586C0; }
.highlight .keywordsIf { color: #569CD6; }
.highlight .keywordsSwitch { color: #C586C0; }
.highlight .keywordsLoop { color: #C586C0; }
.highlight .keywordsBoolean { color: #569CD6; }
.highlight .numbers { color: #B5CEA8; }
.highlight .strings { color: #CE9178; }
.highlight .models { color: #4EC9B0; }
.highlight .classes { color: #4AAE98; }
.highlight .commands { color: #DBDCAC; }
.highlight .opcodes { color: #DCDCAA; }
.highlight .directives { color: #FFFF00; }
.highlight .constants { color: #4FC1FF; }
.highlight .enums { color: #B8D7A3; }
.highlight .symbols { color: #D4D4D4; }
.row input {
	position: relative;
	width: 100%;
	height: 100%;
	box-sizing: border-box;
	padding: 0;
	border: 0;
	outline: 0;
	background: transparent;
	color: transparent;
	caret-color: var(--vscode-editorCursor-foreground);
	font: inherit;
	line-height: 28px;
	text-shadow: none;
}
.row input::selection {
	background: color-mix(in srgb, var(--vscode-editor-selectionBackground, #264F78) 55%, transparent);
}
.row input::placeholder {
	color: var(--vscode-descriptionForeground);
	font-style: italic;
	-webkit-text-fill-color: var(--vscode-descriptionForeground);
}
.remove {
	visibility: hidden;
	padding: 0 4px;
	border: 0;
	background: transparent;
	color: var(--vscode-descriptionForeground);
	font: inherit;
	cursor: pointer;
}
.row:hover .remove, .row.focused .remove {
	visibility: visible;
}
.row.placeholder .remove {
	display: none;
}
.remove:hover {
	color: var(--vscode-errorForeground);
}
</style>
</head>
<body>
<div id="list" role="list"></div>
<script nonce="${nonce}">
(function () {
	const vscode = acquireVsCodeApi();
	const list = document.getElementById('list');
	let lines = [''];
	let scope = '';
	let texts = { placeholder: '', remove: '' };
	let styles = {};
	let highlights = [];

	function styleText(style) {
		if (!style) {
			return '';
		}
		let text = '';
		if (style.color) {
			text += 'color:' + style.color + ';';
		}
		if (style.bold) {
			text += 'font-weight:bold;';
		}
		if (style.italic) {
			text += 'font-style:italic;';
		}
		if (style.underline && style.strikethrough) {
			text += 'text-decoration:underline line-through;';
		} else if (style.underline) {
			text += 'text-decoration:underline;';
		} else if (style.strikethrough) {
			text += 'text-decoration:line-through;';
		}
		return text;
	}

	function applyStyles() {
		if (!styles || Object.keys(styles).length === 0) {
			return;
		}
		let styleEl = document.getElementById('bubble-styles');
		if (!styleEl) {
			styleEl = document.createElement('style');
			styleEl.id = 'bubble-styles';
			document.head.appendChild(styleEl);
		}
		let css = '';
		for (const category in styles) {
			if (!Object.prototype.hasOwnProperty.call(styles, category)) {
				continue;
			}
			const s = styleText(styles[category]);
			if (s) {
				css += '.highlight .' + category + ' {' + s + '}' + String.fromCharCode(10);
			}
		}
		styleEl.textContent = css;
	}

	function renderHighlights() {
		const rows = list.querySelectorAll('.row');
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			const wrap = row.querySelector('.editor-wrap');
			if (!wrap) {
				continue;
			}
			const hl = wrap.querySelector('.highlight');
			const input = wrap.querySelector('input');
			if (!hl) {
				continue;
			}
			const segs = highlights[i] || [];
			if (segs.length === 0) {
				hl.textContent = lines[i] || '';
			} else {
				hl.innerHTML = '';
				for (let s = 0; s < segs.length; s++) {
					const seg = segs[s];
					const text = typeof seg.text === 'string' ? seg.text : '';
					if (text.length === 0) {
						continue;
					}
					if (!seg.category || seg.category === 'plainText') {
						const span = document.createElement('span');
						span.className = 'plainText';
						span.textContent = text;
						hl.appendChild(span);
						continue;
					}
					const span = document.createElement('span');
					span.className = seg.category;
					span.textContent = text;
					hl.appendChild(span);
				}
			}
			if (input) {
				hl.scrollLeft = input.scrollLeft;
			}
		}
	}

	function dataLines() {
		const out = lines.slice();
		while (out.length > 0 && out[out.length - 1] === '') {
			out.pop();
		}
		return out;
	}

	function persist() {
		const data = dataLines();
		const updatedAt = Date.now();
		vscode.postMessage({ type: 'update', scope: scope, lines: data, updatedAt: updatedAt });
		try {
			vscode.setState({ scope: scope, lines: data, updatedAt: updatedAt });
		} catch (e) {}
	}

	function ensureTrailingEmpty() {
		if (lines.length === 0 || lines[lines.length - 1] !== '') {
			lines.push('');
		}
	}

	function syncScroll(input) {
		const row = input.parentNode ? input.parentNode.parentNode : null;
		if (!row) {
			return;
		}
		const hl = row.querySelector('.highlight');
		if (hl) {
			hl.scrollLeft = input.scrollLeft;
		}
	}

	function focusRow(index) {
		const inputs = list.querySelectorAll('input');
		if (inputs.length === 0) {
			return;
		}
		const target = inputs[Math.max(0, Math.min(index, inputs.length - 1))];
		target.focus();
		const end = target.value.length;
		try {
			target.setSelectionRange(end, end);
		} catch (error) {
		}
	}

	function makeRow(value, index) {
		const row = document.createElement('div');
		row.className = 'row';
		if (index === lines.length - 1 && value === '') {
			row.classList.add('placeholder');
		}
		row.setAttribute('role', 'listitem');

		const wrap = document.createElement('div');
		wrap.className = 'editor-wrap';

		const highlight = document.createElement('div');
		highlight.className = 'highlight';
		wrap.appendChild(highlight);

		const input = document.createElement('input');
		input.type = 'text';
		input.spellcheck = false;
		input.setAttribute('autocomplete', 'off');
		input.value = value;
		input.placeholder = texts.placeholder;
		wrap.appendChild(input);

		row.appendChild(wrap);

		const remove = document.createElement('button');
		remove.type = 'button';
		remove.className = 'remove';
		remove.textContent = String.fromCharCode(215);
		remove.title = texts.remove;
		remove.setAttribute('aria-label', texts.remove);
		row.appendChild(remove);

		row.addEventListener('mousedown', function (event) {
			if (event.target === row) {
				event.preventDefault();
				input.focus();
			}
		});

		input.addEventListener('input', function () {
			lines[index] = input.value;
			highlights[index] = [];
			if (index === lines.length - 1) {
				if (input.value !== '') {
					row.classList.remove('placeholder');
					lines.push('');
					list.appendChild(makeRow('', lines.length - 1));
				} else {
					row.classList.add('placeholder');
				}
			}
			renderHighlights();
			persist();
		});

		input.addEventListener('scroll', function () {
			syncScroll(input);
		});

		input.addEventListener('keydown', function (event) {
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
				const key = event.key.toLowerCase();
				const hasSelection = typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number' && input.selectionStart !== input.selectionEnd;
				if (!hasSelection && input.value !== '' && (key === 'c' || key === 'x')) {
					event.preventDefault();
					vscode.postMessage({ type: 'copy', text: input.value });
					if (key === 'x') {
						removeAt(index, index);
					}
					return;
				}
				if (key === '/') {
					event.preventDefault();
					const current = input.value;
					const trimmed = current.replace(/^\s+/, '');
					const leading = current.slice(0, current.length - trimmed.length);
					if (trimmed.startsWith('//')) {
						const uncommented = trimmed.replace(/^\/\//, '').replace(/^\s+/, '');
						input.value = leading + uncommented;
					} else if (trimmed.length === 0) {
						input.value = leading + '// ';
					} else {
						input.value = leading + '// ' + trimmed;
					}
					lines[index] = input.value;
					highlights[index] = [];
					renderHighlights();
					persist();
					return;
				}
			}
			if (event.key === 'Enter') {
				event.preventDefault();
				if (index < lines.length - 1) {
					focusRow(index + 1);
				} else if (input.value !== '') {
					row.classList.remove('placeholder');
					lines.push('');
					list.appendChild(makeRow('', lines.length - 1));
					renderHighlights();
					focusRow(index + 1);
					persist();
				}
				return;
			}
			if (event.key === 'Backspace' && input.value === '' && index > 0) {
				event.preventDefault();
				removeAt(index, index - 1);
			}
		});

		input.addEventListener('paste', function (event) {
			const clipboard = event.clipboardData || window.clipboardData;
			if (!clipboard) {
				return;
			}
			const text = clipboard.getData('text');
			if (!text) {
				return;
			}
			const cr = String.fromCharCode(13);
			const lf = String.fromCharCode(10);
			const splitLines = function (value) {
				return value.split(cr + lf).join(lf).split(cr).join(lf).split(lf);
			};
			if (splitLines(text).length <= 1) {
				return;
			}
			event.preventDefault();
			const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
			const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
			const combined = input.value.slice(0, start) + text + input.value.slice(end);
			const inserted = splitLines(combined);
			while (inserted.length > 1 && inserted[inserted.length - 1] === '') {
				inserted.pop();
			}
			lines.splice.apply(lines, [index, 1].concat(inserted));
			ensureTrailingEmpty();
			highlights = [];
			render(index + inserted.length - 1);
			persist();
		});

		input.addEventListener('focus', function () {
			row.classList.add('focused');
		});

		input.addEventListener('blur', function () {
			row.classList.remove('focused');
		});

		remove.addEventListener('mousedown', function (event) {
			event.preventDefault();
			event.stopPropagation();
			removeAt(index, index);
		});

		return row;
	}

	function render(focusIndex) {
		list.innerHTML = '';
		if (lines.length === 0) {
			lines = [''];
		}
		for (let i = 0; i < lines.length; i++) {
			list.appendChild(makeRow(lines[i], i));
		}
		applyStyles();
		renderHighlights();
		if (typeof focusIndex === 'number' && focusIndex >= 0) {
			focusRow(focusIndex);
		}
	}

	function removeAt(index, focusIndex) {
		highlights = [];
		if (lines.length <= 1) {
			lines = [''];
			render(0);
			persist();
			return;
		}
		lines.splice(index, 1);
		ensureTrailingEmpty();
		const target = typeof focusIndex === 'number' ? focusIndex : index - 1;
		render(Math.max(0, Math.min(target, lines.length - 1)));
		persist();
	}

	window.addEventListener('message', function (event) {
		const message = event.data;
		if (!message || typeof message !== 'object') {
			return;
		}
		if (message.type === 'styles') {
			styles = message.styles || {};
			applyStyles();
			return;
		}
		if (message.type === 'highlights') {
			if (typeof message.scope === 'string' && message.scope !== scope) {
				return;
			}
			highlights = Array.isArray(message.highlights) ? message.highlights : [];
			renderHighlights();
			return;
		}
		if (message.type === 'state') {
			scope = typeof message.scope === 'string' ? message.scope : '';
			if (message.texts && typeof message.texts === 'object') {
				texts.placeholder = typeof message.texts.placeholder === 'string' ? message.texts.placeholder : texts.placeholder;
				texts.remove = typeof message.texts.remove === 'string' ? message.texts.remove : texts.remove;
			}
			const incoming = Array.isArray(message.lines)
				? message.lines.filter(function (line) { return typeof line === 'string'; })
				: [];
			highlights = Array.isArray(message.highlights) ? message.highlights : [];
			lines = incoming.slice();
			ensureTrailingEmpty();
			render(message.focus ? lines.length - 1 : -1);
			return;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
	}
}
