# Changelog

Todas las notas de las versiones de **Visual Builder 4** viven acá. El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.0.0/).

## [Unreleased]

### Corregido

- **El compilador propio ya reproduce byte a byte el `main.txt` real**: el proyecto de
  Stranded Deep genera un `main.scm` de 450 717 B y un `script.img` de 63 488 B
  idénticos a los de Sanny Builder 4.2.0, incluidos los scripts externos y el header.
- **`break` dentro de un `switch`**: ahora salta al final del bucle más cercano (o al
  final del `switch` si no hay bucle) y no duplica el salto de cierre del `case`.
- **Comandos/miembros duplicados de la biblioteca**: cuando el mismo nombre existe en
  varias extensiones, se usa la última definición, igual que Sanny Builder. Corrige,
  por ejemplo, `Pad.IsKeyJustPressed` (`2080` en vez de `0E3D`).
- **Arrays locales con nombre** (`float arr[3]`): `arr[0]` y `...arr` usan locales
  contiguos como en Sanny Builder; el índice dinámico conserva el formato clásico.

## [0.2.0] — 2026-10-30

### Añadido

- **Compilador y descompilador propios (F6/F7)**: en GTA SA (`sa_sbl`) la extensión
  ya no necesita `sanny.exe` para compilar ni descompilar. El backend nuevo
  (`sb4.compiler.backend`, por defecto `own`) escribe el binario y el `script.img`
  directamente, sin proceso externo ni esperas a que se asiente la escritura, y los
  errores se marcan en la línea real que reporta el parser. Si elegís `sanny` o el
  modo no es `sa_sbl`, se sigue usando Sanny Builder como respaldo.

- **Report de compilación**: la ventanita "Report" de Sanny Builder ahora vive en
  VS Code. Un chip en la barra de estado resume cada compilación (MAIN size, misión
  más grande, scripts externos, espacio de variables globales, header, fuente
  embebido y tiempo) y el comando **VB4: Mostrar report de compilación** abre el
  historial completo en el canal `VB4 Compile Report`.

- **Compatibilidad con GTA 1.0 clásico dentro de los modos SBL** (SA y VC): los
  scripts que usan los nombres de método del intérprete clásico compilan sin
  cambios en `sa_sbl` y `vc_sbl`. Ejemplo: `AudioStream.PerformAction(...)`
  resolvía a `Unknown directive` porque SBL llama `SetState` a ese mismo opcode.
  La capa traduce **nombres a opcodes** y es aditiva: no cambia, no renombra y no
  pierde ningún miembro nativo de SBL, y todo lo que no tiene equivalente
  (propiedades, `Model`) sigue dando su error normal. La genera la extensión sola
  al arrancar, en su propio `globalStorage`, sin escribir en la instalación de
  Sanny Builder.

- **Burbuja (Bubble)** (`Ctrl+Alt+B`): pestaña movible, sin menú de guardado, que
  funciona como una consola de líneas para guardar opcodes, variables y fragmentos
  de código por proyecto. Se puede copiar, cortar y pegar línea por línea; el
  contenido se autoguarda y se restaura al reabrir. Las líneas se pueden
  reordenar arrastrando, y hacer clic en el placeholder (o Enter en la última
  línea) agrega un slot vacío. Colorea la sintaxis SBL y Legacy (opcodes,
  parámetros, variables, clases, strings…) siguiendo el tema activo y se
  actualiza cuando cambiás de tema.

- **Categoría de color `opcodes`**: los nombres de opcode SBL/Legacy (`wait`,
  `load_scene`, `create_char`…) y su código numérico (`0005:`, `004D:`) ahora
  tienen su propia categoría, separada de `commands` (métodos de clase) y de
  `plainText`. Está incluida en el tema por defecto, en el Theme Creator, en la
  importación de temas y en la Burbuja.

### Corregido

- **Los colores personalizados de `keywordsIf`, `keywordsSwitch`, `keywordsLoop`,
  `keywordsBoolean` y `plainText` no se aplicaban**: el lector del `.ini` pasaba
  las claves a minúsculas (`keywordsif`) y después buscaba la categoría con
  camelCase (`keywordsIf`), así que ignoraba esos valores. Ahora la categoría se
  resuelve sin distinguir mayúsculas, tanto al leer el tema activo como al
  importar un tema de SB4. También se aplica el estilo (por ejemplo, la negrita)
  que el tema por defecto define para esos keywords.

- **`handle` no siempre se coloreaba como variable**: cuando se usaba fuera de
  una declaración o coincidía con una palabra clave, caía en la categoría de
  keywords. Ahora `handle` se detecta como variable en todas sus formas,
  incluidas las declaraciones `int handle` y `handle: int`.

- **Los temas viejos no tenían la categoría `opcodes`**: al separarla de
  `plainText`, los temas creados antes del cambio mostraban los opcodes con el
  color por defecto (`#DCDCAA`). Ahora la extensión completa los `.ini` de temas
  con las categorías que falten (sin tocar el tema activo), la plantilla por
  defecto se genera completa y la importación de temas incluye todas las
  categorías.

- **El error de compilación marcaba la línea equivocada y te echaba al principio
  del archivo**: Sanny Builder no siempre da la línea real del error (hay
  fuentes vacías a las que les reporta la línea 8), y el subrayado acababa en la
  línea 0, la del banner de comentarios. Ahora cada error se busca **por el
  código que Sanny señala** dentro de tu script, así que el subrayado cae en la
  línea exacta aunque Sanny se haya equivocado de número.

- **`Unknown directive AudioStream.PerformAction(...)` (y cualquier otro nombre
  clásico dentro de un modo SBL)**: la capa que traduce los nombres del intérprete
  clásico a los de Sanny se registra en un archivo de Sanny Builder que la propia
  aplicación puede reescribir al guardar sus ajustes; cuando esa línea se perdía,
  la traducción desaparecía y todos los nombres clásicos dejaban de reconocerse.
  Ahora F6 comprueba la capa antes de compilar y la vuelve a poner si falta, sin
  depender de reiniciar la ventana.

- **F6 podía dar un falso «éxito» y entregar al juego un binario de relleno**:
  `sanny.exe` sale siempre con código 0 y, cuando falla, aun así escribe un `.bin`
  de relleno con cabecera SBF válida, así que la espera de evidencia lo tomaba por
  una compilación buena. Ahora F6 **corta antes de compilar** si el fuente no tiene
  ninguna sentencia (vacío, solo comentarios o solo directivas `{$CLEO}`), espera a
  que el `compile.log` tenga contenido real antes de fiarse de él, y **reintenta
  Sanny una vez** si la compilación no deja evidencia. El relleno nunca llega al juego.

- **F6 fallaba con «Sanny Builder no generó el archivo de salida» al recompilar una
  pestaña `main.scm` restaurada**: la pestaña virtual conservaba su destino de
  compilación pero había perdido el código, así que se volcaba un fuente **vacío**
  a un temporal. Ahora F6 corta antes de compilar y explica qué pasó (código perdido al
  recargar, o script vacío); si la pestaña sí tiene código, el caché se regenera solo.
  Además ya no se reabre en cada arranque la pestaña virtual sin contenido.

- **F7 descompilaba el binario en vez del fuente que el propio binario lleva
  embebido**: al descompilar un script CLEO se perdían comentarios, nombres de
  label y declaraciones con tipo. Ahora se lee el fuente real del binario y, si no
  lo lleva, se sigue usando la salida del CLI.

## [0.1.0] — 2026-09-21

Primera versión pública probada contra Sanny Builder 4 (modo `sa_sbl`, GTA SA).

### Añadido

- **Compilar/Descompilar (F6/F7)** con detección de éxito por **evidencia** (no
  por la presencia del `compile.log`): espera las señales concluyentes del
  proceso y reporta errores reales con diagnóstico por línea sobre TU archivo.
- **Rollback del binario** en compilaciones fallidas: si sanny escribe un
  binario roto, se restaura la versión buena anterior desde un backup temporal.
- **Merge de cámara** (`Ctrl+Alt+M`): convierte dos grupos clásicos
  `015F`/`0160` (posición + point) en el equivalente CLEO `0936`/`0920`,
  tomando la duración y la suavidad de `sb4.camera.*`.
- **Sanny Builder Library** (`Ctrl+Alt+L`): abre la biblioteca
  (https://library.sannybuilder.com) en la sección del GTA activo, validando
  siempre el dominio confiable.
- **Inserción de coordenadas y ángulo** del jugador (`Ctrl+Shift+C`,
  `Ctrl+Shift+E`) dentro de métodos de clase (separadas por coma) o en estilo
  opcode clásico (separadas por espacio).
- **Búsqueda de opcodes** (`Ctrl+Alt+2`), **expandir opcode** (F1, expande y
  cicla por la familia), **rellenar parámetros con Tab** y **formato SBL
  canónico** (`{XXXX:}`, salida `int handle =`, sin `[var …]` jamás).
- **Coloreo sintáctico incremental** por línea, con 18 categorías de color,
  variables declaradas con tipo, números negativos, `and/or`, keywords de
  `if/switch/loop`, y 2 motores de tema (importar tema `.ini` de SB4 o
  crear el tuyo con preview en vivo).
- **UI traducible**: `en`/`es` incorporados + importar/exportar idiomas
  nuevos (`VB4: Import UI Texts` / `VB4: Export UI Texts`). Webview de
  ajustes con selector de idioma, tema y fuentes.
- **Soporte .fxt**: encoding Windows-1252 forzado (adiós mojibake), guardia
  de corrupción, diagnóstico de entradas largas y de espacio final,
  `Ctrl+Shift+Enter` para la entrada siguiente y **protección al compilar/
  descompilar** (los `.fxt` no son código: se avisa y se bloquea).
- **Autosave** de la pestaña reciente + restauración de pestañas virtuales
  entre sesiones (caché en disco).
- **Loop/while sin `wait`**: diagnóstico asíncrono por línea (no bloquea el
  coloreo) que avisa cuando un loop puede colgar el juego.
- **F8**: lanza el juego con Quick Loading (oculta los videos de intro y los
  restaura al salir). **F9**: empaqueta el VSIX de la extensión.
- Configuración `sb4.language`, `sb4.autosave.*`, `sb4.camera.*`,
  `sb4.coords.*`, `sb4.openGame.*` y más.

### Documentación

- `README.md` reescrito con las funciones reales de VB4.
- `CHANGELOG.md` con `[Keep a Changelog]`.

### Desarrolladores

- `npm run compile` → `tsc --release` + `tsc-alias`; build del VSIX con
  `vsce package` (`vscode:prepublish`).
- Nueva carpeta propia de datos (`getExtensionThemesDir`): los temas viven en
  el `globalStorage` de la extensión, no en la instalación de Sanny Builder.
- Harness de validación (`sim-*.cjs`, `sb4-cycle-test.js`) para probar la
  lógica sin VS Code.

## [0.0.1] — 2026-09-18

Lanzamiento inicial del fork (basado en sb4-vscode de NoPressF): F6 compila,
F7 descompila, F8 abre el juego, F1 expande opcodes, selección de carpeta SB4
y de versión GTA, coloreo básico y búsqueda de opcodes.
