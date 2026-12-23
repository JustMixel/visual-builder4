import { isBinaryFile, isFileExists, Singleton, StorageKey, showInfoToast } from '@utils';
import { spawn } from 'child_process';
import { promises as fsp } from 'fs';
import * as iconv from 'iconv-lite';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { FolderManager, GameFolderManager, GtaVersionManager, SblClassCompatManager, StorageDataManager } from '@managers';
import { LocaleManager } from '@i18n';
import { SyntaxColoringProvider } from '@providers';
import { CompileReport, CompileReportData, CompileReportOutput, SB4_VIRTUAL_SCHEME, VirtualDocumentProvider } from '@components';
import { CompilerTools } from './compiler-tools';
import { CompileStats, OwnBackend, OwnCompileResult, OWN_BACKEND_MODE } from './own-backend';
import { extractEmbeddedSource, FOOTER } from '../decompiler/binreader';
import { parseMainHeader } from '../decompiler/header';

export enum ExecuteType {
    COMPILE,
    DECOMPILE
};

interface ExecuteInfo {
    commandName: string;
    flag: string;
    logFileName?: string;
    operationTitle: string;
    successMessage: string;
    errorMessagePrefix: string;
}

export abstract class CommandBase extends Singleton implements vscode.Disposable {

    protected abstract executeType: ExecuteType;
    private diagnosticCollection?: vscode.DiagnosticCollection;
    private disposables: vscode.Disposable[] = [];
    private compilerTools: CompilerTools = CompilerTools.getInstance();
    private storageDataManager: StorageDataManager = StorageDataManager.getInstance();
    private gtaVersionManager: GtaVersionManager = GtaVersionManager.getInstance();
    private virtualDocProvider: VirtualDocumentProvider = VirtualDocumentProvider.getInstance();
    private sblClassCompat: SblClassCompatManager = SblClassCompatManager.getInstance();

    private folderManager: FolderManager = FolderManager.getInstance();

    private t = (key: string, params?: Record<string, string>) => LocaleManager.getInstance().t(key, params);

    // Destino de compilación recordado por pestaña/fuente durante la sesión.
    private compileTargets = new Map<string, string>();

    // Backup del binario de destino de la ÚLTIMA compilación en curso: si
    // sanny reporta errores, `discardFailedOutput` restaura esta copia y el
    // resultado roto NUNCA pisa la última versión buena del juego.
    private compileBackup?: { output: string; backup: string };

    private readonly executeOptions: Record<ExecuteType, ExecuteInfo> = {
        [ExecuteType.COMPILE]: {
            commandName: 'compileScript',
            flag: 'compile',
            logFileName: 'compile.log',
            operationTitle: 'cb.operationCompile',
            successMessage: 'cb.successCompile',
            errorMessagePrefix: 'cb.errorCompile'
        },
        [ExecuteType.DECOMPILE]: {
            commandName: 'decompileScript',
            flag: 'decompile',
            operationTitle: 'cb.operationDecompile',
            successMessage: 'cb.successDecompile',
            errorMessagePrefix: 'cb.errorDecompile'
        },
    };

    public init(context: vscode.ExtensionContext) {
        const commandName = this.executeOptions[this.executeType].commandName;

        this.diagnosticCollection = vscode.languages.createDiagnosticCollection(`sb4-${commandName}`);
        this.disposables.push(
            vscode.commands.registerCommand(`sb4.${commandName}`, this.execute.bind(this))
        );

        context.subscriptions.push(this);
    }

    public dispose() {
        this.disposables.forEach(d => d.dispose());
        this.diagnosticCollection?.dispose();
        this.outputChannel?.dispose();
    }

private async getCompileTarget(): Promise<{ input: string; output: string } | undefined> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showErrorMessage(this.t('cb.openScript'));
			return;
		}

		const input = editor.document.uri.fsPath;

		// Si ya se eligió un destino para esta pestaña, no se vuelve a preguntar.
		const remembered = this.compileTargets.get(input);
		if (remembered) {
			return { input, output: remembered };
		}

		const baseName = path.basename(input, path.extname(input));
		const defaultExt = this.getRememberedCompileExt(path.dirname(input), baseName) ?? (/^main$/i.test(baseName) ? 'scm' : 'cs');

		const uri = await vscode.window.showSaveDialog({
			title: this.t('cb.saveTitle'),
			defaultUri: vscode.Uri.file(path.join(
				path.dirname(input),
				`${baseName}.${defaultExt}`
			)),
			filters: { [this.t('cb.filterCompiled')]: ['scm', 'cs', 'cs3', 'cs4', 's', 'cm', 'csa', 'csi'] }
		});

		if (!uri) {
			return;
		}

		const output = uri.fsPath;
		this.compileTargets.set(input, output);
		await this.rememberCompileExt(path.dirname(output), baseName, path.extname(output).replace(/^\./, ''));

		return { input, output };
    }

    private async getDecompileInput(): Promise<string | undefined> {
        return (await vscode.window.showOpenDialog({
            canSelectFiles: true,
            filters: { [this.t('cb.filterDecompiled')]: ['scm', 'cs', 'cs3', 'cs4', 's', 'cm', 'csa', 'csi'] }
        }))?.[0].fsPath;
    }

    private getArgs(filePath: string, flag: string, outputPath?: string): string[] {
        const args = [
            '--no-splash',
            '--mode',
            this.gtaVersionManager.getIdentifier()!,
            `--${flag}`,
            filePath
        ];

        // --compile <input> [output]: el destino elegido se pasa como salida.
        if (outputPath) {
            args.push(outputPath);
        }

        return args;
    }

    private temporarySourcePath?: string;
    private temporarySourceContent?: string;
    // La tab sin nombre ya se sustituyó por la pestaña virtual ANTES de
    // compilar (swap temprano tras el diálogo de guardado): el cierre del
    // resultado no debe volver a tocar el tab anterior.
    private temporarySourceSwapped = false;

    private getRememberedCompileExt(dir: string, name: string): string | undefined {
        return this.storageDataManager.get<Record<string, string>>(StorageKey.CompileExtPref)?.[this.compilePrefKey(dir, name)];
    }

    private compilePrefKey(dir: string, name: string): string {
        return `${dir.toLowerCase()}${path.sep}${name.toLowerCase()}`;
    }

    private async rememberCompileExt(dir: string, name: string, ext: string) {
        if (!ext) {
            return;
        }
        const prefs = this.storageDataManager.get<Record<string, string>>(StorageKey.CompileExtPref) ?? {};
        prefs[this.compilePrefKey(dir, name)] = ext;
        await this.storageDataManager.set(StorageKey.CompileExtPref, prefs);
    }

    /**
     * ¿El fuente tiene al menos una sentencia que sanny pueda compilar?
     *
     * Con un fuente sin sentencias (vacío, en blanco o solo comentarios) sanny
     * NO avisa por `compile.log`: escribe igual un `.scm`/`.cs` de relleno con
     * cabecera SBF válida (149 B en `sa_sbl`, 85 B en `vc_sbl`) y sale con 0.
     * Como el relleno pesa casi lo mismo que un script legítimo mínimo
     * (154 B), el tamaño NO los distingue, así que el relleno se cuela como
     * "salida válida" y se entrega al juego. Se descarta por el lado del
     * fuente, que sí se puede juzgar con certeza.
     *
     * Solo se quitan comentarios (de línea, de llave y de bloque, este último
     * con estado entre líneas) y directivas `{$...}`: cualquier otra línea no
     * vacía es una sentencia y da por bueno el fuente, así que un script
     * legítimo nunca queda bloqueado por esta comprobación.
     */
    private hasCompilableStatement(text: string): boolean {
        let inBlockComment = false;

        for (const raw of text.split(/\r?\n/)) {
            let line = '';
            for (let i = 0; i < raw.length; i++) {
                if (inBlockComment) {
                    if (raw.startsWith('*/', i)) {
                        inBlockComment = false;
                        i++;
                    }
                    continue;
                }
                if (raw.startsWith('/*', i)) {
                    inBlockComment = true;
                    i++;
                    continue;
                }
                if (raw.startsWith('//', i)) {
                    break;
                }
                line += raw[i];
            }

            // `{ ... }` es comentario de una línea en SBL, pero `{$CLEO .cs}`
            // es una directiva: se descarta igual, ninguna de las dos compila.
            line = line.replace(/\{[^{}]*\}/g, '').trim();
            if (line !== '' && !line.startsWith('{$')) {
                return true;
            }
        }

        return false;
    }

    private async execute() {
        this.temporarySourceSwapped = false;

        if (!this.storageDataManager.has(StorageKey.Sb4FolderPath)) {
            return;
        }

        let filePath: string | undefined;
        let outputPath: string | undefined;
        let swapActiveTab = false;
        let sourceUri: vscode.Uri | undefined;

        if (this.executeType === ExecuteType.COMPILE) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showErrorMessage(this.t('cb.openScript'));
                return;
            }

            // Los .fxt son tablas de texto GXT, no código: compilarlos no tiene
            // sentido y sanny los rechaza. Se bloquea antes de tocar el editor.
            if (editor.document.languageId === 'sannybuilder-fxt'
                || path.extname(editor.document.uri.fsPath).toLowerCase() === '.fxt') {
                vscode.window.showWarningMessage(this.t('cb.fxtNotCompilable'));
                return;
            }

            // Los diagnostics apuntan a la pestaña que el usuario ve (fuente
            // física, tab sin nombre o pestaña virtual), NO al temporal que
            // sanny compila y que la extensión borra al terminar.
            sourceUri = editor.document.uri;

// Flujos de pestaña SIN archivo físico:
			// - Tab SIN NOMBRE (untitled): se vuelca a un temporal y al terminar
			//   la pestaña se sustituye por la virtual del compilado.
			// - Tab VIRTUAL (sb4-tab) ya establecida: el destino ya se eligió la
			//   primera vez. Se recompila SIEMPRE al MISMO output (sin volver a
			//   preguntar) y la tab virtual se conserva tal cual.
			if (editor.document.uri.scheme !== 'file') {
				const isVirtual = editor.document.uri.scheme === SB4_VIRTUAL_SCHEME;
				const rememberedOutput = isVirtual ? this.virtualDocProvider.getTarget(editor.document.uri) : undefined;

				if (rememberedOutput) {
					// Pestaña virtual establecida: NO se vuelve a abrir el
					// diálogo ni se tocan las pestañas (evita que el editor
					// "edite solo" borrando cambios al vaciar/deshacer).
					const tempSource = path.join(os.tmpdir(), `sb4-src-${process.pid}-${Date.now()}.sb`);
					const text = editor.document.getText();
					if (!this.hasCompilableStatement(text)) {
						const lostSource = !this.virtualDocProvider.hasContent(editor.document.uri);
						vscode.window.showErrorMessage(this.t('cb.virtualSourceEmpty', {
							output: path.basename(rememberedOutput),
							detail: lostSource ? this.t('cb.virtualSourceEmptyLost') : this.t('cb.virtualSourceEmptyBlanked')
						}));
						this.log(`compile bloqueado: pestaña virtual ${editor.document.uri.toString()} sin código (caché ${lostSource ? 'sin contenido' : 'contenido vacío'})`);
						return;
					}
					this.virtualDocProvider.setContent(editor.document.uri, text);
					this.temporarySourceContent = text;
					this.temporarySourcePath = tempSource;
					await fsp.writeFile(tempSource, this.temporarySourceContent, 'utf-8');
					filePath = tempSource;
					outputPath = rememberedOutput;
				} else {
					const tempSource = path.join(os.tmpdir(), `sb4-src-${process.pid}-${Date.now()}.sb`);
					this.temporarySourceContent = editor.document.getText();
					if (!this.hasCompilableStatement(this.temporarySourceContent)) {
						this.log('compile bloqueado: la pestaña sin nombre no tiene sentencias');
						vscode.window.showErrorMessage(this.t('cb.sourceEmpty'));
						return;
					}
					await fsp.writeFile(tempSource, this.temporarySourceContent, 'utf-8');

					const outputUri = await vscode.window.showSaveDialog({
						title: this.t('cb.saveTitle'),
						defaultUri: vscode.Uri.file(path.join(this.getWorkspaceFolder(), 'main.scm')),
						filters: { [this.t('cb.filterCompiled')]: ['scm', 'cs', 'cs3', 'cs4', 's', 'cm', 'csa', 'csi'] }
					});

					if (!outputUri) {
						await fsp.unlink(tempSource).catch(() => { });
						return;
					}

					this.temporarySourcePath = tempSource;
					filePath = tempSource;
					outputPath = outputUri.fsPath;
					await this.rememberCompileExt(path.dirname(outputPath), path.basename(outputPath, path.extname(outputPath)), path.extname(outputPath).replace(/^\./, ''));

					if (isVirtual) {
						// Tab virtual restaurada sin destino conocido: se elige
						// la primera vez y se recuerda para recompilar directo.
						this.virtualDocProvider.setTarget(editor.document.uri, outputUri.fsPath);
					} else {
						// Swap TEMPRANO: en este punto la tab sin nombre es la que
						// acaba de quedar activa tras el diálogo, así que limpiarla
						// con undo es fiable y el cierre no pregunta por guardar.
						// Además el usuario ve "main.scm" desde el inicio (mientras
						// compila) en vez de esperar al resultado.
						swapActiveTab = true;
						await this.swapUntitledToVirtualTab(editor, outputUri.fsPath);
					}
				}
			} else {
                // Compilar el contenido en disco: guardar antes si la pestaña
                // está sucia, para que sanny compile lo que se ve.
                if (editor.document.isDirty && !await editor.document.save()) {
                    return;
                }

                if (!this.hasCompilableStatement(editor.document.getText())) {
                    this.log(`compile bloqueado: ${path.basename(editor.document.uri.fsPath)} no tiene sentencias`);
                    vscode.window.showErrorMessage(this.t('cb.sourceEmpty'));
                    return;
                }

                const target = await this.getCompileTarget();
                filePath = target?.input;
                outputPath = target?.output;
            }
        } else {
            filePath = await this.getDecompileInput();
        }

        if (!filePath) {
            return;
        }

        // Los .fxt no se descompilan: son tablas de texto GXT, no binarios.
        if (this.executeType === ExecuteType.DECOMPILE
            && path.extname(filePath).toLowerCase() === '.fxt') {
            vscode.window.showWarningMessage(this.t('cb.fxtNotDecompilable'));
            return;
        }

        await this.executeOperation(filePath, outputPath, swapActiveTab, sourceUri);
    }

    private getWorkspaceFolder(): string {
        const folders = vscode.workspace.workspaceFolders;
        return (folders && folders.length > 0) ? folders[0].uri.fsPath : os.homedir();
    }

    private async executeOperation(filePath: string, outputPath?: string, swapActiveTab = false, sourceUri?: vscode.Uri) {
        const folderPath = this.storageDataManager.get(StorageKey.Sb4FolderPath) as string;

        if (!folderPath) {
            this.folderManager.showErrorMessageSelectFolder();
            return;
        }

        const executeOptions = this.executeOptions[this.executeType];
        const logFileName = executeOptions.logFileName;

        const logPath = logFileName ? path.join(folderPath, logFileName) : null;
        const args = this.getArgs(filePath, executeOptions.flag, outputPath);

if (logPath !== null) {
			await fsp.unlink(logPath).catch(() => { });
		}

        const started = Date.now();

        // Selección de backend (M5): `sb4.compiler.backend` decide entre el
        // compilador propio (sin sanny.exe, síncrono y determinista) y sanny.
        // El modo debe ser SA: es el único que el propio soporta hoy.
        const useOwnBackend = this.usesOwnBackend();

        // La capa de compatibilidad clásico→SBL se registra en el mode.xml de
        // cada modo SBL, un archivo que sanny reescribe al salir: si el include
        // ya no está, TODOS los nombres clásicos dan `Unknown directive
        // AudioStream.PerformAction(...)` sin más pista. Se repara antes de
        // compilar en vez de esperar al próximo arranque de la ventana.
        // (Solo aplica al backend sanny: el propio no lee mode.xml.)
        if (!useOwnBackend && this.executeType === ExecuteType.COMPILE
            && await this.sblClassCompat.ensureLayer()) {
            this.log('capa de compatibilidad SBL reparada antes de compilar');
        }


		// Backup del binario previo ANTES de lanzar sanny: en éxito se descarta
		// al terminar, en error se restaura (el compilado roto no llega al juego).
		if (this.executeType === ExecuteType.COMPILE && outputPath) {
			await this.createCompileBackup(outputPath);
		}

		try {
			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Window,
				title: this.t(executeOptions.operationTitle),
				cancellable: false
			}, () => useOwnBackend
				? this.runOwnOperation(filePath, outputPath, swapActiveTab, sourceUri, started)
				: this.runCompilerProcess(logPath, filePath, outputPath, folderPath, args, started, swapActiveTab, sourceUri));
		} finally {
			// El fuente temporal (tab sin nombre) ya no se necesita: el
			// contenido quedó en la pestaña virtual del compilado.
			if (this.temporarySourcePath) {
				await fsp.unlink(this.temporarySourcePath).catch(() => { });
				this.temporarySourcePath = undefined;
				this.temporarySourceContent = undefined;
			}
		}
	}

	private formatElapsed(elapsedMs: number): string {
		if (elapsedMs >= 60000) {
			const seconds = Math.round(elapsedMs / 1000);
			return `(${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
		}

		if (elapsedMs >= 1000) {
			return `(${(elapsedMs / 1000).toFixed(1)}s)`;
		}

		return `(${elapsedMs}ms)`;
	}

	/**
	 * Lanza `sanny.exe` y devuelve una promesa que se resuelve cuando el
	 * resultado está juzgado. `sanny.exe` no tiene modo headless
	 * (sannybuilder/dev#399): su ventana puede parpadear al compilar.
	 * `windowsHide` aplica SW_HIDE vía STARTUPINFO (igual que el wrapper VBS)
	 * pero sin el ~1.1s de arranque de cscript.exe, así que el proceso se lanza
	 * directo y es más rápido.
	 */
	private async runCompilerProcess(logPath: string | null, filePath: string, outputPath: string | undefined, folderPath: string, args: string[], started: number, swapActiveTab: boolean, sourceUri?: vscode.Uri): Promise<void> {
		// El diálogo "IMG" de sanny (`Compiler::ShowIMGWarning`) frena el flujo
		// pidiendo un OK a mano: se desactiva antes de compilar.
		await this.suppressImgWarning(folderPath);

		return new Promise<void>((resolve, reject) => {
			this.spawnCompiler(logPath, filePath, outputPath, folderPath, args, started, swapActiveTab, sourceUri, 0, resolve, reject);
		});
	}

	/**
	 * Backend activo para F6/F7. `sb4.compiler.backend` = `own` (default) usa el
	 * compilador propio; `sanny` fuerza el flujo histórico con `sanny.exe`.
	 * Con un modo distinto de SA se cae a sanny automáticamente: es el único
	 * modo que el propio soporta hoy.
	 */
	private usesOwnBackend(): boolean {
		const backend = vscode.workspace.getConfiguration('sb4').get<string>('compiler.backend', 'own');
		if (backend !== 'own') {
			return false;
		}
		return this.gtaVersionManager.getIdentifier() === OWN_BACKEND_MODE;
	}

	/**
	 * F6/F7 con el compilador propio (M5): sin `sanny.exe`, sin logs ni
	 * reintentos ni esperas de E/S — la llamada es síncrona y determinista, y
	 * sus errores traen la línea real (1-based) del fuente.
	 *
	 * COMPILE: escribe el binario en el destino (y `script.img` junto a él si
	 * el fuente define scripts externos). En error NO se escribe nada, así que
	 * la versión buena del juego queda intacta sin necesidad de rollback.
	 * DECOMPILE: escribe `<base>.sb` junto al binario y lo abre (el
	 * descompilador ya prefiere el `SRC` embebido por sí mismo).
	 */
	private async runOwnOperation(filePath: string, outputPath: string | undefined, swapActiveTab: boolean, sourceUri: vscode.Uri | undefined, started: number): Promise<void> {
		const executeOptions = this.executeOptions[this.executeType];
		const elapsed = ` ${this.formatElapsed(Date.now() - started)}`;

		try {
			if (this.executeType === ExecuteType.COMPILE) {
				const result = await this.runOwnCompile(filePath, outputPath!);
				await this.pushCompileReport(outputPath!, filePath, 'own', started, result.stats);
			} else {
				await this.runOwnDecompile(filePath);
			}
		} catch (error) {
			let { message, line, file } = OwnBackend.toErrorInfo(error);
			const errorCode = (error as NodeJS.ErrnoException)?.code;
			const errorPath = (error as NodeJS.ErrnoException)?.path;
			if (this.executeType === ExecuteType.COMPILE
				&& (errorCode === 'EBUSY' || errorCode === 'EPERM' || errorCode === 'EACCES')) {
				// El compilador no puede reemplazar un archivo de salida que otro
				// proceso (normalmente el juego) mantiene abierto sin compartir
				// escritura. No es un error de sintaxis: no tiene línea en el fuente.
				const key = errorPath && path.basename(errorPath).toLowerCase() === 'script.img'
					? 'cb.imgInUse'
					: 'cb.fileInUse';
				message = `${message}\n⚠️ ${this.t(key)}`;
			}
			this.log(`own backend error: ${message}`);
			if (this.executeType === ExecuteType.COMPILE && line !== undefined) {
				// Diagnostics sobre la pestaña del usuario (no el temporal),
				// anclados a la línea real que reporta el compilador propio.
				// Los errores de E/S no tienen línea: anclarlos a la 1 subrayaría
				// el banner de comentarios como si fuera el culpable. `file` viene
				// del preprocesador cuando el error está dentro de un `{$INCLUDE}`.
				const diagUri = file ? vscode.Uri.file(file) : (sourceUri ?? vscode.Uri.file(filePath));
				const diagText = await this.readDiagnosticSource(diagUri);
				// El error puede cambiar de fichero respecto al ultimo run: limpia
				// el diagnostic anterior antes de anclar el nuevo.
				this.diagnosticCollection?.clear();
				this.diagnosticCollection?.set(diagUri, [
					new vscode.Diagnostic(this.ownErrorRange(line, diagText), message, vscode.DiagnosticSeverity.Error)
				]);
			} else {
				this.diagnosticCollection?.clear();
			}
			vscode.window.showErrorMessage(`${this.t(executeOptions.errorMessagePrefix)}${elapsed}:\n${message}`);
			return;
		}

		this.diagnosticCollection?.clear();
		const target = outputPath ? ` → ${path.basename(outputPath)}` : '';
		const imgNote = this.executeType === ExecuteType.COMPILE
			? await this.getScriptImgInUseNote()
			: '';
		void showInfoToast(`✅ ${this.t(executeOptions.successMessage)}${elapsed}${target}${imgNote}`);
		if (this.executeType === ExecuteType.COMPILE) {
			await this.showSuccessOutput(filePath, outputPath, swapActiveTab);
		}
	}

	private async runOwnCompile(filePath: string, outputPath: string): Promise<OwnCompileResult> {
		const lookup = this.getOwnLookup();
		const source = await fsp.readFile(filePath, 'utf-8');
		const result = OwnBackend.compile(source, lookup, path.dirname(filePath));
		await this.writeOwnCompileOutputs(outputPath, result);
		this.log(`own compile ok: ${outputPath} (${result.buffer.length} B, formato ${result.format})`);
		return result;
	}

	/**
	 * Escribe `main.scm` y su `script.img` como una unidad: si el segundo falla
	 * (típicamente `EBUSY` porque el juego lo tiene abierto), restaura el
	 * primero en vez de dejar una pareja desincronizada. El IMG se escribe
	 * primero porque es el archivo que el juego suele bloquear.
	 */
	private async writeOwnCompileOutputs(outputPath: string, result: OwnCompileResult): Promise<void> {
		const outputs: Array<{ target: string; data: Buffer }> = [{ target: outputPath, data: result.buffer }];
		if (result.image) {
			// Igual que sanny: el `script.img` de un main con scripts externos
			// vive junto al `main.scm` compilado.
			outputs.push({ target: path.join(path.dirname(outputPath), 'script.img'), data: result.image });
		}

		const backups = new Map<string, Buffer | null>();
		const changed: Array<{ target: string; data: Buffer }> = [];
		for (const output of outputs) {
			let backup: Buffer | null = null;
			try {
				backup = await fsp.readFile(output.target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw error;
				}
			}
			backups.set(output.target, backup);

			// Si el archivo ya tiene exactamente estos bytes no se toca. Es lo
			// que permite compilar con GTA abierto cuando solo cambió main.scm:
			// el script.img bloqueado por el juego no necesita reescribirse.
			if (backup && backup.equals(output.data)) {
				this.log(`own compile: ${path.basename(output.target)} sin cambios; no se reescribe`);
				continue;
			}
			changed.push(output);
		}

		const written: Array<{ target: string; data: Buffer }> = [];
		try {
			for (const output of [...changed].reverse()) {
				// Se registra ANTES de escribir: si `writeFile` trunca el destino y
				// falla a mitad, el rollback también tiene que restaurar ese archivo.
				written.push(output);
				await fsp.writeFile(output.target, output.data);
			}
		} catch (error) {
			for (const output of written.reverse()) {
				const backup = backups.get(output.target);
				try {
					if (backup === null) {
						await fsp.unlink(output.target);
					} else if (backup) {
						await fsp.writeFile(output.target, backup);
					}
				} catch (restoreError) {
					const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError);
					this.log(`own compile rollback failed: ${output.target}: ${restoreMessage}`);
				}
			}
			throw error;
		}
	}

	private async runOwnDecompile(filePath: string) {
		const lookup = this.getOwnLookup();
		const bytes = await fsp.readFile(filePath);
		// Un main.scm con scripts externos se descompila con el `script.img`
		// que vive junto a él (mismo layout que el juego); si no existe, el
		// decompilador lo reporta y el error llega como toast.
		const image = await fsp.readFile(path.join(path.dirname(filePath), 'script.img')).catch(() => undefined);
		const text = OwnBackend.decompile(bytes, lookup, path.extname(filePath), image);

		const baseName = path.basename(filePath, path.extname(filePath));
		const sbPath = path.join(path.dirname(filePath), `${baseName}.sb`);
		await fsp.writeFile(sbPath, text, 'utf-8');
		await this.rememberCompileExt(path.dirname(filePath), baseName, path.extname(filePath).replace(/^\./, ''));
		this.log(`own decompile ok: ${sbPath} (${text.length} chars)`);
		await this.openDocument(vscode.Uri.file(sbPath), 'decompiled');
	}

	/** Lookup del backend propio con la carpeta de Sanny y la del juego configuradas. */
	private getOwnLookup(): object {
		const sannyRoot = this.storageDataManager.get(StorageKey.Sb4FolderPath) as string | undefined;
		const gamePath = GameFolderManager.getInstance().getStoredPath();
		const lookup = OwnBackend.getLookup(sannyRoot, gamePath);
		if (!lookup) {
			throw new Error(this.t('cb.ownBackendNoData', { mode: OWN_BACKEND_MODE }));
		}
		return lookup;
	}

	/**
	 * Alimenta el report de compilación (chip de status bar + canal) con el
	 * binario recién escrito. Con el backend propio completa con las `stats`
	 * del compilador; con sanny deriva lo posible del header del resultado.
	 * Nunca falla la compilación por un problema del report.
	 */
	private async pushCompileReport(outputPath: string, sourcePath: string, backend: 'own' | 'sanny', started: number, ownStats?: CompileStats | null): Promise<void> {
		try {
			const bytes = await fsp.readFile(outputPath);
			const outputs: CompileReportOutput[] = [{ name: path.basename(outputPath), size: bytes.length }];
			const imagePath = path.join(path.dirname(outputPath), 'script.img');
			if (await isFileExists(imagePath)) {
				const imageStat = await fsp.stat(imagePath);
				outputs.push({ name: path.basename(imagePath), size: imageStat.size });
			}

			let format = 'unknown';
			let mainSize: number | null = null;
			let missions: CompileReportData['missions'] = null;
			let externals: CompileReportData['externals'] = null;
			let globalSlots: number | null = null;
			let headerLength: number | null = null;
			if (ownStats) {
				format = ownStats.format;
				mainSize = ownStats.mainSize;
				missions = ownStats.missions ? { ...ownStats.missions } : null;
				externals = ownStats.externals ? { ...ownStats.externals } : null;
				globalSlots = ownStats.globalSlots;
				headerLength = ownStats.headerLength;
			} else {
				const header = parseMainHeader(bytes);
				if (header) {
					format = 'main';
					globalSlots = header.globalSlots;
					headerLength = header.codeStart;
					const labels = header.missions.labels;
					if (labels.length > 0) {
						missions = { count: labels.length, largest: header.missions.b, locals: header.missions.d };
						mainSize = Math.min(...labels) - header.codeStart;
					}
					const realExternals = header.external.entries.filter((entry) => entry.name.toLowerCase() !== 'aaa');
					if (realExternals.length > 0) {
						externals = { count: realExternals.length, largest: header.external.a };
					}
				}
			}

			CompileReport.getInstance().set({
				backend,
				source: sourcePath,
				outputs,
				timeMs: Date.now() - started,
				format,
				mainSize,
				missions,
				externals,
				globalSlots,
				headerLength,
				extraInfo: bytes.length >= FOOTER.length && bytes.subarray(bytes.length - FOOTER.length).toString('latin1') === FOOTER
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.log(`compile report skip: ${message}`);
		}
	}

	/**
	 * Rango del diagnostic para un error del backend propio. La línea es
	 * 1-based y fiable; se acota al documento por si el fuente se editó entre
	 * el guardado y el error. Sin línea (errores de header/layout) → línea 1.
	 */
	private ownErrorRange(line: number | undefined, docText?: string): vscode.Range {
		const lastLine = docText ? Math.max(0, docText.split(/\r?\n/).length - 1) : 0;
		const target = Math.min(Math.max(0, (line ?? 1) - 1), lastLine);
		return new vscode.Range(target, 0, target, Number.MAX_SAFE_INTEGER);
	}


	/**
	 * Lanza `sanny.exe` y encadena el análisis del resultado. `attempt` es 0 en
	 * la primera pasada; el reintento de `handleProcessClose` vuelve a entrar por
	 * aquí con 1, reutilizando las mismas `resolve`/`reject` para que la
	 * promesa de `runCompilerProcess` siga abierta.
	 */
	private spawnCompiler(logPath: string | null, filePath: string, outputPath: string | undefined, folderPath: string, args: string[], started: number, swapActiveTab: boolean, sourceUri: vscode.Uri | undefined, attempt: number, resolve: () => void, reject: (reason?: any) => void) {
		const sannyExe = path.join(folderPath, 'sanny.exe');
		const child = spawn(sannyExe, args, { windowsHide: true });

		child.on('close', () => this.handleProcessClose(logPath, filePath, outputPath, folderPath, args, started, swapActiveTab, sourceUri, attempt, resolve, reject));
		child.on('error', err => this.handleProcessError(err, reject));
	}

	/**
	 * Sanny muestra un diálogo "IMG" al compilar (`Compiler::ShowIMGWarning` en
	 * `data\settings.ini`) que informa que `script.img` está en uso por el juego
	 * y no se puede reemplazar. El diálogo exige un OK a mano, así que se
	 * desactiva para no frenar el flujo; la MISMA advertencia la re-emite la
	 * extensión como toast (no bloqueante) tras el éxito, cuando corresponde.
	 */
	private async suppressImgWarning(folderPath: string) {
		if (this.executeType !== ExecuteType.COMPILE) {
			return;
		}
		const iniPath = path.join(folderPath, 'data', 'settings.ini');
		try {
			const buffer = await fsp.readFile(iniPath);
			const text = buffer.toString('latin1');
			const line = /^Compiler::ShowIMGWarning=.*$/m;
			const updated = line.test(text)
				? text.replace(line, 'Compiler::ShowIMGWarning=0')
				: `${text.replace(/\n?$/, '\n')}Compiler::ShowIMGWarning=0\n`;
			if (updated !== text) {
				await fsp.writeFile(iniPath, Buffer.from(updated, 'latin1'));
			}
		} catch {
			// Sin settings.ini no se puede silenciar; sanny compila igual.
		}
	}

	/**
	 * Replica la advertencia que sanny mostraba en el diálogo "IMG": si el
	 * `script.img` del juego está BLOQUEADO por un proceso (el juego abierto lo
	 * tiene sin permitir escritura), la compilación no reemplaza el script que
	 * el juego seguirá leyendo. Devuelve el texto a anexar al toast de éxito
	 * (`'\n⚠️ ...'`), o '' si el juego no está usando su IMG.
	 */
	private async getScriptImgInUseNote(): Promise<string> {
		const gamePath = GameFolderManager.getInstance().getStoredPath();
		if (!gamePath) {
			return '';
		}
		const candidates = [
			path.join(gamePath, 'script.img'),
			path.join(gamePath, 'data', 'script', 'script.img')
		];
		for (const scriptImg of candidates) {
			try {
				// `r+` pide acceso de ESCRITURA sin truncar: si el juego tiene
				// el archivo abierto sin compartir escritura, el open falla;
				// si no, se abre y se cierra de inmediato sin tocar el contenido.
				const fd = await fsp.open(scriptImg, 'r+');
				await fd.close();
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== 'ENOENT') {
					return `\n⚠️ ${this.t('cb.imgInUse')}`;
				}
			}
		}
		return '';
	}

	private async handleProcessClose(logPath: string | null, filePath: string, outputPath: string | undefined, folderPath: string, args: string[], started: number, swapActiveTab: boolean, sourceUri: vscode.Uri | undefined, attempt: number, resolve: () => void, reject: (reason?: any) => void) {
		// El reintento (ver abajo) vuelve a lanzar sanny: no se resuelve ni se
		// limpia nada en esta pasada, la promesa sigue abierta.
		let retrying = false;
		try {
			if (logPath === null) {
				// DECOMPILE: sanny no escribe compile.log; la ventana Report
				// indica el resultado, así que la salida limpia = éxito.
				const executeOptions = this.executeOptions[this.executeType];
				const elapsed = ` ${this.formatElapsed(Date.now() - started)}`;

				// sanny sale ANTES de terminar de escribir: el .txt puede
				// tardar ~1s en aparecer tras el cierre del proceso.
				const baseName = path.basename(filePath, path.extname(filePath));
				await this.waitForWrite([path.join(path.dirname(filePath), `${baseName}.txt`)]);

				this.diagnosticCollection?.clear();
				void showInfoToast(`✅ ${this.t(executeOptions.successMessage)}${elapsed}`);
				await this.showSuccessOutput(filePath, outputPath, swapActiveTab);
			} else {
				// COMPILE: sanny sale del proceso en ~30ms pero recién escribe
				// los archivos a los ~900ms, y NUNCA genera compile.log en
				// éxito. Evaluar por EVIDENCIA, no por la presencia del log.
				const executeOptions = this.executeOptions[this.executeType];
				const elapsed = ` ${this.formatElapsed(Date.now() - started)}`;
				const target = outputPath ? ` → ${path.basename(outputPath)}` : '';

				// Espera la EVIDENCIA CONCLUSIVA y corta lo antes posible: en
				// éxito sanny no escribe compile.log, y el antiguo
				// waitForWrite esperaba TODOS los paths → hasta 10 s esperando
				// un log que no va a llegar. Ahora corta en cuanto hay señal.
				const evidence = await this.waitForCompileEvidence(logPath, outputPath, started);

				// SIN NADA: ni log ni salida reescrita. sanny tiene un arranque en
				// frío que no produce nada (medido: la primera invocación tras
				// cambiar de `--mode` no escribe ni log ni salida) y antes
				// eso terminaba en `cb.noOutput` sin llegar a compilar. Se
				// reintenta UNA vez antes de rendirse.
				if (!evidence.logArrived && !evidence.outputFresh && attempt === 0) {
					retrying = true;
					if (await isFileExists(logPath)) {
						await fsp.unlink(logPath).catch(() => { });
					}
					this.log('sanny no produjo nada: se reintenta una vez');
					this.spawnCompiler(logPath, filePath, outputPath, folderPath, args, started, swapActiveTab, sourceUri, attempt + 1, resolve, reject);
					return;
				}

				if (evidence.logArrived) {
					const content = await this.readLogFile(logPath).catch(() => '');
					if (content.trim() !== '') {
						// Apuntar los diagnostics a la pestaña del usuario, no al
						// temporal (que se borra al terminar): si se compila desde
						// una fuente física/untitled/virtual, el error se ve en el
						// propio código del usuario.
					const diagUri = sourceUri ?? vscode.Uri.file(filePath);
					const diagText = await this.readDiagnosticSource(diagUri);
					this.diagnosticCollection?.set(diagUri, this.compilerTools.createFileLevelDiagnostics(content, diagText));
						const cleanContent = this.compilerTools.formatErrors(content);
						const hint = /jump to offset 0/i.test(cleanContent) ? `\n💡 ${this.t('cb.hintJumpToOffset0')}` : '';
						// "Dejar de compilar al instante" cuando hay ERRORES REALES
						// (no solo warnings): el binario recién escrito por sanny se
						// descarta y se restaura la última versión buena.
						const errorsFound = this.compilerTools.parseCompileErrors(content).length > 0;
						const rollbackNote = errorsFound && await this.discardFailedOutput(started, outputPath)
							? `\n♻️ ${this.t('cb.rollbackNote')}`
							: '';
						vscode.window.showErrorMessage(`${this.t(executeOptions.errorMessagePrefix)}${elapsed}:\n${cleanContent}${hint}${rollbackNote}`);
						return;
					}
				}

				if (outputPath && !evidence.outputFresh) {
					// Nada nuevo se escribió: no hay nada que restaurar. El backup
					// previo ya no hace falta (la versión buena sigue intacta).
					await this.deleteCompileBackup();
					vscode.window.showErrorMessage(`${this.t(executeOptions.errorMessagePrefix)}${elapsed}: ${this.t('cb.noOutput')}`);
					return;
				}

				this.diagnosticCollection?.clear();
				const imgNote = await this.getScriptImgInUseNote();
				void showInfoToast(`✅ ${this.t(executeOptions.successMessage)}${elapsed}${target}${imgNote}`);
				if (this.executeType === ExecuteType.COMPILE && outputPath) {
					await this.pushCompileReport(outputPath, filePath, 'sanny', started);
				}
				await this.showSuccessOutput(filePath, outputPath, swapActiveTab);
			}

		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			vscode.window.showErrorMessage(this.t('cb.readLogFailed', { message }));
			this.log(`handleProcessClose error: ${message}`);
		} finally {
			// Reintento en curso: la promesa sigue abierta y el log/bak los
			// necesita la segunda pasada, así que no se resuelve ni se limpia.
			if (retrying) {
				return;
			}

			// SIEMPRE resolver y limpiar el log, también en el camino de error:
			// antes un `return` adelantado dejaba la promesa colgada (progress
			// infinito) y el fuente temporal `.sb` quedaba tirado en %TEMP%.
			resolve();
			if (logPath !== null) {
				if (await isFileExists(logPath)) {
					await fsp.unlink(logPath);
				}
			}
			// Éxito: el nuevo compilado YA es la versión buena → se descarta el
			// backup previo. (En el camino de error `discardFailedOutput` ya lo
			// consumió y limpió.) DECOMPILE nunca crea backup → no-op.
			await this.deleteCompileBackup();
		}

	}

	/**
	 * Copia el binario de destino actual a un backup temporal ANTES de COMPILE.
	 * Si la compilación falla, `discardFailedOutput` restaura esta copia y la
	 * versión buena sobrevive; si compila bien, el backup se descarta al
	 * terminar (el nuevo binario pasa a ser la versión buena).
	 */
	private async createCompileBackup(outputPath: string) {
		this.compileBackup = undefined;
		try {
			if (!(await isFileExists(outputPath))) {
				return;
			}
			const backup = path.join(os.tmpdir(), `sb4-out-${process.pid}-${Date.now()}.bak`);
			await fsp.copyFile(outputPath, backup);
			this.compileBackup = { output: outputPath, backup };
			this.log(`backup previo creado: ${backup} (${outputPath})`);
		} catch (error) {
			this.log(`createCompileBackup ${outputPath} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Descarta el compilado CON ERRORES y restaura el backup previo. sanny
	 * escribe el output hasta ~1s después de salir del proceso, y el
	 * compile.log con el error puede llegar ANTES de ese write: se espera a
	 * que el mtime del output quede estable (~500ms) y a que hayan pasado
	 * ≥1.5s desde el inicio, para no restaurar "a medias" (un write tardío
	 * pisaría la restauración). Sin backup (primera compilación / error de
	 * copia) se elimina el output roto recién escrito.
	 */
	/**
	 * Texto del documento donde se van a poner los diagnostics: el que el
	 * usuario tiene abierto (no el temporal que compiló sanny), para poder
	 * anclar cada error por su línea real. Se lee del editor si está abierto
	 * y, si no, del disco; con una pestaña virtual ya cerrada no hay texto y
	 * se cae a la línea que dio sanny.
	 */
	private async readDiagnosticSource(uri: vscode.Uri): Promise<string | undefined> {
		const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
		if (open) {
			return open.getText();
		}
		if (uri.scheme === 'file') {
			return fsp.readFile(uri.fsPath, 'utf-8').catch(() => undefined);
		}
		return undefined;
	}

	private async discardFailedOutput(started: number, outputPath?: string): Promise<boolean> {
		const backup = this.compileBackup;
		this.compileBackup = undefined;

		const target = backup?.output ?? outputPath;
		if (!target) {
			return false;
		}

		try {
			const deadline = Date.now() + 3000;
			let lastMtime = 0;
			let stableMs = 0;
			while (Date.now() < deadline) {
				const st = await fsp.stat(target).catch(() => undefined);
				const m = st?.mtimeMs ?? 0;
				if (m !== lastMtime) {
					lastMtime = m;
					stableMs = Date.now();
				}
				const elapsedOk = Date.now() - started > 1500;
				if (lastMtime !== 0 && elapsedOk && Date.now() - stableMs > 500) {
					break;
				}
				await new Promise(resolve => setTimeout(resolve, 60));
			}

			if (backup) {
				await fsp.copyFile(backup.backup, target);
				this.log(`compilación con errores: SE RESTAURÓ ${target} desde el backup (binario roto descartado)`);
				return true;
			}

			if (await isFileExists(target)) {
				await fsp.unlink(target);
				this.log(`compilación con errores: output roto eliminado ${target} (no había versión previa)`);
			}
			return false;
		} catch (error) {
			this.log(`discardFailedOutput ${target} failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		} finally {
			if (backup) {
				await fsp.unlink(backup.backup).catch(() => { });
			}
		}
	}

	/**
	 * Elimina el backup del binario previo (éxito/`noOutput`/dispose): el
	 * compilado reciente ya es la nueva versión buena, o nada nuevo se escribió.
	 */
	private async deleteCompileBackup() {
		if (!this.compileBackup) {
			return;
		}
		const backup = this.compileBackup;
		this.compileBackup = undefined;
		await fsp.unlink(backup.backup).catch(() => this.log(`deleteCompileBackup: no se pudo borrar ${backup.backup}`));
	}

	/**
	 * Espera (polling) hasta que exista uno de los paths dados o venza el
	 * timeout. Sanny Builder sale del proceso antes de escribir sus archivos
	 * (~1s de demora), así que `close` no es señal de fin de escritura.
	 * Devuelve las rutas que llegaron a existir.
	 */
	private async waitForWrite(paths: string[], timeoutMs = 5000): Promise<string[]> {
		const matched = new Set<string>();
		const deadline = Date.now() + timeoutMs;

		while (Date.now() < deadline) {
			for (const filePath of paths) {
				if (!matched.has(filePath) && await isFileExists(filePath)) {
					matched.add(filePath);
				}
			}
			if (matched.size === paths.length) {
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 40));
		}

		return [...matched];
	}

	/**
	 * Espera la PRIMERA EVIDENCIA concluyente del resultado y corta lo antes
	 * posible (en éxito sanny NUNCA escribe compile.log — medido: 0 de 2
	 * compilaciones correctas lo generaron —, así que esperar por él estiraba
	 * el flujo hasta 10 s):
	 * - `compile.log` es CONCLUSIVO: si aparece, manda (si tiene texto = error).
	 *   Aparece SIEMPRE junto a la salida cuando la compilación falla (medido:
	 *   log y output en el mismo tick de sondeo, con ±17 ms), y su ausencia
	 *   total en éxito es lo que distingue el fallo del éxito.
	 * - el OUTPUT re-escrito DESPUÉS de `started` (mtime) confirma éxito
	 *   probable; se da una gracia de 400 ms para que un log de error tardío
	 *   pueda ganar antes de reportar. Un output viejo de una compilación
	 *   previa (mtime anterior a `started`) NO cuenta como evidencia.
	 * - nada en 10 s → `cb.noOutput`.
	 *
	 * Al aparecer el log se espera además a que su TAMAÑO se estabilice con
	 * contenido: sanny lo crea y lo escribe en dos pasos, y si se leyera a
	 * mitad de escritura llegaría vacío, lo que el flujo de éxito interpreta
	 * como "sanny no reportó nada" → FALSO ÉXITO con un binario de relleno
	 * de 149 B en el juego.
	 */
	private async waitForCompileEvidence(logPath: string, outputPath: string | undefined, started: number, timeoutMs = 10000): Promise<{ logArrived: boolean; outputFresh: boolean }> {
		const deadline = Date.now() + timeoutMs;
		let logArrived = false;
		let freshSince = 0;

		while (Date.now() < deadline) {
			// Primero la salida: aunque el log gane el corte, el estado del
			// output se registra igual para que la evidencia devuelta sea
			// completa (si el log llegara a desaparecer antes de leerlo, es
			// esta bandera la que evita reportar un éxito sin pruebas).
			if (freshSince === 0 && outputPath && await isFileExists(outputPath)) {
				const st = await fsp.stat(outputPath).catch(() => undefined);
				if (st && st.mtimeMs > started) {
					freshSince = Date.now();
				}
			}
			// El log manda: no se corta hasta que tenga contenido estable.
			if (!logArrived && await isFileExists(logPath) && await this.waitForLogContent(logPath, deadline)) {
				logArrived = true;
			}
			if (logArrived) {
				break;
			}
			if (freshSince !== 0 && Date.now() - freshSince > 400) {
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 40));
		}

		return { logArrived, outputFresh: freshSince !== 0 };
	}

	/**
	 * Espera a que el `compile.log` tenga CONTENIDO estable. Devuelve `false`
	 * solo si se agota el plazo sin que aparezca texto (sanny lo crea vacío y
	 * lo rellena después, así que un tamaño 0 todavía no es "no hay log").
	 */
	private async waitForLogContent(logPath: string, deadline: number): Promise<boolean> {
		let lastSize = -1;
		let stableSince = 0;

		while (Date.now() < deadline) {
			const size = (await fsp.stat(logPath).catch(() => undefined))?.size ?? -1;
			if (size > 0) {
				if (size !== lastSize) {
					lastSize = size;
					stableSince = Date.now();
				} else if (Date.now() - stableSince > 80) {
					return true;
				}
			}
			await new Promise(resolve => setTimeout(resolve, 40));
		}

		return false;
	}

	private async readLogFile(logPath: string): Promise<string> {
		const buffer = await fsp.readFile(logPath);
		return iconv.decode(buffer, 'win1251');
	}

    /**
     * Recupera el FUENTE que sanny embebe en el binario compilado.
     *
     * Sanny Builder guarda el script original dentro del `.cs`/`.cs3`/`.cs4`
     * como un bloque extra info (`FLAG`/`VAR`/`SRC` + footer `__SBFTR`). El
     * decompilador de la GUI de SB4 lee ese `SRC` y devuelve el fuente tal cual
     * (comentarios, `const`, `int nombre`, labels con nombre, anidamiento
     * `then`/`end`); el CLI (`sanny --decompile`) lo IGNORA y devuelve solo el
     * desensamblado (labels `Noname_*`, variables `0@`, sin comentarios, `if`
     * aplanados). Sin esto, F7 devuelve un script mucho más pobre que el de SB4.
     *
     * La lectura es determinista (contrato en `compilador-propio.md` §2.1c,
     * verificado con 15 goldens de sanny 4.2.0): se valida el footer, el
     * puntero de tabla y que el parseo cierre exacto. Antes se hacia un escaneo
     * hacia atras buscando `SRC\0`, que podia dar por bueno un binario sin
     * extra info si esos bytes aparecian por casualidad en el codigo.
     *
     * Devuelve los bytes del fuente, o `undefined` si el binario no lo trae
     * (p. ej. un `main.scm` compilado sin SBL) → se sigue usando la salida del
     * CLI, que en ese caso es todo lo que hay.
     */
    private async readEmbeddedSource(binaryPath: string): Promise<Buffer | undefined> {
        const buffer = await fsp.readFile(binaryPath).catch(() => undefined);
        if (!buffer) {
            return;
        }

        const source = extractEmbeddedSource(buffer);
        if (source === null) {
            return;
        }

        this.log(`embedded SRC found in ${binaryPath} (${source.length} bytes)`);
        return Buffer.from(source, 'latin1');
    }

    /**
     * Abre el resultado de la operación al terminar con éxito:
     * - COMPILE: el archivo compilado (reemplazando la pestaña del fuente).
     * - DECOMPILE: el .txt que sanny genera junto al binario
     *   (`<carpeta del binario>/<basename>.txt`), que antes nunca se abría.
     */
    private async showSuccessOutput(filePath: string, outputPath?: string, swapActiveTab = false) {
		if (this.executeType === ExecuteType.COMPILE) {
			await this.showCompiledOutput(filePath, outputPath, swapActiveTab);
			return;
		}

        const baseName = path.basename(filePath, path.extname(filePath));
        const txtPath = path.join(path.dirname(filePath), `${baseName}.txt`);
        const sbPath = path.join(path.dirname(filePath), `${baseName}.sb`);

        // Si el binario lleva su fuente embebido (chunk SRC, ver
        // readEmbeddedSource) se usa ese texto en lugar del desensamblado del
        // CLI: es lo que devuelve la GUI de SB4 y conserva comentarios, nombres
        // de labels/variables, `const` y el anidamiento `then`/`end`.
        const embedded = await this.readEmbeddedSource(filePath);
        if (embedded) {
            await fsp.writeFile(txtPath, embedded).catch(err => {
                const message = err instanceof Error ? err.message : String(err);
                this.log(`write embedded SRC to ${txtPath} failed: ${message}`);
            });
        }

        // sanny escribe <binario>.txt; se reinterpreta como fuente .sb para
        // cerrar el ciclo: x.cs → x.sb → compilar → x.cs.
        let openPath = txtPath;
		try {
			await fsp.rename(txtPath, sbPath);
			openPath = sbPath;
			await this.rememberCompileExt(path.dirname(filePath), baseName, path.extname(filePath).replace(/^\./, ''));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.log(`rename ${txtPath} → ${sbPath} failed, keeping .txt: ${message}`);
		}
		this.log(`showDecompiledOutput(${openPath})`);
		await this.openDocument(vscode.Uri.file(openPath), 'decompiled');
	}

	private async openDocument(uri: vscode.Uri, kind: string) {
		const activeUri = vscode.window.activeTextEditor?.document.uri.fsPath;
		if (activeUri === uri.fsPath) {
			return;
		}

		try {
			await vscode.window.showTextDocument(uri, { preview: false, viewColumn: vscode.ViewColumn.Active });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showWarningMessage(this.t('cb.openKindFailed', { kind: this.t('cb.kindDecompiled'), message }));
			this.log(`open '${kind}' ${uri.fsPath} ERROR: ${message}`);
		}
	}

	/**
	 * Tras compilar con éxito, la pestaña activa pasa a mostrar el archivo
	 * compilado. Estrategia robusta:
	 *   1) Se cierran las pestañas viejas del destino (otras columnas).
	 *   2) Se ABRE el compilado primero, en la columna donde está el fuente.
	 *   3) Solo después se cierra la pestaña del fuente (ya no activa, no
	 *      rompe el foco) o la pestaña sin nombre que se está sustituyendo.
	 * Si abrir falla, el fuente NO se cierra y se muestra un warning en vez
	 * de perder la pestaña en silencio.
	 */
	private async showCompiledOutput(sourcePath: string | undefined, outputPath?: string, swapActiveTab = false) {
		this.log(`showCompiledOutput(source=${sourcePath}, out=${outputPath}, swap=${swapActiveTab})`);

		if (!outputPath || this.executeType !== ExecuteType.COMPILE) {
			return;
		}

		const outputUri = vscode.Uri.file(outputPath);
		const editor = vscode.window.activeTextEditor;
		const activeUri = editor?.document.uri.fsPath;
		const sourceUri = sourcePath ? vscode.Uri.file(sourcePath) : undefined;

		// Ya se está mostrando el compilado: no hay nada que hacer.
		if (activeUri === outputUri.fsPath) {
			this.log('already showing the compiled file, nothing to do');
			return;
		}

		// El swap temprano (tab sin nombre) ya sustituyó la pestaña durante el
		// diálogo de guardado; al terminar la compilación no se vuelve a tocar.
		if (this.temporarySourceSwapped) {
			this.log('swap temprano ya hecho: no se vuelve a tocar pestañas');
			return;
		}

		// Compilar desde la PESTAÑA VIRTUAL ya establecida: la pestaña activa
		// ES el compilado. Se conserva tal cual (el código que se compiló es el
		// que el usuario ve; re-dibujarlo o cerrarlo borraría sus cambios).
		const virtualUri = vscode.Uri.from({ scheme: SB4_VIRTUAL_SCHEME, path: `/${path.basename(outputPath)}` });
		if (editor && editor.document.uri.toString() === virtualUri.toString()) {
			this.log('la pestaña activa ya es la virtual del compilado, se conserva');
			return;
		}

		// El compilado (.scm/.cs) es binario: VS Code no lo abre como texto.
		// En lugar de eso se abre una pestaña VIRTUAL titulada como el destino
		// (main.scm) con el código que se estaba compilando (tab sin nombre:
		// el contenido temporal; fuente físico: el contenido en disco); el
		// binario real queda intacto.
		if (await isBinaryFile(outputPath)) {
			this.log(`output is binary (${path.basename(outputPath)}), using virtual tab`);

			let virtualContent = this.temporarySourceContent;
			if (virtualContent === undefined && sourcePath) {
				virtualContent = await fsp.readFile(sourcePath, 'utf-8').catch(() => undefined);
			}

			if (virtualContent !== undefined) {
				this.virtualDocProvider.setContent(virtualUri, virtualContent);
				// Recuerda el destino para recompilar desde la tab virtual sin diálogo.
				this.virtualDocProvider.setTarget(virtualUri, outputPath);
				this.log(`opening virtual tab ${virtualUri.toString()}`);

				// Cerrar PRIMERO la pestaña del fuente/sin nombre SIN diálogo:
				// una tab untitled está sucia y cerrarla preguntaría por guardar
				// y volvería el foco a ella. Como aquí AÚN es la pestaña activa,
				// se deshacen sus cambios hasta dejarla limpia (el contenido
				// real ya quedó en la pestaña virtual) y se cierra en silencio;
				// luego se abre main.scm: queda UNA sola pestaña, sin saltos.
				const sourceTabs = this.findSourceOrUntitledTabs(sourceUri, outputUri, editor, swapActiveTab);
				for (const tab of sourceTabs) {
					await this.closeTabSilently(tab);
				}

				try {
					const document = await vscode.workspace.openTextDocument(virtualUri);
					await vscode.window.showTextDocument(document, {
						preview: false,
						viewColumn: editor?.viewColumn ?? vscode.ViewColumn.Active
					});
					void vscode.languages.setTextDocumentLanguage(document, 'sannybuilder').then(() => {
					const editor = vscode.window.visibleTextEditors.find(e => e.document === document);
					if (editor) {
						SyntaxColoringProvider.getInstance().applyToEditor(editor);
					}
				}, () => { });
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					vscode.window.showWarningMessage(this.t('cb.openCompiledTabFailed', { message }));
					this.log(`open virtual tab ERROR: ${message}`);
				}
				return;
			}

			try {
				await vscode.commands.executeCommand('revealInExplorer', outputUri);
			} catch (err) {
				this.log(`revealInExplorer failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}

		try {
			for (const tab of this.findOldOutputTabs(outputUri)) {
				await vscode.window.tabGroups.close(tab, true);
			}

			const column = editor?.viewColumn ?? vscode.ViewColumn.Active;
			this.log(`opening ${outputUri.fsPath} in column ${column}`);
			await vscode.window.showTextDocument(outputUri, { preview: false, viewColumn: column });

			// El fuente ya no está activo; ahora sí puede cerrarse sin romper el foco.
			for (const tab of this.findSourceOrUntitledTabs(sourceUri, outputUri, editor, swapActiveTab)) {
				await vscode.window.tabGroups.close(tab, true);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showWarningMessage(this.t('cb.openCompiledFileFailed', { message }));
			this.log(`showCompiledOutput ERROR: ${message}`);
		}
	}

	private outputChannel?: vscode.OutputChannel;

	private log(message: string) {
		if (!this.outputChannel) {
			this.outputChannel = vscode.window.createOutputChannel('VB4 Compile');
		}
		this.outputChannel.appendLine(`[${new Date().toISOString()}] ${message}`);
	}

	/**
	 * Swap temprano de la tab sin nombre hacia la pestaña virtual del
	 * compilado. Se ejecuta justo después de que el usuario elige el destino
	 * en el diálogo de guardado: ahí la tab sin nombre es 100% la activa, así
	 * que `closeTabSilently` la limpia (vacía el buffer) con total fiabilidad
	 * y luego se abre main.scm de inmediato (el usuario ve su código mientras
	 * sanny compila en paralelo).
	 */
	private async swapUntitledToVirtualTab(editor: vscode.TextEditor, outputPath: string) {
		const virtualUri = vscode.Uri.from({ scheme: SB4_VIRTUAL_SCHEME, path: `/${path.basename(outputPath)}` });

		const tab = vscode.window.tabGroups.all
			.flatMap(group => group.tabs)
			.find(t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === editor.document.uri.toString());

		this.virtualDocProvider.setContent(virtualUri, editor.document.getText());
		this.virtualDocProvider.setTarget(virtualUri, outputPath);
		this.log(`early swap: closing source tab, opening virtual ${virtualUri.toString()}`);

		// Se limpia/cierra la previa MIENTRAS la tab sigue activa: el vaciado
		// del buffer solo voltea `tab.isDirty` en el workbench con la tab en
		// foco. El cierre es fuego-y-olvido (la disposición del untitled cuesta
		// ~2.5s) y la virtual se abre al instante después.
		if (tab) {
			await this.closeTabSilently(tab, true, true);
		}

		try {
			const document = await vscode.workspace.openTextDocument(virtualUri);
			await vscode.window.showTextDocument(document, {
				preview: false,
				viewColumn: editor.viewColumn ?? vscode.ViewColumn.Active
			});
			void vscode.languages.setTextDocumentLanguage(document, 'sannybuilder').then(() => {
					const editor = vscode.window.visibleTextEditors.find(e => e.document === document);
					if (editor) {
						SyntaxColoringProvider.getInstance().applyToEditor(editor);
					}
				}, () => { });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			vscode.window.showWarningMessage(this.t('cb.openCompiledTabFailed', { message }));
			this.log(`open virtual tab ERROR: ${message}`);
		}

		this.temporarySourceSwapped = true;
	}

	/**
	 * Cierra una tab SIN el diálogo de guardado:
	 * - `file` (fuente físico) ya viene limpio de `execute()` → cierre directo.
	 * - `untitled` / virtual sucia: 1) se VACÍA el buffer con un edit (el
	 *   modelo untitled marca limpio cuando queda en UNA línea de 0 chars →
	 *   `tabGroups.close` no pregunta); 2) si aún quedara sucia, undo hasta
	 *   vaciar (fallback histórico). Se audita contra `tab.isDirty` (estado
	 *   real del workbench, que puede diferir del `doc.isDirty` de la API).
	 * GARANTÍA: si la tab sigue sucia tras limpiar, NO se cierra (evita el
	 * diálogo), se conserva la pestaña y se avisa. El contenido ya está a
	 * salvo en la pestaña virtual / archivo temporal. Con `forceFocus` la tab
	 * se enfoca explícitamente antes de limpiar (útil para el swap temprano).
	 * Con `fireClose` el cierre se dispara SIN esperarlo (la disposición del
	 * editor untitled cuesta ~2.5s en el workbench; se abre la virtual en
	 * paralelo mientras la previa se cierra sola en background).
	 */
	private async closeTabSilently(tab: vscode.Tab, forceFocus = false, fireClose = false): Promise<void> {
		const input = tab.input;

		let uri: vscode.Uri | undefined;
		if (input instanceof vscode.TabInputText) {
			uri = input.uri;
		}

		if (uri && uri.scheme !== 'file') {
			try {
				const activeDoc = vscode.window.activeTextEditor?.document;
				const doc = (activeDoc && activeDoc.uri.toString() === uri.toString())
					? activeDoc
					: await vscode.workspace.openTextDocument(uri);

				let active = vscode.window.activeTextEditor?.document.uri.toString() === uri.toString();
				// El flip de `tab.isDirty` exige foco: si la tab objetivo está
				// sucia pero no es la activa y pedimos forceFocus, la enfocamos.
				if ((tab.isDirty || doc.isDirty) && !active && forceFocus) {
					await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
					active = true;
				}
				this.log(`closeTabSilently: scheme=${uri.scheme} docDirty=${doc.isDirty} tabDirty=${tab.isDirty} active=${active}`);

				if (doc.isDirty || tab.isDirty) {
					// VACIAR el buffer con un edit sobre la doc (funciona aunque
					// la tab NO sea la activa): en la práctica (tab atada a un
					// input stale restaurado) este edit es el que pone
					// `tab.isDirty` en false en el workbench → cierre sin diálogo.
					const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
					if (tab.isDirty && editor) {
						const range = new vscode.Range(
							doc.positionAt(0),
							doc.positionAt(doc.getText().length)
						);
						await editor.edit(edit => edit.delete(range));
					}
					if (tab.isDirty) {
						this.log(`closeTabSilently: after clear, docDirty=${doc.isDirty} tabDirty=${tab.isDirty}`);

						// Fallback undo SOLO si la tab sigue sucia Y es la activa
						// (el comando undo opera sobre el editor enfocado; si la
						// virtual ya tomó el foco, no aplica). El docDirty de la
						// API es irrelevante para el diálogo (evidencia: quedó
						// true y el cierre fue igualmente silencioso). Tope corto.
						let guard = 0;
						while (tab.isDirty && vscode.window.activeTextEditor?.document.uri.toString() === uri.toString() && guard < 30) {
							await vscode.commands.executeCommand('undo');
							await new Promise(resolve => setTimeout(resolve, 5));
							guard++;
						}
						if (guard > 0 || tab.isDirty) {
							this.log(`closeTabSilently: undo fallback guard=${guard} tabDirty=${tab.isDirty}`);
						}
					}
				}

				// NUNCA cerrar con el diálogo de guardado: si el workbench aún la
				// ve sucia, se conserva la tab (el código ya está a salvo en la
				// pestaña virtual / archivo temporal) y se avisa al usuario.
				if (tab.isDirty) {
					this.log(`closeTabSilently: TAB SIGUE SUCIA (tabDirty=true), se conserva la pestaña`);
					vscode.window.showWarningMessage(this.t('cb.keepTabInsteadOfPrompt'));
					return;
				}
			} catch (err) {
				this.log(`closeTabSilently cleanup error: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		try {
			const closeTask = vscode.window.tabGroups.close(tab, true);
			if (fireClose) {
				// El cierre del editor untitled cuesta ~2.5s en el workbench
				// (disposición del modelo, hot-exit). No lo esperamos: la
				// virtual se abre YA y en paralelo la previa cierra sola.
				this.log('closeTabSilently: tab close initiated (fuego y olvido)');
				void closeTask.then(
					ok => this.log(`closeTabSilently: background close done, ok=${ok}`),
					err => this.log(`closeTabSilently close error (fuego y olvido): ${err instanceof Error ? err.message : String(err)}`)
				);
			} else {
				await closeTask;
				this.log('closeTabSilently: tab closed via tabGroups.close');
			}
		} catch (err) {
			this.log(`closeTabSilently close error: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private findOldOutputTabs(outputUri: vscode.Uri): vscode.Tab[] {
		// Pestañas limpias que ya muestran el destino (normalmente en otra columna).
		const tabs: vscode.Tab[] = [];
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.isDirty) {
					continue;
				}
				if (tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === outputUri.fsPath) {
					tabs.push(tab);
				}
			}
		}
		return tabs;
	}

	private findSourceOrUntitledTabs(sourceUri: vscode.Uri | undefined, outputUri: vscode.Uri, editor: vscode.TextEditor | undefined, swapActiveTab: boolean): vscode.Tab[] {
		const activeDocUri = editor?.document.uri;

		const tabs: vscode.Tab[] = [];
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (!(tab.input instanceof vscode.TabInputText)) {
					continue;
				}
				// Nunca cerrar la pestaña del compilado recién abierto.
				if (outputUri && tab.input.uri.fsPath === outputUri.fsPath) {
					continue;
				}

				const isSourceTab = sourceUri && tab.input.uri.fsPath === sourceUri.fsPath;
				const isUntitledSwapped = swapActiveTab && activeDocUri && tab.input.uri.toString() === activeDocUri.toString();

				if (!isSourceTab && !isUntitledSwapped) {
					continue;
				}
				// La pestaña sin nombre sustituida se cierra aunque esté sucia;
				// un fuente guardado solo si está limpio.
				if (tab.isDirty && !isUntitledSwapped) {
					continue;
				}

				tabs.push(tab);
			}
		}
		return tabs;
	}

private handleProcessError(err: Error, reject: (reason?: any) => void) {
        vscode.window.showErrorMessage(this.t('cb.processError', { message: err.message }));
        reject(err);
    }
}