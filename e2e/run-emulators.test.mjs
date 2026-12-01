// Tests für buildCommand aus run-emulators.mjs (node --test, ohne Abhängigkeiten):
//   node --test e2e/run-emulators.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommand } from "./run-emulators.mjs";

const base = ["--only", "auth,firestore,functions", "--project", "demo-geschenke",
  "npx playwright test -c e2e/playwright.config.ts"];

test("ohne Zusatzargumente unverändert", () => {
  assert.equal(buildCommand(base),
    'firebase emulators:exec --only auth,firestore,functions --project demo-geschenke ' +
    '"npx playwright test -c e2e/playwright.config.ts"');
});

test("Zusatzargumente von npm run e2e -- <filter> gehen an den inneren Befehl", () => {
  const cmd = buildCommand([...base, "-g", "Login klappt", "--headed"]);
  assert.equal(cmd,
    'firebase emulators:exec --only auth,firestore,functions --project demo-geschenke ' +
    '"npx playwright test -c e2e/playwright.config.ts -g \\"Login klappt\\" --headed"');
});

test("ohne inneren Befehl (kein Argument mit Leerzeichen) bleibt alles bei firebase", () => {
  assert.equal(buildCommand(["--help"]), "firebase emulators:exec --help");
});
