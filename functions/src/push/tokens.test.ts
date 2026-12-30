import type { Firestore } from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";
import { loadTokensByUid } from "./tokens";

function fakeDb(docs: Record<string, Record<string, unknown> | undefined>) {
  const requested: string[][] = [];
  const db = {
    doc: (path: string) => ({ path }),
    getAll: async (...refs: { path: string }[]) => {
      requested.push(refs.map((r) => r.path));
      return refs.map((r) => {
        const id = r.path.split("/")[1];
        const data = docs[id];
        return { id, exists: data !== undefined, data: () => data };
      });
    },
  };
  return { db: db as unknown as Firestore, requested };
}

describe("loadTokensByUid", () => {
  it("liefert die Token-Keys je UID, UIDs ohne Doc oder ohne Tokens fehlen", async () => {
    const { db } = fakeDb({
      u1: { "tok-a": { ua: "x" }, "tok-b": { ua: "y" } },
      u2: {},
    });
    await expect(loadTokensByUid(db, ["u1", "u2", "u3"], "g1")).resolves.toEqual({ u1: ["tok-a", "tok-b"] });
  });

  it("wirft über 500 Geräten je Gruppe, statt zu kürzen", async () => {
    const devices = (n: number, prefix: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, {}]));
    const { db } = fakeDb({ u1: devices(300, "a"), u2: devices(200, "b"), u3: devices(1, "c") });
    expect(Object.values(await loadTokensByUid(db, ["u1", "u2"], "g1")).flat()).toHaveLength(500);
    await expect(loadTokensByUid(db, ["u1", "u2", "u3"], "g1")).rejects.toThrow("g1");
  });

  it("liest jede UID nur einmal und ohne UIDs gar nicht", async () => {
    const { db, requested } = fakeDb({ u1: { t: {} } });
    await loadTokensByUid(db, ["u1", "u1", ""], "g1");
    expect(requested).toEqual([["pushTokens/u1"]]);
    await expect(loadTokensByUid(db, [], "g1")).resolves.toEqual({});
    expect(requested).toHaveLength(1);
  });
});
