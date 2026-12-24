import { describe, expect, it } from "vitest";
import { memoryFirestore, type MemoryFirestoreOptions } from "../test/memoryFirestore";
import { archiveChange } from "./archiveChange";
import { requireMember, runCreateGroup, runDeleteGroup } from "./groups";
import { runJoinGroup } from "./join";
import { issueMagicToken, redeemMagicToken } from "./mail/magicToken";

// Vorbestand-Hash aus password.test.ts.
const SALT = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const PASSWORD = "Geburtstag-2024!";
const HASH = "bfee48192a56b61a5847648795768402dc2e7ee086a6a8b34a9c4bfa22e78356";
const NOW = Date.UTC(2026, 11, 24, 9);
const DAY = 86_400_000;

const group = () => ({
  "groups/g1": { defaultBudget: 10, createdAt: NOW - 30 * DAY },
  "groups/g1/_meta/auth": { salt: SALT, hash: HASH, version: 1 },
  "groups/g1/members/ana": { uid: "ana" },
  "groups/g1/persons/p1": { name: "Ben", birthday: "02-20", email: "ben@example.org" },
  "groups/g1/gifts/x1": { status: "open", title: "Buch" },
});

function setup(initial: Record<string, Record<string, unknown>> = group(), options: MemoryFirestoreOptions = {}) {
  // Lösch-Trigger laufen in echt erst nach recursiveDelete.
  const events: { path: string; before: Record<string, unknown> }[] = [];
  const store = memoryFirestore(initial, { onDelete: (path, before) => events.push({ path, before }), ...options });
  const runTriggers = async () => {
    for (const { path, before } of events.splice(0)) {
      const [, groupId, collectionId, docId, ...deeper] = path.split("/");
      if (!docId || deeper.length) continue;
      await archiveChange(store.db, { groupId, collectionId, docId, before, after: undefined });
    }
  };
  const under = (prefix: string) => [...store.docs.keys()].filter((k) => k.startsWith(prefix));
  return { ...store, runTriggers, under };
}

describe("Gruppe löschen", () => {
  it("lässt keine Kopien im Archiv zurück, auch wenn die Trigger später laufen", async () => {
    const { db, runTriggers, under } = setup();
    await runDeleteGroup(db, "ana", "g1", PASSWORD);
    await runTriggers();
    expect(under("groups/g1")).toEqual([]);
  });

  it("schreibt auch dann keine Kopie, wenn die Löschung während des Archivierens beginnt", async () => {
    const { db, under } = setup(group(), {
      beforeTransaction: (docs) => {
        for (const k of [...docs.keys()]) if (k.startsWith("groups/g1")) docs.delete(k);
        docs.set("_deletedGroups/g1", { deletedAt: NOW });
      },
    });
    await archiveChange(db, {
      groupId: "g1",
      collectionId: "persons",
      docId: "p1",
      before: { name: "Ben" },
      after: { name: "Benni" },
    });
    expect(under("groups/g1")).toEqual([]);
  });

  it.each(["groups/g1/persons/p1", "groups/g1/members/ana", "groups/g1/_meta/auth"])(
    "lässt sich nach einem Abbruch bei %s ohne Reste an Personendaten beenden",
    async (failAt) => {
      let failed = false;
      const { db, under } = setup(group(), {
        onDelete: (path) => {
          if (failed || path !== failAt) return;
          failed = true;
          throw new Error("DEADLINE_EXCEEDED");
        },
      });
      await expect(runDeleteGroup(db, "ana", "g1", PASSWORD)).rejects.toThrow("DEADLINE_EXCEEDED");
      if (failAt.includes("/persons/")) {
        expect(under("groups/g1/gifts/")).toHaveLength(1);
        await expect(runDeleteGroup(db, "ana", "g1", PASSWORD)).resolves.toEqual({ ok: true });
        expect(under("groups/g1")).toEqual([]);
      }
      expect([...under("groups/g1/persons/"), ...under("groups/g1/gifts/")]).toEqual([]);
    },
  );

  it("archiviert einzelne Löschungen in lebenden Gruppen weiter", async () => {
    const { db, list } = setup();
    await archiveChange(db, {
      groupId: "g1",
      collectionId: "persons",
      docId: "p1",
      before: { name: "Ben" },
      after: undefined,
    });
    expect(Object.values(list("groups/g1/_archive"))).toMatchObject([
      { collection: "persons", docId: "p1", op: "delete", data: { name: "Ben" } },
    ]);
  });

  it("löscht nichts bei falschem Passwort und sperrt die ID dann auch nicht", async () => {
    const { db, docs, under } = setup();
    await expect(runDeleteGroup(db, "ana", "g1", "falsch")).rejects.toMatchObject({ code: "permission-denied" });
    expect(docs.has("groups/g1/persons/p1")).toBe(true);
    expect(under("_deletedGroups/")).toEqual([]);
  });
});

describe("ID einer gelöschten Gruppe", () => {
  it("lässt sich nicht neu anlegen", async () => {
    const { db, under } = setup();
    await runDeleteGroup(db, "ana", "g1", PASSWORD);
    await expect(runCreateGroup(db, { uid: "neu" }, "g1", "anderes")).rejects.toMatchObject({ code: "already-exists" });
    expect(under("groups/g1")).toEqual([]);
  });

  it("lässt sich auch nicht neu anlegen, wenn von früher noch Reste darunter liegen", async () => {
    const { db, docs } = setup({ "groups/alt/_archive/a1": { data: { name: "Ben" } } });
    await expect(runCreateGroup(db, { uid: "neu" }, "alt", "pw")).rejects.toMatchObject({ code: "already-exists" });
    expect(docs.has("groups/alt/members/neu")).toBe(false);
    // Bestehende Reste bleiben unangetastet.
    expect(docs.has("groups/alt/_archive/a1")).toBe(true);
  });

  it("nimmt keinen Beitritt mehr an, der während der Löschung läuft", async () => {
    let transactions = 0;
    const { db, docs } = setup(group(), {
      // 1. Transaktion: Versuch zählen; danach beginnt die Löschung.
      beforeTransaction: (d) => {
        if (++transactions === 2) d.set("_deletedGroups/g1", { deletedAt: NOW });
      },
    });
    await expect(runJoinGroup(db, { uid: "neu" }, "g1", PASSWORD)).rejects.toMatchObject({ code: "not-found" });
    expect(docs.has("groups/g1/members/neu")).toBe(false);
  });
});

describe("Mail-Link", () => {
  it("führt nicht mehr in eine gelöschte Gruppe", async () => {
    const { db, under } = setup();
    const token = await issueMagicToken(db, "g1", "p1", NOW);
    await runDeleteGroup(db, "ana", "g1", PASSWORD);
    await expect(redeemMagicToken(db, "neu", token, NOW + 1)).rejects.toMatchObject({ code: "not-found" });
    expect(under("groups/g1")).toEqual([]);
  });

  it("führt nicht in eine Gruppe, die es ohne Sperrvermerk nicht mehr gibt", async () => {
    const { db, under } = setup({});
    const token = await issueMagicToken(db, "weg", "p1", NOW);
    await expect(redeemMagicToken(db, "neu", token, NOW + 1)).rejects.toMatchObject({ code: "not-found" });
    expect(under("groups/weg")).toEqual([]);
  });

  it("führt nicht in eine neuere Gruppe gleicher ID", async () => {
    const { db, docs } = setup({ "groups/g1": { createdAt: NOW + DAY } });
    const token = await issueMagicToken(db, "g1", "p1", NOW);
    await expect(redeemMagicToken(db, "neu", token, NOW + 2 * DAY)).rejects.toMatchObject({ code: "not-found" });
    expect(docs.has("groups/g1/members/neu")).toBe(false);
  });

  it("funktioniert für lebende Gruppen genau einmal", async () => {
    const { db, docs } = setup();
    const token = await issueMagicToken(db, "g1", "p1", NOW);
    await expect(redeemMagicToken(db, "neu", token, NOW + 1)).resolves.toEqual({ groupId: "g1", personId: "p1" });
    expect(docs.get("groups/g1/members/neu")).toMatchObject({ uid: "neu", viaMagicLink: true });
    await expect(redeemMagicToken(db, "neu2", token, NOW + 2)).rejects.toMatchObject({ code: "failed-precondition" });
  });

  it("lässt vorhandene Felder eines Mitglieds stehen", async () => {
    const { db, docs } = setup();
    docs.set("groups/g1/members/ana", { uid: "ana", notifyStack: true });
    const token = await issueMagicToken(db, "g1", "p1", NOW);
    await redeemMagicToken(db, "ana", token, NOW + 1);
    expect(docs.get("groups/g1/members/ana")).toMatchObject({ notifyStack: true, viaMagicLink: true });
  });
});

describe("Gruppe anlegen", () => {
  it("legt Gruppe, Passwort-Hash und Mitglied an", async () => {
    const { db, docs } = setup({});
    await expect(runCreateGroup(db, { uid: "ana" }, "neu", PASSWORD, NOW)).resolves.toEqual({ ok: true });
    expect(docs.get("groups/neu")).toEqual({ defaultBudget: 10, darkMode: true, createdAt: NOW });
    await expect(requireMember(db, "neu", "ana")).resolves.toBeUndefined();
    await expect(runJoinGroup(db, { uid: "ben" }, "neu", PASSWORD)).resolves.toEqual({ ok: true });
  });

  it("überschreibt eine gleichzeitig angelegte Gruppe nicht", async () => {
    let created = false;
    const { db, docs } = setup({}, {
      // Die andere Anfrage gewinnt, während hier der Hash berechnet wird.
      beforeTransaction: (d) => {
        if (created || d.has("groups/neu")) return;
        if (![...d.keys()].some((k) => k.startsWith("_rateLimits/create"))) return;
        created = true;
        d.set("groups/neu", { createdAt: 1 });
      },
    });
    await expect(runCreateGroup(db, { uid: "ana" }, "neu", PASSWORD, NOW)).rejects.toMatchObject({ code: "already-exists" });
    expect(docs.get("groups/neu")).toEqual({ createdAt: 1 });
    expect(docs.has("groups/neu/members/ana")).toBe(false);
  });

  it("begrenzt neue Gruppen je Client-IP", async () => {
    const { db, under } = setup();
    // Vergebene IDs zählen mit und kosten im Test keine Passwort-Berechnung.
    for (let i = 0; i < 30; i++) {
      const attempt = runCreateGroup(db, { uid: `u${i}`, ip: "203.0.113.9" }, "g1", "pw", NOW);
      await expect(attempt).rejects.toMatchObject({ code: "already-exists" });
    }
    const next = runCreateGroup(db, { uid: "u30", ip: "203.0.113.9" }, "neu", "pw", NOW);
    await expect(next).rejects.toMatchObject({ code: "resource-exhausted" });
    expect(under("groups/neu")).toEqual([]);
    await expect(runCreateGroup(db, { uid: "x", ip: "198.51.100.7" }, "andere", "pw", NOW)).resolves.toEqual({ ok: true });
  });
});
