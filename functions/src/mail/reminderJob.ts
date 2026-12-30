import type { Firestore, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { birthdayYearFor, daysUntil } from "../shared/dates";
import { readLiveGroup } from "../groups";
import { eachDocByGroup } from "../paging";
import { hasFreshOwnWish } from "../wishlistReminder";
import { issueMagicToken } from "./magicToken";
import { mailName, singleAddress } from "./sanitize";
import { mailErrorCode } from "./smtp";

interface ReminderStage {
  days: number;
  key: "60d" | "30d" | "14d";
  conditional: boolean; // true → nur senden, wenn kein frischer eigener Wunsch existiert
}

const REMINDER_STAGES: ReminderStage[] = [
  { days: 60, key: "60d", conditional: false },
  { days: 30, key: "30d", conditional: true },
  { days: 14, key: "14d", conditional: true },
];

const REMINDER_TOLERANCE_DAYS = 2;

/** Höchstens so viele fällige Personen je Gruppe und Lauf, der Rest folgt am nächsten Tag der Toleranz. */
export const MAX_DUE_PER_GROUP = 25;

export interface ReminderMail {
  to: string;
  name: string;
  daysLeft: number;
  magicToken: string;
  personId: string;
  groupId: string;
}

type SendReminder = (mail: ReminderMail) => Promise<void>;

/**
 * Kern von sendBirthdayReminders: alle Personen aller Gruppen durchgehen und
 * je Stufe (60/30/14 Tage ± Toleranz) höchstens eine Mail pro Geburtstagsjahr
 * verschicken. `send` baut und verschickt die Mail (index.ts).
 */
export async function runBirthdayReminders(
  db: Firestore,
  send: SendReminder,
  today: Date = new Date(),
): Promise<{ scanned: number; queued: number; failed: number }> {
  let scanned = 0;
  let queued = 0;
  let failed = 0;
  let group: string | null = null;
  let due = 0;

  await eachDocByGroup(db, db.collectionGroup("persons"), async (personDoc, groupId) => {
    if (groupId !== group) {
      group = groupId;
      due = 0;
    }
    if (due >= MAX_DUE_PER_GROUP) return "skip-group";
    scanned += 1;
    try {
      const result = await remindPerson(db, personDoc, send, today);
      if (result === "sent") queued += 1;
      if (result !== "not-due") due += 1;
    } catch (err) {
      // Ein kaputter Eintrag oder ein Versandfehler darf die anderen nicht
      // aufhalten. Ohne Marker versucht es der nächste Lauf erneut.
      failed += 1;
      due += 1;
      console.error(`birthday-reminders: ${JSON.stringify(personDoc.ref.path)} failed: ${mailErrorCode(err)}`);
    }
    return undefined;
  });

  return { scanned, queued, failed };
}

/** Verschickt höchstens eine fällige Erinnerung. "skipped": fällig, aber keine Mail nötig. */
async function remindPerson(
  db: Firestore,
  personDoc: QueryDocumentSnapshot,
  send: SendReminder,
  today: Date,
): Promise<"sent" | "skipped" | "not-due"> {
  // Die Regeln prüfen bei persons keine Feldtypen.
  const person = personDoc.data() as {
    name?: unknown;
    birthday?: unknown;
    email?: unknown;
    emailOptIn?: unknown;
    notificationsSent?: Record<string, unknown> | null;
  };

  const email = singleAddress(person.email);
  if (person.emailOptIn === false) return "not-due";
  if (!email) {
    // Sonst bliebe unbemerkt, dass diese Person nie Post bekommt.
    if (person.email) console.warn(`birthday-reminders: ${JSON.stringify(personDoc.ref.path)} skipped: not a single valid address`);
    return "not-due";
  }
  if (typeof person.birthday !== "string") return "not-due";

  const groupRef = personDoc.ref.parent.parent;
  if (!groupRef) return "not-due";

  const now = today.getTime();
  const daysLeft = daysUntil(person.birthday, today);
  const bdYear = birthdayYearFor(person.birthday, today);
  if (daysLeft == null || bdYear == null) return "not-due";
  let result: "skipped" | "not-due" = "not-due";

  for (const stage of REMINDER_STAGES) {
    if (Math.abs(daysLeft - stage.days) > REMINDER_TOLERANCE_DAYS) continue;

    const marker = `reminder-${stage.key}-${bdYear}`;
    if (person.notificationsSent?.[marker]) continue;
    result = "skipped";

    // Gelöschte Gruppe oder Reste davon: niemanden mehr anschreiben.
    if (!(await db.runTransaction((tx) => readLiveGroup(tx, db, groupRef.id)))) return result;

    // 30/14 Tage: entfällt nur bei einem frischen, eigenen Wunsch (B27) –
    // alte Wünsche und Einträge von Freunden zählen nicht.
    if (stage.conditional && (await hasFreshOwnWish(db, groupRef.id, personDoc.id, now))) {
      // Still mark as "sent" so we don't re-check next day.
      await personDoc.ref.update({ [`notificationsSent.${marker}`]: now });
      continue;
    }

    const magicToken = await issueMagicToken(db, groupRef.id, personDoc.id, now);
    await send({
      to: email,
      name: mailName(person.name),
      daysLeft: stage.days,
      magicToken,
      personId: personDoc.id,
      groupId: groupRef.id,
    });
    await personDoc.ref.update({ [`notificationsSent.${marker}`]: now });
    // Send at most one mail per person per run.
    return "sent";
  }
  return result;
}
