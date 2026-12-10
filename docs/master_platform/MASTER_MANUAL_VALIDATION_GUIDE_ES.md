# Guía de Validación Manual para el Propietario del Proyecto — Plataforma Completa

**Proyecto:** Bethesda Worship Studio  
**Rama / Worktree:** `feat/master-automated-audio-to-music-platform` (`C:\dev\bws-wt\master-audio-platform`)  
**Objetivo:** Validar la experiencia intuitiva de un músico de iglesia sin conocimientos técnicos

---

## 1. Preparación e Inicio Local

1. Confirmar que **PostgreSQL** está activo en `127.0.0.1:5432` con la migración `0022` aplicada en la base de desarrollo (`cd C:\dev\bws-wt\master-audio-platform\backend; npm run migrate`).
2. Abrir dos terminales PowerShell e iniciar Backend (`:3001`) y Frontend (`:5173`):
   ```powershell
   cd C:\dev\bws-wt\master-audio-platform
   npm run dev:backend
   ```
   ```powershell
   cd C:\dev\bws-wt\master-audio-platform
   npm run dev:frontend
   ```
3. Abrir en el navegador **http://localhost:5173** e iniciar sesión con su cuenta de Director de Alabanza o Administrador.

---

## 2. Pruebas de Aceptación Funcional en Pantalla

### Escenario A — Conversión Automática de Audio en 1 Paso (Sin Botones Técnicos)
1. Abrir el convertidor musical (**"Convierte tu canción en material musical"**).
2. Confirmar que NO aparecen términos técnicos (`WS-AUDIO-01/02/03`, `DSP`, `NOT_GENERATABLE`, `REVIEW_REQUIRED`, ni botones manuales de "Preservar Audio").
3. Arrastrar **`El Dios de Lo Imposible.mp3`** (o **`El Señor Esta en Este Lugar.mp3`**) sobre la zona principal.
4. **Verificar:**
   - El procesamiento arranca inmediatamente tras soltar el archivo.
   - Si hace doble clic o sube el mismo archivo mientras está procesándose, el sistema no duplica el trabajo.
   - La barra muestra las etapas amigables en español (*Recibiendo tu canción → Analizando la música → Identificando instrumentos y acordes → Preparando partituras y cifrados → Organizando el material para el atril → Tu material musical está listo*).
   - Si recarga la página (`F5`) durante la espera, el progreso activo se restaura automáticamente.
   - Puede cancelar y reintentar sin perder la grabación original.

### Escenario B — Apertura Directa en el Atril Digital e Instrumentos
1. Al finalizar el procesamiento, hacer clic directamente en **"📖 Abrir en Atril Digital"** (sin aprobar ni exportar manualmente nada antes).
2. Cambiar entre **Voz Principal**, **Guitarra**, **Piano**, **Bajo** y **Batería**, y alternar los modos de lectura disponibles (**Partitura**, **Cifrado con Letra / Armónico**, **Tablatura**).
3. Activar el **Autoscroll** en modo lectura y confirmar que solo avanza el área de la partitura sin desplazar toda la ventana de la aplicación.

### Escenario C — Biblioteca de Canciones y Revisión Musical Amigable
1. Regresar al convertidor y abrir la pestaña **"📚 Biblioteca de canciones"**.
2. Probar la barra de búsqueda y los filtros (**Todas**, **Listas**, **En proceso**, **Por revisar**).
3. Entrar a **"✏️ Revisar música"** en una canción procesada:
   - Ajustar tonalidad, tempo (BPM), un acorde por compás, nombre de sección y agregar letra verificada.
   - Hacer clic en **"💾 Guardar cambios y actualizar materiales"** y comprobar al reabrir el Atril que el cambio se refleja inmediatamente sin haber borrado la grabación original.

### Escenario D — Ingesta Universal (OGG, MIDI, MusicXML, ChordPro, TAB, TXT, PDF)
1. Subir un archivo `.mid`, `.musicxml`, `.tab`, `.txt` y un `.pdf` visual (`HEME AQUÍ, SEÑOR.pdf`).
2. Confirmar que `.mid` no arroja `UNSUPPORTED_FORMAT`, `.txt` abre como **Letra Sola**, `.tab` conserva trastes reales y `.pdf` se abre honestamente como documento visual con autoscroll funcional.
