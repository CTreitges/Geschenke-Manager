import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryFirestore } from "../../test/memoryFirestore";
import { runBirthdayReminders, type ReminderMail } from "./reminderJob";

const TODAY = new Date(2026, 11, 24, 9);
// 60 Tage nach TODAY.
const DUE = "02-22";
const healthy = { name: "Zoe", birthday: DUE, email: "zoe@example.org" };

const logged: string[] = [];
const original = { log: console.log, error: console.error, warn: console.warn };
beforeEach(() => {
  logged.length = 0;
  const capture = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? a.stack : JSON.stringify(a))).join(" "));
  console.log = capture;
  console.error = capture;
  console.warn = capture;
});
afterEach(() => Object.assign(console, original));

function setup(persons: Record<string, Record<string, unknown>>, extra: Record<string, Record<string, unknown>> = {}) {
  const store = memoryFirestore({ "groups/a": {}, "groups/b": {}, ...persons, ...extra });
  const sent: ReminderMail[] = [];
  const run = (send = async (m: ReminderMail) => void sent.push(m)) => runBirthdayReminders(store.db, send, TODAY);
  return { ...store, sent, run };
}

describe("runBirthdayReminders", () => {
  it("verschickt fällige Erinnerungen genau einmal je Stufe und Jahr", async () => {
    const { docs, sent, run } = setup({ "groups/b/persons/zoe": healthy });
    await run();
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "zoe@example.org", name: "Zoe", daysLeft: 60, personId: "zoe", groupId: "b" });
    expect(docs.get(`magic_tokens/${sent[0].magicToken}`)).toMatchObject({ groupId: "b", personId: "zoe" });
  });

  const broken: [string, Record<string, unknown>][] = [
    ["email ist eine Zahl", { ...healthy, email: 42 }],
    ["birthday ist eine Zahl", { ...healthy, birthday: 1990 }],
    ["birthday ist eine Liste", { ...healthy, birthday: ["02-22"] }],
    ["name ist ein Objekt", { ...healthy, name: { first: "A" } }],
    ["notificationsSent ist ein Text", { ...healthy, notificationsSent: "x" }],
  ];
  it.each(broken)("ein kaputter Eintrag hält die anderen nicht auf: %s", async (_name, person) => {
    const { sent, run } = setup({ "groups/a/persons/kaputt": person, "groups/b/persons/zoe": healthy });
    await run();
    expect(sent.map((m) => m.personId)).toContain("zoe");
    expect(sent.every((m) => typeof m.to === "string" && typeof m.name === "string")).toBe(true);
  });

  it("eine während des Laufs gelöschte Person hält die anderen nicht auf", async () => {
    const { docs, run } = setup({ "groups/a/persons/weg": { ...healthy, name: "Weg" }, "groups/b/persons/zoe": healthy });
    const names: string[] = [];
    await run(async (m) => {
      names.push(m.name);
      docs.delete("groups/a/persons/weg");
    });
    expect(names).toEqual(["Weg", "Zoe"]);
  });

  it("ein Versandfehler bleibt ungemerkt, damit der nächste Lauf es erneut versucht", async () => {
    const { docs, run } = setup({ "groups/a/persons/ada": { ...healthy, name: "Ada" }, "groups/b/persons/zoe": healthy });
    const result = await run(async (m) => {
      if (m.name === "Ada") throw new Error("550 mailbox unknown");
    });
    expect(result.queued).toBe(1);
    expect(docs.get("groups/a/persons/ada")).not.toHaveProperty("notificationsSent");
    expect(docs.get("groups/b/persons/zoe")).toHaveProperty("notificationsSent");
  });

  it("schreibt Personen gelöschter Gruppen nicht mehr an", async () => {
    // "weg" hat kein Gruppen-Dokument mehr, bei "a" läuft die Löschung noch.
    const { sent, run } = setup(
      { "groups/weg/persons/rest": healthy, "groups/a/persons/ada": healthy, "groups/b/persons/zoe": healthy },
      { "_deletedGroups/a": { deletedAt: 1 } },
    );
    await run();
    expect(sent.map((m) => m.groupId)).toEqual(["b"]);
  });

  it("schreibt nur an genau eine Adresse je Person", async () => {
    const { sent, run } = setup({ "groups/a/persons/viele": { ...healthy, email: "a@example.org, b@example.org" } });
    await run();
    expect(sent).toEqual([]);
    expect(logged.join("\n")).toMatch(/groups\/a\/persons\/viele\S* skipped/);
    expect(logged.join("\n")).not.toContain("example.org");
  });

  it("schreibt je Eintrag nur eine Protokollzeile, auch bei Umbruch in der ID", async () => {
    // Hier ohne die JSON-Umwandlung des Mitschnitts oben.
    const lines: string[] = [];
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    console.warn = console.error;
    const { run } = setup({
      "groups/a/persons/x\nfalsche Zeile": { ...healthy, email: "ungültig" },
      "groups/b/persons/y\nfalsche Zeile": healthy,
    });
    await run(async () => {
      throw new Error("kaputt");
    });
    expect(lines).toHaveLength(2);
    expect(lines.join("")).not.toContain("\n");
  });

  it("schreibt bei einem Versandfehler keine Adresse ins Protokoll", async () => {
    const { run } = setup({ "groups/b/persons/zoe": healthy });
    await run(async () => {
      throw Object.assign(new Error("550 <zoe@example.org> unknown"), { responseCode: 550 });
    });
    expect(logged.join("\n")).toContain("550");
    expect(logged.join("\n")).not.toContain("zoe@example.org");
  });
});
