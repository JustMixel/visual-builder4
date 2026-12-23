/*
 * M0/M2 — Harness de comparación (ver `compilador-propio.md` §6, M0).
 *
 * Uso:
 *   node gen-goldens.cjs                 regenera TODOS los golden desde sanny
 *   node gen-goldens.cjs 16 17 18        solo los fixtures cuyo nombre contenga eso
 *   node gen-goldens.cjs --verify        comprueba que los goldens existen, que su
 *                                        hash coincide con el manifest guardado y que
 *                                        no hay goldens huerfanos sin fixture
 *
 * Compila cada fixture de ./fixtures con sanny (SB4, modo sa_sbl) y guarda el
 * binario en ./golden. sanny escribe sus archivos ~1s DESPUÉS de salir del
 * proceso, asi que se espera a que el output quede estable (mtime) igual que
 * hace la extension (`command-base.ts`).
 *
 * Cada golden es la referencia byte-exacta que el emisor propio debe reproducir
 * (regla §8: nunca hardcodear una constante binaria sin un golden que la respalde).
 *
 * Un run PARCIAL (con filtros) conserva las entradas del manifest de los demas
 * fixtures: regenerar 4 goldens no puede invalidar la referencia de los otros 15.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { findSanny, compileSource, includeFragments } = require('./sanny.cjs');

const HARNESS = __dirname;
const FIXTURES_DIR = path.join(HARNESS, 'fixtures');
const GOLDEN_DIR = path.join(HARNESS, 'golden');

/**
 * Nombre del golden a partir del fixture: mismo basename con la extension del
 * contenedor. La extension se deduce del propio fuente, asi que anadir un
 * fixture no obliga a tocar ninguna tabla:
 *   `{$CLEO .cs}`                                    -> `.cs`
 *   `{$CLEO .cm}` / `.csa` / `.cs3` / `.cs4`         -> esa extension
 *   `DEFINE MISSIONS` (main.scm) o `{$EXTERNAL}`    -> `.scm`
 */
function goldenNameFor(fixture) {
  const text = fs.readFileSync(path.join(FIXTURES_DIR, fixture), 'utf-8');
  const base = fixture.replace(/\.script$/i, '');
  const cleo = /\{\s*\$CLEO\s+(\.\w+)/i.exec(text);
  if (cleo) return base + cleo[1].toLowerCase();
  if (/^\s*DEFINE\s+MISSIONS/im.test(text)) return base + '.scm';
  if (/\$EXTERNAL/i.test(text)) return base + '.scm';
  return base + '.cs';
}

function listFixtures() {
  return fs.readdirSync(FIXTURES_DIR).filter((name) => /\.script$/i.test(name)).sort();
}

/** Fixtures a (re)generar en este run: todos, o solo los que casan con un filtro. */
function selectFixtures(filters) {
  const all = listFixtures();
  if (!filters.length) return all;
  return all.filter((name) => filters.some((needle) => name.includes(needle)));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Nombre del golden de `script.img` para un fixture (`26_x.scm` -> `26_x.img`). */
function imageNameFor(outName) {
  return outName.replace(/\.[^.]+$/, '') + '.img';
}

async function compileFixture(fixture, sanny, extraFiles) {
  const outName = goldenNameFor(fixture);
  fs.mkdirSync(GOLDEN_DIR, { recursive: true });
  const result = await compileSource({
    exe: sanny,
    source: fs.readFileSync(path.join(FIXTURES_DIR, fixture)),
    outExt: path.extname(outName).replace(/^\./, ''),
    extraFiles
  });
  if (!result.ok) return { fixture, ok: false, reason: result.reason };
  fs.copyFileSync(result.out, path.join(GOLDEN_DIR, outName));
  // sanny escribe `script.img` junto al `main.scm` cuando hay scripts externos (o
  // `EXTERNAL_SCRIPTS 0`, que deja solo el stub AAA); se guarda como golden tambien.
  let image = null;
  const producedImage = path.join(result.dir, 'script.img');
  if (fs.existsSync(producedImage)) {
    const imageName = imageNameFor(outName);
    fs.copyFileSync(producedImage, path.join(GOLDEN_DIR, imageName));
    const imageBytes = fs.readFileSync(producedImage);
    image = { name: imageName, size: imageBytes.length, sha256: sha256(imageBytes) };
  }
  return { fixture, ok: true, size: result.bytes.length, sha256: sha256(result.bytes), golden: outName, image };
}

async function main() {
  const args = process.argv.slice(2);
  const verify = args.includes('--verify');
  const filters = args.filter((arg) => !arg.startsWith('--'));

  const sanny = findSanny();
  if (!sanny) {
    console.error('NO SE ENCUENTRA sanny.exe — define SANNY_EXE con la ruta al ejecutable.');
    process.exit(2);
  }
  console.log(`sanny: ${sanny}`);

  const fixtures = filters.length ? selectFixtures(filters) : listFixtures();
  if (!fixtures.length) {
    console.error(`ningun fixture casa con ${filters.join(' ')}`);
    process.exit(2);
  }

  if (verify) {
    const manifestPath = path.join(GOLDEN_DIR, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      console.log('VERIFY: no hay manifest.json — regenera con `node gen-goldens.cjs`');
      process.exit(1);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    let failures = 0;
    for (const fixture of fixtures) {
      const outName = goldenNameFor(fixture);
      const entry = manifest.fixtures[fixture];
      const goldenPath = path.join(GOLDEN_DIR, outName);
      if (!entry) {
        console.log(`  [FALTA] ${fixture} no esta en el manifest`);
        failures++;
        continue;
      }
      if (!fs.existsSync(goldenPath)) {
        console.log(`  [FALTA] golden ${outName}`);
        failures++;
        continue;
      }
      const cur = sha256(fs.readFileSync(goldenPath));
      if (cur !== entry.sha256) {
        console.log(`  [DRIFT] ${fixture} cambio respecto al manifest (${entry.size}B -> ${fs.statSync(goldenPath).size}B)`);
        failures++;
      }
      if (entry.image) {
        const imagePath = path.join(GOLDEN_DIR, entry.image.name);
        if (!fs.existsSync(imagePath)) {
          console.log(`  [FALTA] golden ${entry.image.name}`);
          failures++;
        } else if (sha256(fs.readFileSync(imagePath)) !== entry.image.sha256) {
          console.log(`  [DRIFT] ${fixture} script.img cambio respecto al manifest`);
          failures++;
        }
      }
    }
    const orphans = fs
      .readdirSync(GOLDEN_DIR)
      .filter((name) => /\.(cs|scm|cm|csa|csi|s|img)$/i.test(name))
      .filter((name) => !fixtures.some((f) => {
        const outName = goldenNameFor(f);
        return outName === name || imageNameFor(outName) === name;
      }));
    for (const orphan of orphans) {
      console.log(`  [SOBRA] golden ${orphan} sin fixture`);
      failures++;
    }
    console.log(failures === 0
      ? `VERIFY OK — ${fixtures.length} goldens integros (${manifest.sannyVersion})`
      : `VERIFY: ${failures} problema(s)`);
    process.exit(failures === 0 ? 0 : 1);
  }

  const results = [];
  const extraFiles = includeFragments(FIXTURES_DIR);
  for (const fixture of fixtures) {
    const r = await compileFixture(fixture, sanny, extraFiles);
    results.push(r);
    console.log(`  ${r.ok ? 'OK  ' : 'FAIL'} ${fixture} -> ${r.ok ? `${r.golden} (${r.size}B)` : r.reason}`);
  }

  const manifestPath = path.join(GOLDEN_DIR, 'manifest.json');
  const previous = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    : { fixtures: {} };
  const manifest = {
    generated_at: new Date().toISOString(),
    sanny,
    sannyVersion: previous.sannyVersion || 'SB4 (header "SANNY BUILDER 4.2.0")',
    // Se parte del manifest anterior: un run con filtros no puede perder las entradas
    // de los fixtures que no ha recompilado.
    fixtures: Object.assign({}, previous.fixtures)
  };
  for (const r of results) {
    if (r.ok) {
      const entry = { golden: r.golden, size: r.size, sha256: r.sha256 };
      if (r.image) entry.image = r.image;
      manifest.fixtures[r.fixture] = entry;
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.log(`\n${failed.length} fixture(s) fallaron: ${failed.map((f) => f.fixture).join(', ')}`);
    process.exit(1);
  }
  console.log(`\n${results.length} goldens generados OK en golden/.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
