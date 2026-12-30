import { FieldValue, Firestore, type Query } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { memoryFirestore } from "../test/memoryFirestore";
import { eachDocByGroup, groupBudget, GroupTooLargeError, PAGE_SIZE, readGroupDocs } from "./paging";

const docs = (path: string, count: number, data: Record<string, unknown> = {}) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`${path}/d${String(i).padStart(4, "0")}`, data]));

describe("groupBudget", () => {
  it("zählt Docs und Größe, auch verschachtelt und in Feldnamen", () => {
    const text = "x".repeat(40);
    for (const data of [{ a: text }, { a: { b: [text] } }, { [text]: 1 }, { a: new Uint8Array(40) }]) {
      expect(() => groupBudget("g", { docs: 9, bytes: 160 })(data)).toThrow(GroupTooLargeError);
      expect(() => groupBudget("g", { docs: 9, bytes: 300 })(data)).not.toThrow();
    }
    const spend = groupBudget("g", { docs: 2, bytes: 1000 });
    spend({});
    spend(undefined);
    expect(() => spend({})).toThrow(GroupTooLargeError);
  });

  it("zählt auch leere Werte, Vektoren und Referenzen nach ihrer Größe", () => {
    const ref = new Firestore({ projectId: "demo-geschenke" }).doc(`a/${"x".repeat(2000)}`);
    const vector = FieldValue.vector(Array(1000).fill(0));
    for (const data of [{ a: Array(1000).fill("") }, { a: Array(1000).fill(null) }, { a: ref }, { a: vector }]) {
      expect(() => groupBudget("g", { docs: 9, bytes: 2000 })(data)).toThrow(GroupTooLargeError);
    }
  });

  it("verträgt Werte, die auf sich selbst verweisen (Referenzen des SDK)", () => {
    class Ref {
      self = this;
    }
    expect(() => groupBudget("g")({ ref: new Ref() })).not.toThrow();
  });
});

describe("readGroupDocs", () => {
  it.each([0, 1, PAGE_SIZE - 1, PAGE_SIZE, PAGE_SIZE + 1, 9 * PAGE_SIZE])("liest %i Docs vollständig und je einmal", async (n) => {
    const { db } = memoryFirestore(docs("groups/a/persons", n), { maxDocsPerGet: PAGE_SIZE });
    const read = await readGroupDocs(db.collection("groups/a/persons"), "a");
    expect(new Set(read.map((d) => d.id)).size).toBe(n);
    expect(read).toHaveLength(n);
  });

  it("wirft bei Überschreitung, statt zu kürzen", async () => {
    const { db } = memoryFirestore(docs("groups/a/persons", 5, { name: "x".repeat(100) }));
    const query = db.collection("groups/a/persons");
    await expect(readGroupDocs(query, "a", { docs: 4, bytes: 9999 })).rejects.toThrow(GroupTooLargeError);
    await expect(readGroupDocs(query, "a", { docs: 9, bytes: 400 })).rejects.toThrow(GroupTooLargeError);
    expect(await readGroupDocs(query, "a", { docs: 5, bytes: 9999 })).toHaveLength(5);
  });
});

describe("eachDocByGroup", () => {
  async function visited(seed: Record<string, Record<string, unknown>>, limit: number, skipAt?: string) {
    const { db } = memoryFirestore(seed, { maxDocsPerGet: PAGE_SIZE });
    const seen: Record<string, number> = {};
    await eachDocByGroup(
      db,
      db.collectionGroup("persons") as Query,
      async (doc, groupId) => {
        seen[groupId ?? "-"] = (seen[groupId ?? "-"] ?? 0) + 1;
        if (doc.ref.path === skipAt) return "skip-group";
        return undefined;
      },
      { docs: limit, bytes: 1_000_000 },
    );
    return seen;
  }

  it("besucht alle Docs, auch außerhalb von groups/", async () => {
    const seed = { ...docs("groups/a/persons", 45), ...docs("groups/b/persons", 20), ...docs("persons", 3) };
    expect(await visited(seed, 100)).toEqual({ a: 45, b: 20, "-": 3 });
  });

  it("springt hinter eine zu große Gruppe, ohne ähnlich benannte auszulassen", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const seed = {
      ...docs("groups/abc/persons", 90),
      ...docs("groups/abc-/persons", 2),
      ...docs("groups/abc-1/persons", 2),
      ...docs("groups/abc0/persons", 2),
      ...docs("groups/abcd/persons", 2),
    };
    expect(await visited(seed, 30)).toEqual({ abc: 30, "abc-": 2, "abc-1": 2, abc0: 2, abcd: 2 });
    vi.restoreAllMocks();
  });

  it("zählt neu gelesene Docs nach einem Sprung nicht doppelt", async () => {
    // a und b liegen auf derselben Seite, b hat genau so viele Docs wie erlaubt.
    const seed = { ...docs("groups/a/persons", 2), ...docs("groups/b/persons", 4) };
    expect(await visited(seed, 4, "groups/a/persons/d0000")).toEqual({ a: 1, b: 4 });
  });

  it("besucht die Docs vor der Grenze, auch wenn die Seite danach zu groß ist", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const big = { x: Array(20_000).fill("") }; // über 1 MB nach groupBudget
    const seed = { "groups/a/persons/a": {}, "groups/a/persons/b": big, "groups/a/persons/c": {}, ...docs("groups/b/persons", 2) };
    expect(await visited(seed, 100)).toEqual({ a: 1, b: 2 });
    vi.restoreAllMocks();
  });

  it("überspringt den Rest der Gruppe, wenn der Aufrufer es verlangt", async () => {
    const seed = { ...docs("groups/a/persons", 50), ...docs("groups/b/persons", 2) };
    expect(await visited(seed, 100, "groups/a/persons/d0002")).toEqual({ a: 3, b: 2 });
  });
});
