import { CONFIG, DETECT_LANG_FILE_PATTERNS, SB4_SCRIPT_EXTENSIONS, SB4_SOURCE_MARKERS, Singleton, readJsonFile } from '@utils';
import * as path from 'path';
import * as vscode from 'vscode';
import { TextDocument } from 'vscode';

export class LanguageManager extends Singleton {
    private readonly SYNTAX_FOLDER = 'syntax';
    private context!: vscode.ExtensionContext;

    public init(context: vscode.ExtensionContext) {
        this.context = context;

        this.applyColors();
        this.detectFileLanguage();
    }

    private async applyColors() {
        const colorsPath = path.join(this.context.extensionPath, this.SYNTAX_FOLDER, 'sb4.tm-colors.json');
        const colors = await readJsonFile(colorsPath);

        if (colors?.textMateRules) {
            await vscode.workspace.getConfiguration().update(
                'editor.tokenColorCustomizations',
                colors,
                vscode.ConfigurationTarget.Global
            );
        }
    }

    private detectFileLanguage() {
        const wantsSannybuilder = function (doc: TextDocument) {
            if (doc.languageId === CONFIG.LANGUAGE_SELECTOR.language) {
                return false;
            }
            if (doc.languageId !== 'plaintext' && doc.languageId !== 'unknown') {
                return false;
            }

            const text = doc.getText();

            for (const regex of DETECT_LANG_FILE_PATTERNS) {
                if (!regex.test(text)) {
                    continue;
                }

                return true;
            }

            return false;
        };

        // Un script SB4 cuya extensión quedó EN MANOS de otra extensión (p. ej.
        // el `.cs` que el C# de VS Code se lleva antes que `sannybuilder`). Solo
        // se rescata si el contenido es realmente un script SB: jamás se le
        // roba un archivo legítimo de la otra extensión. Se esnifan las primeras
        // líneas (las directivas/`script_name` viven arriba) para no pagar el
        // texto completo en cada tecla.
        const rescueLostSb4Script = function (doc: TextDocument): void {
            if (doc.uri.scheme !== 'file' || doc.isUntitled) {
                return;
            }
            if (doc.languageId === CONFIG.LANGUAGE_SELECTOR.language || doc.languageId === 'plaintext' || doc.languageId === 'unknown') {
                return;
            }

            const ext = path.extname(doc.uri.fsPath).toLowerCase();
            if (!SB4_SCRIPT_EXTENSIONS.includes(ext)) {
                return;
            }

            const text = doc.lineCount <= 64
                ? doc.getText()
                : doc.getText(new vscode.Range(0, 0, 64, 0));

            // Un archivo con firma clara de otra extensión NO se rescata aunque
            // tenga un marcador suelto (p. ej. un `.cs` con `$PLAYER_ACTOR` en un
            // comentario): la que pierde es esa extensión, no sannybuilder.
            if (/(^|[\r\n])\s*(using\s+\w+;|namespace\s+\w+|(?:public\s+|internal\s+|ref\s+)?(?:class|struct|interface|enum)\s+\w+|#region|\.section\b|\.globl\b)/i.test(text)) {
                return;
            }

            if (!SB4_SOURCE_MARKERS.some(regex => regex.test(text))) {
                return;
            }

            vscode.languages.setTextDocumentLanguage(doc, CONFIG.LANGUAGE_SELECTOR.language).then(
                () => undefined,
                () => {
                    // el documento pudo cerrarse antes de completar el cambio
                }
            );
        };

        const detect = function (doc: TextDocument) {
            rescueLostSb4Script(doc);
            if (!wantsSannybuilder(doc)) {
                return;
            }

            vscode.languages.setTextDocumentLanguage(doc, CONFIG.LANGUAGE_SELECTOR.language);
        };

        vscode.workspace.onDidOpenTextDocument(doc => detect(doc));
        vscode.workspace.onDidChangeTextDocument(e => detect(e.document));

        vscode.workspace.textDocuments.forEach(doc => detect(doc));
    }
}