/*
 * M2 — Localizador de `sanny.exe` y runner de la CLI, compartido por los scripts
 * del harness (`gen-goldens.cjs`, `verify-f7.cjs`).
 *
 * El harness se puede ejecutar en maquinas donde SB4 esta instalado en rutas
 * distintas, asi que en vez de hardcodear `E:\Sanny Builder 4` se busca:
 *   1. la variable de entorno `SANNY_EXE`
 *   2. `%LOCALAPPDATA%\Sanny Builder 4` y los subdirectorios de `%ProgramFiles%`
 *   3. una carpeta `Sanny Builder 4` en la raiz de cada unidad
 *
 * `SB4_DATA` permite forzar el directorio `data` si el install esta separado.
 *
 * Quirks de la CLI que ya costaron tiempo (ver `compilador-propio.md` §1):
 *   - sanny escribe sus ficheros ~1s DESPUÉS de cerrar el proceso: el evento
 *     `close` no es señal de fin de escritura.
 *   - `compile.log` no siempre se crea en exito.
 *   - nunca ejecutar dos sanny a la vez: compilan bien en serie.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { createLookup } = require('../core/lookup');

const SANNY_BIN = 'sanny.exe';
const DATA_SUBDIRS = ['sa_sbl'];

/*
 * Ajustes de `data/settings.ini` de los que depende la paridad de los goldens.
 * Medido 2026-10 (matriz sobre los fixtures 03/37/43): el drift del oraculo era
 * `CustomNames::UseCustomVariables=0` (asigna la primera DMA a un slot libre bajo:
 * `$PLAYER_ACTOR` -> 6 en vez de 202) y `Compiler::CheckLocalVariables=0` (el campo
 * `D` de MISSIONS sale 0 en vez del mayor local, y `$20000` se trata como nombre DMA
 * en vez de indice numerico -> el header no se dimensiona: 1173 B vs 80355 B).
 * El harness los fuerza antes de cada corrida y restaura el contenido original al
 * salir (salvo `SANNY_KEEP_SETTINGS=1`).
 */
const REQUIRED_SETTINGS = {
  'Compiler::AddExtraInfo': '1',
  'Compiler::CheckLocalVariables': '1',
  'CustomNames::UseCustomVariables': '1',
};
let settingsSnapshot = null;
let settingsRestoreHooked = false;

function isSanny(file) {
  try {
    return fs.statSync(file).isFile() && path.basename(file).toLowerCase() === SANNY_BIN;
  } catch (_) {
    return false;
  }
}

/** Carpetas donde puede vivir un install de SB4, en orden de prioridad. */
function candidateRoots() {
  const out = [];
  const push = (dir) => { if (dir && out.indexOf(dir) === -1) out.push(dir); };
  push(path.join(process.env.LOCALAPPDATA || '', 'Sanny Builder 4'));
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    if (process.env[key]) push(path.join(process.env[key], 'Sanny Builder 4'));
  }
  push(path.join(os.homedir(), 'Sanny Builder 4'));
  for (const drive of 'CDEFGHI'.split('')) {
    push(`${drive}:\\Sanny Builder 4`);
    push(`${drive}:\\Program Files\\Sanny Builder 4`);
  }
  return out.filter((dir) => dir && fs.existsSync(dir));
}

function findSanny() {
  if (process.env.SANNY_EXE && isSanny(process.env.SANNY_EXE)) return process.env.SANNY_EXE;
  for (const root of candidateRoots()) {
    const bin = path.join(root, SANNY_BIN);
    if (isSanny(bin)) return bin;
  }
  return null;
}

/** `data/<mode>` del install, o null si el directorio no trae la biblioteca. */
function dataDir(mode) {
  const roots = process.env.SB4_DATA ? [process.env.SB4_DATA] : candidateRoots();
  for (const root of roots) {
    const dir = path.join(root, 'data', mode);
    if (fs.existsSync(path.join(dir, 'sa.json'))) return dir;
  }
  return null;
}

/**
 * Ruta del juego instalado (`GamePath` de `data/settings.ini`), de donde salen los
 * `.ide` de modelos. `SANNY_GAME` la fuerza. Se elige el ULTIMO `GamePath` que tenga
 * `data/vehicles.ide` y `data/peds.ide` (el ini puede traer varias entradas).
 */
function findGamePath() {
  if (process.env.SANNY_GAME && fs.existsSync(process.env.SANNY_GAME)) return process.env.SANNY_GAME;
  let ini = null;
  for (const root of candidateRoots()) {
    const file = path.join(root, 'data', 'settings.ini');
    if (fs.existsSync(file)) { ini = file; break; }
  }
  if (!ini) return null;
  let best = null;
  for (const raw of fs.readFileSync(ini, 'latin1').split(/\r?\n/)) {
    const match = /^\s*GamePath\s*=\s*(.+?)\s*$/i.exec(raw);
    if (!match) continue;
    const dir = match[1];
    if (fs.existsSync(path.join(dir, 'data', 'vehicles.ide')) && fs.existsSync(path.join(dir, 'data', 'peds.ide'))) best = dir;
  }
  return best;
}

/** `data/settings.ini` del install que se esta usando, o null. */
function findSettingsIni() {
  for (const root of candidateRoots()) {
    const file = path.join(root, 'data', 'settings.ini');
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function restoreSettings() {
  if (settingsSnapshot == null) return;
  try {
    fs.writeFileSync(settingsSnapshot.file, settingsSnapshot.text, 'latin1');
  } catch (_) {
    /* install de solo lectura: no hay nada que restaurar */
  }
  settingsSnapshot = null;
}

/**
 * Fuerza `REQUIRED_SETTINGS` en `settings.ini` antes de invocar a sanny. El snapshot
 * original se toma la PRIMERA vez y se restaura en el `exit` del proceso (salvo
 * `SANNY_KEEP_SETTINGS=1`). Sanny puede reescribir el ini entre corridas, asi que se
 * vuelve a aplicar en cada compilacion/descompilacion.
 */
function ensureSettings() {
  const file = findSettingsIni();
  if (!file) return;
  let text;
  try {
    text = fs.readFileSync(file, 'latin1');
  } catch (_) {
    return;
  }
  if (settingsSnapshot == null) {
    settingsSnapshot = { file, text };
    if (!settingsRestoreHooked && !process.env.SANNY_KEEP_SETTINGS) {
      settingsRestoreHooked = true;
      process.on('exit', restoreSettings);
    }
  }
  const eol = text.indexOf('\r\n') !== -1 ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let changed = false;
  for (const [key, value] of Object.entries(REQUIRED_SETTINGS)) {
    const re = new RegExp('^\\s*' + escapeRegExp(key) + '\\s*=');
    const index = lines.findIndex((line) => re.test(line));
    if (index === -1) {
      lines.push(key + '=' + value);
      changed = true;
    } else if (lines[index].trim() !== key + '=' + value) {
      lines[index] = key + '=' + value;
      changed = true;
    }
  }
  if (!changed) return;
  try {
    fs.writeFileSync(file, lines.join(eol), 'latin1');
  } catch (_) {
    /* install de solo lectura: sanny usara lo que haya */
  }
}

/**
 * Indice de datos (`sa.json` + `SCM.INI` + enums + constantes) del install, cacheado
 * por modo: `sa.json` pesa 1.8 MB y cada verificador corre en su propio proceso.
 *
 * Se pasa a `core/writer.js` con `compile(source, { lookup })`. Sin install devuelve
 * un indice VACIO en vez de petar: lo que no se puede resolver da un error de
 * compilacion explicito, no un TypeError.
 */
const LOOKUP_CACHE = new Map();
function dataLookup(mode) {
  const key = mode || 'sa_sbl';
  if (!LOOKUP_CACHE.has(key)) {
    LOOKUP_CACHE.set(key, createLookup({ dataDir: dataDir(key), gamePath: findGamePath() }));
  }
  return LOOKUP_CACHE.get(key);
}

/**
 * Espera a que el fichero aparezca y su mtime se estabilice (~600 ms sin cambios).
 * Es la unica forma fiable de saber que sanny termino de escribir: el `close` del
 * hijo llega antes (ver cabecera).
 */
function waitForStable(filePath, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    let lastMtime = 0;
    let stableSince = 0;
    const tick = () => {
      try {
        const st = fs.statSync(filePath);
        if (st.mtimeMs !== lastMtime) {
          lastMtime = st.mtimeMs;
          stableSince = Date.now();
        }
        if (lastMtime !== 0 && Date.now() - stableSince > 600) {
          return resolve(true);
        }
      } catch (_) {
        // aun no escrito
      }
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 60);
    };
    tick();
  });
}

/**
 * Ejecuta sanny y espera a que termine (sin comprobar ficheros).
 *
 * `timeoutMs` es obligatorio en la practica: el descompilador de sanny se CUELGA
 * con algunos binarios (main.scm, .cs con `var`, arrays o bucles — ver
 * `compilador-propio.md` §6, nota operativa de M0) y sin este corte el harness se
 * queda esperando para siempre. `timedOut` distingue "cuelgue" de "fallo".
 */
async function runSanny(exe, args, timeoutMs = 60000) {
  const wait = lastRunEndedAt + INTER_RUN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) { /* ya muerto */ }
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr, timedOut }); });
  });
  lastRunEndedAt = Date.now();
  return result;
}

function tempDir(prefix) {
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now().toString(36)}`);
}

/**
 * Fragmentos de `<fixturesDir>/include/**` para sembrar el dir temporal de sanny:
 * resuelve `{$INCLUDE}` relativo al fuente, asi que hay que copiar los fragmentos con
 * la MISMA estructura (`include/<resto>`). Devuelve `{ nombreRelativo: Buffer }`.
 */
function includeFragments(fixturesDir) {
  const root = path.join(fixturesDir, 'include');
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else out[`include/${rel}`] = fs.readFileSync(full);
    }
  };
  walk(root, '');
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `sanny.exe` es de instancia unica y escribe sus ficheros ~1s DESPUES del `close`
 * (ver cabecera), asi que encadenar compilaciones seguidas sin respiradero falla de
 * forma intermitente: el proceso nuevo choca con el anterior todaviaClosing y no
 * escribe nada. Con un hueco de 500 ms entre invocaciones desaparece; el retry cubre
 * el resto. Sin esto la matriz de operadores sale con huecos aleatorios.
 */
const INTER_RUN_GAP_MS = 500;
let lastRunEndedAt = 0;

/**
 * Compila un fuente con sanny y devuelve el binario (o null si no lo escribio).
 * @param {object} opts `{ exe, mode, source, outExt, timeoutMs, extraFiles }`
 *   `extraFiles` es un mapa `nombreRelativo -> contenido` que se escribe en el mismo
 *   directorio que `source.txt`: sanny resuelve `{$INCLUDE}` relativo al fuente, asi
 *   que los fragmentos tienen que vivir junto a el.
 */
async function compileSource(opts) {
  const exe = opts.exe || findSanny();
  if (!exe) throw new Error('no se encuentra sanny.exe (define SANNY_EXE)');
  ensureSettings();
  const ext = (opts.outExt || 'cs').replace(/^\./, '');
  const dir = tempDir('luna-sanny');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, 'source.txt');
  const out = path.join(dir, `out.${ext}`);
  fs.writeFileSync(src, Buffer.isBuffer(opts.source) ? opts.source : String(opts.source), 'utf-8');
  for (const [name, data] of Object.entries(opts.extraFiles || {})) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }

  const args = ['--no-splash', '--mode', opts.mode || 'sa_sbl', '--compile', src, out];
  const attempts = opts.retries === undefined ? 3 : opts.retries + 1;
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const run = await runSanny(exe, args, opts.timeoutMs || 30000);
    if (run.timedOut) {
      last = { ok: false, reason: 'sanny se cuelgo compilando', code: run.code, dir, src, out, attempts: attempt };
      break; // un cuelgue no se arregla reintentando
    }
    if (await waitForStable(out, 15000)) {
      return { ok: true, bytes: fs.readFileSync(out), dir, src, out, code: run.code, attempts: attempt };
    }
    last = { ok: false, reason: 'sanny no escribio el output', code: run.code, dir, src, out, stderr: run.stderr, attempts: attempt };
    try { fs.unlinkSync(out); } catch (_) { /* nunca se creo */ }
  }
  return last;
}

/**
 * Descompila un binario con sanny (el F7 de la GUI) y devuelve el texto.
 *
 * OJO: el descompilador de sanny se cuelga con algunos binarios (main.scm y .cs
 * con `var`, arrays o bucles). Por eso `timeoutMs` corta el proceso y el
 * llamador trata `timedOut` como "sin oraculo", no como fallo del lector.
 */
async function decompileBinary(opts) {
  const exe = opts.exe || findSanny();
  if (!exe) throw new Error('no se encuentra sanny.exe (define SANNY_EXE)');
  ensureSettings();
  const dir = tempDir('luna-sanny-dec');
  fs.mkdirSync(dir, { recursive: true });
  // La extension del INPUT importa: sanny deduce el formato de ella y con ella
  // decide como escribir la primera linea del fuente (`{$CLEO .cs}` vs `{$CLEO
  // .bin}`). Un `.bin` hace que F7 invierta el modo de compilacion.
  const ext = (opts.ext || 'cs').replace(/^\./, '');
  const bin = path.join(dir, `input.${ext}`);
  const out = path.join(dir, 'out.txt');
  fs.writeFileSync(bin, opts.bytes);
  const timeoutMs = opts.timeoutMs || 30000;
  const run = await runSanny(exe, ['--no-splash', '--mode', opts.mode || 'sa_sbl', '--decompile', bin, out], timeoutMs);
  if (run.timedOut) {
    if (fs.existsSync(out)) fs.unlinkSync(out);
    return { ok: false, timedOut: true, reason: 'sanny se cuelgo descompilando', dir, bin, out };
  }
  const ok = await waitForStable(out, 15000);
  if (!ok) return { ok: false, reason: 'sanny no escribio la descompilacion', dir, bin, out, code: run.code };
  return { ok: true, text: fs.readFileSync(out, 'latin1'), dir, bin, out, code: run.code };
}

module.exports = {
  findSanny,
  dataDir,
  dataLookup,
  findGamePath,
  waitForStable,
  runSanny,
  compileSource,
  decompileBinary,
  ensureSettings,
  tempDir,
  isSanny,
  includeFragments,
};
