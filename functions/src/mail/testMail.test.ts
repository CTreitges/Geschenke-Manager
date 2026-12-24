import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryFirestore } from "../../test/memoryFirestore";
import { runTestMail, type TestMail } from "./testMail";

const NOW = Date.UTC(2026, 11, 24, 9);
const DAY = 86_400_000;
const BEN = { name: "Ben", email: "ben@example.org" };

const logged: string[] = [];
const original = { log: console.log, error: console.error };
beforeEach(() => {
  logged.length = 0;
  const capture = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? a.stack : JSON.stringify(a))).join(" "));
  console.log = capture;
  console.error = capture;
});
afterEach(() => Object.assign(console, original));

function setup(person: Record<string, unknown> = BEN) {
  const store = memoryFirestore({ "groups/g1": {}, "groups/g1/persons/p1": person });
  const sent: TestMail[] = [];
  let send = async (m: TestMail) => void sent.push(m);
  const mail = (uid = "ana", ip?: string, personId = "p1", now = NOW) => {
    store.docs.set(`groups/g1/members/${uid}`, { uid });
    return runTestMail(store.db, { uid, ip }, "g1", personId, (m) => send(m), now);
  };
  const failWith = (err: Error) => {
    send = async () => {
      throw err;
    };
  };
  /** Wie viele von n Aufrufen gehen durch? */
  const count = async (n: number, call: (i: number) => Promise<unknown>) => {
    const codes: string[] = [];
    for (let i = 0; i < n; i++) await call(i).then(() => codes.push("ok"), (e: { code: string }) => codes.push(e.code));
    expect(codes.filter((c) => c !== "ok").every((c) => c === "resource-exhausted")).toBe(true);
    return codes.filter((c) => c === "ok").length;
  };
  return { ...store, sent, mail, failWith, count };
}

describe("runTestMail", () => {
  it("schickt eine Mail mit gültigem Link an die hinterlegte Adresse", async () => {
    const { docs, sent, mail } = setup();
    await expect(mail()).resolves.toEqual({ ok: true });
    expect(sent).toMatchObject([{ to: "ben@example.org", name: "Ben" }]);
    expect(docs.get(`magic_tokens/${sent[0].magicToken}`)).toMatchObject({ groupId: "g1", personId: "p1" });
  });

  it("lehnt Aufrufer ab, die nicht Mitglied sind", async () => {
    const { db, sent } = setup();
    await expect(runTestMail(db, { uid: "fremd" }, "g1", "p1", async () => {}, NOW)).rejects.toMatchObject({ code: "permission-denied" });
    expect(sent).toEqual([]);
  });

  it("beachtet die Abmeldung", async () => {
    const { sent, mail } = setup({ ...BEN, emailOptIn: false });
    await expect(mail()).rejects.toMatchObject({ code: "failed-precondition" });
    expect(sent).toEqual([]);
  });

  it.each(["a@example.org,b@example.org", "a@example.org; b@example.org", "Ben <a@example.org>", "team:a@example.org;", "ohne-at", "a@ex\nample.org", "\u0001ben@example.org", 42])(
    "nimmt nur genau eine Adresse an: %j",
    async (email) => {
      const { docs, sent, mail } = setup({ ...BEN, email });
      await expect(mail()).rejects.toMatchObject({ code: "failed-precondition" });
      expect(sent).toEqual([]);
      expect([...docs.keys()].some((k) => k.startsWith("magic_tokens/"))).toBe(false);
    },
  );

  it("kürzt den Namen und lässt keine Links oder Umbrüche durch", async () => {
    const { sent, mail } = setup({ ...BEN, name: `Ben\r\n\r\nhttps://example.com/x www.example.net ${"y".repeat(500)}` });
    await mail();
    expect([...sent[0].name].length).toBeLessThanOrEqual(60);
    expect(sent[0].name).not.toMatch(/[\r\n/:]|\.\S/);
  });

  it("lässt normale Namen unverändert", async () => {
    for (const name of ["Ben", "Dr. Müller-Lüdenscheidt", "Zoë & Ana", "O'Neill"]) {
      const { sent, mail } = setup({ ...BEN, name });
      await mail();
      expect(sent[0].name).toBe(name);
    }
  });

  it("begrenzt je Nutzer und gibt am nächsten Tag wieder frei", async () => {
    const { docs, mail, count } = setup();
    // Verschiedene Empfänger, damit nur die Nutzer-Grenze greift.
    for (let i = 0; i < 10; i++) docs.set(`groups/g1/persons/q${i}`, { name: "Q", email: `q${i}@example.org` });
    expect(await count(10, (i) => mail("ana", undefined, `q${i}`))).toBe(5);
    expect(await count(1, () => mail("ana", undefined, "q9", NOW + DAY))).toBe(1);
  });

  it("begrenzt je Client-IP, auch mit wechselnden Nutzern", async () => {
    const { docs, mail, count } = setup();
    for (let i = 0; i < 20; i++) docs.set(`groups/g1/persons/q${i}`, { name: "Q", email: `q${i}@example.org` });
    expect(await count(20, (i) => mail(`u${i}`, "203.0.113.9", `q${i}`))).toBe(10);
  });

  it("begrenzt je Empfänger über alle Nutzer, auch bei anderer Schreibweise", async () => {
    const { docs, mail, count } = setup();
    ["ben@example.org", "BEN@example.org", "b.en+1@example.org", " ben@Example.org ", "ben@example．org"].forEach((email, i) =>
      docs.set(`groups/g1/persons/q${i}`, { name: "Q", email }),
    );
    expect(await count(5, (i) => mail(`u${i}`, undefined, `q${i}`))).toBe(3);
  });

  it("begrenzt die Summe aller Test-Mails am Tag", async () => {
    const { docs, mail, count } = setup();
    for (let i = 0; i < 60; i++) docs.set(`groups/g1/persons/q${i}`, { name: "Q", email: `q${i}@example.org` });
    expect(await count(60, (i) => mail(`u${i}`, `198.51.100.${i}`, `q${i}`))).toBe(50);
  });

  it("legt keine Adresse in den Zählern ab", async () => {
    const { docs, mail } = setup();
    await mail("ana", "203.0.113.9");
    const counters = [...docs.keys()].filter((k) => k.startsWith("_rateLimits/"));
    expect(counters).toHaveLength(4);
    expect(counters.join()).not.toContain("example.org");
  });

  it("nennt bei einem Versandfehler weder Adresse noch Servertext", async () => {
    const { mail, failWith } = setup();
    failWith(Object.assign(new Error("550 <ben@example.org> rejected by relay"), { responseCode: 550 }));
    const err = (await mail().catch((e: unknown) => e)) as { code: string; message: string };
    expect(err.code).toBe("internal");
    expect(err.message).toContain("550");
    expect(`${err.message}\n${logged.join("\n")}`).not.toMatch(/ben@example\.org|rejected by relay/);
  });

  it("protokolliert beim Versand keine Adresse", async () => {
    const { mail } = setup();
    await mail();
    expect(logged.join("\n")).not.toContain("ben@example.org");
  });
});
