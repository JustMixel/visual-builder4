import { Singleton } from '@utils';
import { LocaleManager } from '@i18n';
import * as vscode from 'vscode';

export interface CompileReportOutput {
	name: string;
	size: number;
}

export interface CompileReportData {
	/** `own` = compilador propio; `sanny` = flujo CLI de Sanny Builder. */
	backend: 'own' | 'sanny';
	/** Fuente compilado (ruta física o del documento que se compiló). */
	source: string;
	/** Binario(s) producido(s): el compilado y, si aplica, el `script.img`. */
	outputs: CompileReportOutput[];
	/** Milisegundos que tardó la compilación. */
	timeMs: number;
	/** `main` (header unificado) o `cleo`/`external` (headerless); `unknown` si se derivó del binario. */
	format: string;
	/** Bytes del cuerpo principal ("MAIN size"); null si no se puede derivar. */
	mainSize: number | null;
	missions: { count: number; largest: number; locals?: number } | null;
	externals: { count: number; largest: number } | null;
	/** Espacio de variables globales del header en dwords. */
	globalSlots: number | null;
	/** Longitud del header unificado (0/null en contenedores headerless). */
	headerLength: number | null;
	/** El binario lleva la sección extra info (fuente embebido `SRC`). */
	extraInfo: boolean | null;
}

/**
 * Report de compilación estilo la ventanita "Report" de Sanny Builder
 * (`TFREPORT`: MAIN size / Largest mission / Largest script / Execution time),
 * replicado en la UI de VS Code:
 *
 * - Un chip en la barra de estado con un resumen chico; al pasar el mouse un
 *   tooltip markdown muestra la tabla completa.
 * - Al hacer clic abre un Output channel ("VB4 Compile Report") que conserva
 *   el historial de compilaciones de la sesión.
 *
 * Solo aplica a COMPILAR; F7 (descompilar) no actualiza el report.
 */
export class CompileReport extends Singleton {

	private static readonly COMMAND_ID = 'sb4.showCompileReport';
	private static readonly CHANNEL_NAME = 'VB4 Compile Report';
	private static readonly t = (key: string, params?: Record<string, string | number>) =>
		LocaleManager.getInstance().t(key, params);

	private item?: vscode.StatusBarItem;
	private channel?: vscode.OutputChannel;
	private data?: CompileReportData;

	public init(context: vscode.ExtensionContext) {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
		this.item.command = CompileReport.COMMAND_ID;
		this.item.hide();
		context.subscriptions.push(this.item, vscode.commands.registerCommand(CompileReport.COMMAND_ID, () => this.reveal()));
	}

	/** Registra/actualiza el report de la última compilación. Acepta datos parciales. */
	public set(data: CompileReportData) {
		if (!this.item) {
			return;
		}
		this.data = data;
		const primary = data.outputs[0];
		this.item.text = `$(book) ${primary ? primary.name : '?'} · ${this.humanSize(primary ? primary.size : 0)}`;
		this.item.tooltip = this.buildTooltip(data);
		this.item.show();

		const channel = this.ensureChannel();
		channel.appendLine('');
		channel.appendLine(`────  ${new Date().toLocaleTimeString()}  ────`);
		for (const line of this.buildRows(data)) {
			channel.appendLine(line);
		}
	}

	/** Muestra el canal con el report completo (clic en el chip o comando). */
	public reveal() {
		this.ensureChannel().show(true);
	}

	private ensureChannel(): vscode.OutputChannel {
		if (!this.channel) {
			this.channel = vscode.window.createOutputChannel(CompileReport.CHANNEL_NAME);
		}
		return this.channel;
	}

	private buildTooltip(data: CompileReportData): vscode.MarkdownString {
		const md = new vscode.MarkdownString();
		md.isTrusted = false;

		const primary = data.outputs[0];
		md.appendMarkdown(` **${CompileReport.t('report.chipTooltipHeader', { name: primary ? primary.name : '?' })}**\n\n`);
		md.appendMarkdown(`| | |\n|---|---|\n`);
		for (const line of this.buildRows(data)) {
			const i = line.indexOf('  ');
			if (i <= 0) {
				continue;
			}
			md.appendMarkdown(this.escapeMarkdownCell(line.slice(0, i)));
			md.appendMarkdown(' | ');
			md.appendMarkdown(this.escapeMarkdownCell(line.slice(i).trim()));
			md.appendMarkdown(' |\n');
		}
		md.appendMarkdown(`\n*${CompileReport.t('report.channelHint')}*\n`);
		return md;
	}

	private buildRows(data: CompileReportData): string[] {
		const rows: string[] = [];
		const cells: string[][] = [];
		const push = (label: string, value: string | number | boolean | null | undefined) => {
			const shown = value === null || value === undefined ? '—' : String(value);
			cells.push([label, shown]);
		};

		push(CompileReport.t('report.backend'), data.backend === 'own' ? CompileReport.t('report.backend.own') : CompileReport.t('report.backend.sanny'));
		push(CompileReport.t('report.source'), data.source);
		for (const output of data.outputs) {
			push(CompileReport.t('report.output'), `${output.name} — ${fmtBytes(output.size)}`);
		}
		push(CompileReport.t('report.container'), data.format === 'main' ? CompileReport.t('report.containerMain') : CompileReport.t('report.containerCleo'));

		if (data.mainSize !== null && data.mainSize !== undefined) {
			const limit = data.format === 'main' ? ` (${CompileReport.t('report.mainLimit')})` : '';
			push(CompileReport.t('report.mainSize'), `${fmtBytes(data.mainSize)}${limit}`);
		}

		if (data.missions) {
			if (data.missions.count >= 1) {
				const parts = [`${data.missions.count} · ${CompileReport.t('report.largestMission')} ${fmtBytes(data.missions.largest)} (${CompileReport.t('report.missionLimit')})`];
				if (typeof data.missions.locals === 'number' && data.missions.locals > 0) {
					parts.push(CompileReport.t('report.locals', { n: data.missions.locals }));
				}
				push(CompileReport.t('report.missions'), parts.join(' · '));
			} else {
				push(CompileReport.t('report.missions'), CompileReport.t('report.none'));
			}
		}

		if (data.externals) {
			if (data.externals.count >= 1) {
				push(CompileReport.t('report.scripts'), `${data.externals.count} · ${CompileReport.t('report.largestScript')} ${fmtBytes(data.externals.largest)}`);
			} else {
				push(CompileReport.t('report.scripts'), CompileReport.t('report.none'));
			}
		}

		if (data.globalSlots !== null && data.globalSlots !== undefined && data.globalSlots > 0) {
			push(CompileReport.t('report.globals'), `${data.globalSlots} · ${fmtBytes(data.globalSlots * 4)}`);
		}
		if (data.headerLength !== null && data.headerLength !== undefined && data.format === 'main') {
			push(CompileReport.t('report.header'), fmtBytes(data.headerLength));
		}
		if (data.extraInfo !== null && data.extraInfo !== undefined) {
			push(CompileReport.t('report.extraInfo'), data.extraInfo ? CompileReport.t('report.yes') : CompileReport.t('report.no'));
		}

		push(CompileReport.t('report.time'), `${fmtInt(data.timeMs)} ms`);

		for (const [label, value] of cells) {
			rows.push(`${label}  ${value}`);
		}
		return rows;
	}

	private humanSize(size: number): string {
		return fmtBytes(size).replace(/ b\.$/, ' B');
	}

	/** El tooltip es markdown y `|` rompería la tabla. */
	private escapeMarkdownCell(text: string): string {
		return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
	}
}

function fmtInt(n: number): string {
	return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtBytes(n: number): string {
	if (n < 1024) {
		return `${fmtInt(n)} b.`;
	}
	if (n < 1024 * 1024) {
		return `${fmtInt(Math.floor(n / 1024))} KB`;
	}
	return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
