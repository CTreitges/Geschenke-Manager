// Startet `firebase emulators:exec <Argumente>` mit FUNCTIONS_DISCOVERY_TIMEOUT=90
// (Sekunden). Hintergrund: Das Laden von functions/lib dauert auf langsamen
// Rechnern länger als die 10 s Standard-Frist – dann fehlen die Functions im
// Emulator und jeder Login scheitert. Plattformunabhängig ohne cross-env:
//   node e2e/run-emulators.mjs --only firestore --project demo-geschenke "npx vitest run"
// Ein schon gesetzter Wert in der Umgebung hat Vorrang.
// Argumente nach dem inneren Befehl (`npm run e2e -- -g "Login"`) hängt das Skript an
// den inneren Befehl an, nicht an firebase (Test: node --test e2e/run-emulators.test.mjs).

import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

// firebase ist unter Windows eine .cmd-Datei → nur über die Shell startbar.
// Argumente mit Leerzeichen (der auszuführende Befehl) daher selbst quoten.
const quote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/** Befehlszeile für die Shell; das erste Argument mit Leerzeichen ist der innere Befehl. */
export function buildCommand(args) {
  const inner = args.findIndex((a) => /\s/.test(a));
  const parts = [...args];
  if (inner >= 0 && inner < args.length - 1) {
    const extra = args.slice(inner + 1).map(quote).join(" ");
    parts.splice(inner, args.length - inner, `${args[inner]} ${extra}`);
  }
  return ["firebase", "emulators:exec", ...parts].map(quote).join(" ");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = { ...process.env, FUNCTIONS_DISCOVERY_TIMEOUT: process.env.FUNCTIONS_DISCOVERY_TIMEOUT || "90" };
  const child = spawn(buildCommand(process.argv.slice(2)), { stdio: "inherit", env, shell: true });
  child.on("error", (e) => {
    console.error("[run-emulators] firebase ließ sich nicht starten:", e.message);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
