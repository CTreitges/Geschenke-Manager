import type { Firestore } from "firebase-admin/firestore";
import { birthdayYearFor, daysUntil } from "../shared/dates";
import { hasFreshOwnWish } from "../wishlistReminder";
import { issueMagicToken } from "./magicToken";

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

/**
 * Kern von sendBirthdayReminders: alle Personen aller Gruppen durchgehen und
 * je Stufe (60/30/14 Tage ± Toleranz) höchstens eine Mail pro Geburtstagsjahr
 * verschicken. `send` baut und verschickt die Mail (index.ts).
 */
export async function runBirthdayReminders(
  db: Firestore,
  send: (mail: ReminderMail) => Promise<void>,
  today: Date = new Date(),
): Promise<{ scanned: number; queued: number }> {
  const personsSnap = await db.collectionGroup("persons").get();
  let queued = 0;
  let scanned = 0;

  for (const personDoc of personsSnap.docs) {
    scanned += 1;
    const person = personDoc.data() as {
      name?: string;
      birthday?: string;
      email?: string;
      emailOptIn?: boolean;
      notificationsSent?: Record<string, number>;
    };

    const email = person.email?.trim();
    if (!email) continue;
    if (person.emailOptIn === false) continue;
    if (!person.birthday) continue;

    const groupId = personDoc.ref.parent.parent?.id;
    if (!groupId) continue;

    const daysLeft = daysUntil(person.birthday, today);
    const bdYear = birthdayYearFor(person.birthday, today);
    if (daysLeft == null || bdYear == null) continue;

    for (const stage of REMINDER_STAGES) {
      if (Math.abs(daysLeft - stage.days) > REMINDER_TOLERANCE_DAYS) continue;

      const marker = `reminder-${stage.key}-${bdYear}`;
      if (person.notificationsSent?.[marker]) continue;

      // 30/14 Tage: entfällt nur bei einem frischen, eigenen Wunsch (B27) –
      // alte Wünsche und Einträge von Freunden zählen nicht.
      if (stage.conditional) {
        if (await hasFreshOwnWish(db, groupId, personDoc.id, today.getTime())) {
          // Still mark as "sent" so we don't re-check next day.
          await personDoc.ref.update({
            [`notificationsSent.${marker}`]: today.getTime(),
          });
          continue;
        }
      }

      const magicToken = await issueMagicToken(db, groupId, personDoc.id, today.getTime());

      try {
        await send({
          to: email,
          name: person.name ?? "",
          daysLeft: stage.days,
          magicToken,
          personId: personDoc.id,
          groupId,
        });
      } catch (err) {
        console.error(
          `Failed to send reminder for ${personDoc.id} in ${groupId}:`,
          err,
        );
        // Don't mark sent — try again on next cron tick.
        continue;
      }

      await personDoc.ref.update({
        [`notificationsSent.${marker}`]: today.getTime(),
      });

      queued += 1;
      // Send at most one mail per person per run.
      break;
    }
  }

  return { scanned, queued };
}
