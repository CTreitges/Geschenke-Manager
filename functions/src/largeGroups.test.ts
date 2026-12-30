// Geplante Läufe mit Gruppen über der Grenze: Die anderen Gruppen bekommen
// ihre Mitteilungen trotzdem. Die Attrappe lässt je Abfrage höchstens 50 Docs zu.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureTransport, memoryFirestore } from "../test/memoryFirestore";
import { HOUR, T0, activePoll, pollSeed } from "../test/pollFixture";
import { runBirthdayReminders, type ReminderMail } from "./mail/reminderJob";
import { runPollSweep } from "./polls/sweepPolls";
import { runBirthdayPush } from "./push/birthdayJob";

type Docs = Record<string, Record<string, unknown>>;

/** `count` gleiche Docs unter `path`, IDs aufsteigend. */
function many(path: string, count: number, data: Record<string, unknown>): Docs {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`${path}/x${String(i).padStart(5, "0")}`, data]));
}

const store = (docs: Docs) => memoryFirestore(docs, { maxDocsPerGet: 50 });

beforeEach(() => {
  vi.stubEnv("FUNCTIONS_EMULATOR", "true"); // Versand landet in _debugPush
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Geburtstags-Push", () => {
  const NOW = new Date(Date.UTC(2026, 8, 30, 6, 0));
  const anna = { name: "Anna", birthday: "1990-10-30" }; // in 30 Tagen
  const nextGroup: Docs = {
    "groups/b/persons/anna": anna,
    "groups/b/members/u-ben": { identityPersonId: "ben", notifyStack: true },
    "pushTokens/u-ben": { "t-ben": {} },
  };
  const member = { "groups/a/members/u-a": { identityPersonId: "ich", notifyStack: true }, "pushTokens/u-a": { "t-a": {} } };

  it.each([
    ["persons", { "groups/a/members/u-a": member["groups/a/members/u-a"], ...many("groups/a/persons", 1001, anna) }],
    ["members", { "groups/a/persons/anna": anna, ...many("groups/a/members", 1001, { notifyStack: true }) }],
  ])("eine Gruppe mit zu vielen %s wird übersprungen, die nächste bekommt ihre Mitteilung", async (_name, big) => {
    const s = store({ ...big, ...nextGroup });
    const res = await Promise.race([runBirthdayPush(s.db, NOW), s.crashed]);
    expect(res).toEqual({ sent: 1, groups: 1 });
    expect(Object.values(s.list("groups/b/_debugPush"))).toMatchObject([{ tokens: ["t-ben"] }]);
  });

  it("zu viele Geräte in einer Gruppe: sie wird übersprungen, die nächste ist dran", async () => {
    const devices = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`t${i}`, {}]));
    const s = store({ ...member, "pushTokens/u-a": devices, "groups/a/persons/anna": anna, ...nextGroup });
    expect(await Promise.race([runBirthdayPush(s.db, NOW), s.crashed])).toEqual({ sent: 1, groups: 1 });
    expect(Object.keys(s.list("groups/b/_debugPush"))).toHaveLength(1);
  });

  it("verschickt je Gruppe und Lauf höchstens 25, der nächste Lauf holt den Rest nach", async () => {
    const s = store({ ...member, ...many("groups/a/persons", 30, anna), ...nextGroup });
    const run = () => Promise.race([runBirthdayPush(s.db, NOW), s.crashed]);
    expect(await run()).toEqual({ sent: 26, groups: 2 });
    expect(Object.keys(s.list("groups/b/_debugPush"))).toHaveLength(1);
    expect((await run()).sent).toBe(5);
    expect((await run()).sent).toBe(0);
  });
});

describe("Abstimmungs-Lauf", () => {
  const END = T0 + 48 * HOUR;
  const sweep = (docs: Docs, now: number) => {
    const s = store(docs);
    const transport = captureTransport();
    const run = Promise.race([runPollSweep({ db: s.db, transportFor: transport.transportFor }, now), s.crashed]);
    return { ...s, ...transport, run };
  };

  it("nach 100 Abstimmungen einer Gruppe geht es mit der nächsten weiter", async () => {
    const s = sweep({ ...many("groups/a/polls", 150, activePoll()), ...pollSeed({ "groups/g1/polls/gift1": activePoll() }) }, END);
    const stats = await s.run;
    expect(s.docs.get("groups/g1/polls/gift1")).toMatchObject({ status: "closed", closedReason: "timeout" });
    expect(stats).toMatchObject({ active: 101, errors: 0 });
    const closed = Object.values(s.list("groups/a/polls")).filter((p) => p?.status === "closed");
    expect(closed).toHaveLength(100);
  });

  it("zu viele Mitglieder in einer Gruppe: die Erinnerung der nächsten geht raus", async () => {
    const gift = { personId: "anna", status: "open", participantIds: ["anna", "ben"] };
    const s = sweep(
      {
        "groups/a/gifts/x1": gift,
        "groups/a/gifts/x2": gift,
        "groups/a/polls/x1": activePoll(),
        "groups/a/polls/x2": activePoll(),
        "groups/a/polls/x3": activePoll(), // Geschenk fehlt
        ...many("groups/a/members", 1001, { identityPersonId: "ben", notifyPolls: true }),
        ...pollSeed({ "groups/g1/polls/gift1": activePoll() }),
      },
      Date.parse("2026-10-01T21:30:00+02:00"),
    );
    const stats = await s.run;
    expect(s.groups).toEqual(["g1"]);
    // Nach dem ersten Fehlschlag keine weitere Erinnerung in Gruppe a, geschlossen wird weiter.
    expect(stats).toMatchObject({ active: 4, reminded: 1, errors: 1, closed: { orphan: 1 } });
  });

  it("erinnert je Gruppe und Lauf höchstens 10-mal, der nächste Lauf holt den Rest nach", async () => {
    const gift = { personId: "anna", status: "open", participantIds: ["anna", "ben"] };
    const s = store({
      "groups/a/members/u-ben": { identityPersonId: "ben", notifyPolls: true },
      "pushTokens/u-ben": { "t-ben": {} },
      ...many("groups/a/gifts", 12, gift),
      ...many("groups/a/polls", 12, activePoll()),
    });
    const { transportFor } = captureTransport();
    const run = async () => (await runPollSweep({ db: s.db, transportFor }, Date.parse("2026-10-01T21:30:00+02:00"))).reminded;
    expect([await run(), await run(), await run()]).toEqual([10, 2, 0]);
  });
});

describe("Erinnerungs-Mails", () => {
  const TODAY = new Date(2026, 11, 24, 9);
  const due = { name: "Zoe", birthday: "02-22", email: "zoe@example.org" }; // in 60 Tagen
  const groups: Docs = { "groups/a": {}, "groups/a-2": {}, "groups/b": {} };

  async function run(docs: Docs, times = 1) {
    const s = store({ ...groups, ...docs });
    const sent: string[] = [];
    const send = async (m: ReminderMail) => void sent.push(m.groupId);
    for (let i = 0; i < times; i++) await Promise.race([runBirthdayReminders(s.db, send, TODAY), s.crashed]);
    return sent;
  }
  const count = (sent: string[], group: string) => sent.filter((g) => g === group).length;

  it("eine Gruppe mit zu vielen Personen hält die nächsten nicht auf", async () => {
    const idle = { name: "Max", birthday: "07-01", email: "max@example.org" };
    const sent = await run({ ...many("groups/a/persons", 1200, idle), "groups/a-2/persons/zoe": due, "groups/b/persons/zoe": due });
    expect(sent).toEqual(["a-2", "b"]);
  });

  it("schreibt je Gruppe und Lauf höchstens 25 an, der nächste Lauf holt den Rest nach", async () => {
    const docs = { ...many("groups/a/persons", 30, due), "groups/b/persons/zoe": due };
    const once = await run(docs);
    expect([count(once, "a"), count(once, "b")]).toEqual([25, 1]);
    const twice = await run(docs, 2);
    expect([count(twice, "a"), count(twice, "b")]).toEqual([30, 1]);
  });
});
