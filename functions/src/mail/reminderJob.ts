import type { Firestore, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { birthdayYearFor, daysUntil } from "../shared/dates";
import { readLiveGroup } from "../groups";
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
  const personsSnap = await db.collectionGroup("persons").get();
  let queued = 0;
  let failed = 0;

  for (const personDoc of personsSnap.docs) {
    try {
      if (await remindPerson(db, personDoc, send, today)) queued += 1;
    } catch (err) {
      // Ein kaputter Eintrag oder ein Versandfehler darf die anderen nicht
      // aufhalten. Ohne Marker versucht es der nächste Lauf erneut.
      failed += 1;
      console.error(`birthday-reminders: ${JSON.stringify(personDoc.ref.path)} failed: ${mailErrorCode(err)}`);
    }
  }

  return { scanned: personsSnap.docs.length, queued, failed };
}

/** Verschickt höchstens eine fällige Erinnerung; true, wenn eine rausging. */
async function remindPerson(
  db: Firestore,
  personDoc: QueryDocumentSnapshot,
  send: SendReminder,
  today: Date,
): Promise<boolean> {
  // Die Regeln prüfen bei persons keine Feldtypen.
  const person = personDoc.data() as {
    name?: unknown;
    birthday?: unknown;
    email?: unknown;
    emailOptIn?: unknown;
    notificationsSent?: Record<string, unknown> | null;
  };

  const email = singleAddress(person.email);
  if (person.emailOptIn === false) return false;
  if (!email) {
    // Sonst bliebe unbemerkt, dass diese Person nie Post bekommt.
    if (person.email) console.warn(`birthday-reminders: ${JSON.stringify(personDoc.ref.path)} skipped: not a single valid address`);
    return false;
  }
  if (typeof person.birthday !== "string") return false;

  const groupRef = personDoc.ref.parent.parent;
  if (!groupRef) return false;

  const now = today.getTime();
  const daysLeft = daysUntil(person.birthday, today);
  const bdYear = birthdayYearFor(person.birthday, today);
  if (daysLeft == null || bdYear == null) return false;

  for (const stage of REMINDER_STAGES) {
    if (Math.abs(daysLeft - stage.days) > REMINDER_TOLERANCE_DAYS) continue;

    const marker = `reminder-${stage.key}-${bdYear}`;
    if (person.notificationsSent?.[marker]) continue;

    // Gelöschte Gruppe oder Reste davon: niemanden mehr anschreiben.
    if (!(await db.runTransaction((tx) => readLiveGroup(tx, db, groupRef.id)))) return false;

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
    return true;
  }
  return false;
}
