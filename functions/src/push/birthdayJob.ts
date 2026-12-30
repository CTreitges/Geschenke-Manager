import type { Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import {
  BIRTHDAY_PUSH_TTL_SECONDS,
  planBirthdayPushes,
  viennaToday,
  type BirthdayPerson,
} from "./birthday";
import { claimPushMarker, releasePushMarker } from "./markers";
import { loadPushMembers } from "./members";
import { readGroupDocs } from "../paging";
import { sendAndCleanup } from "./send";
import { loadTokensByUid } from "./tokens";

/** Höchstens so viele Personen je Gruppe und Lauf, der Rest folgt am nächsten Tag des Fensters. */
export const MAX_BIRTHDAYS_PER_GROUP = 25;

/**
 * Täglicher Geburtstags-Push (notifyUpcomingBirthdays): pro Gruppe fällige
 * Personen (28–30 Tage) finden, Empfänger ohne die beschenkte Person wählen,
 * die Person selbst bekommt „In 30 Tagen hast du Geburtstag“. Pro Person und
 * Geburtstagsjahr höchstens einmal (Marker groups/{gid}/_push/birthday-…).
 */
export async function runBirthdayPush(
  db: Firestore,
  now: Date = new Date(),
): Promise<{ sent: number; groups: number }> {
  const today = viennaToday(now);
  const groupRefs = await db.collection("groups").listDocuments();
  let sent = 0;
  let groups = 0;

  for (const groupRef of groupRefs) {
    const groupId = groupRef.id;
    try {
      const personDocs = await readGroupDocs(db.collection(`groups/${groupId}/persons`), groupId);
      const persons: BirthdayPerson[] = [];
      for (const p of personDocs) {
        const data = p.data() as { name?: unknown; birthday?: unknown };
        if (typeof data.birthday === "string" && typeof data.name === "string") {
          persons.push({ id: p.id, name: data.name, birthday: data.birthday });
        }
      }
      if (persons.length === 0) continue;

      const members = await loadPushMembers(db, groupId);
      if (!members.some((m) => m.notifyStack)) continue;

      // Tokens ALLER Mitglieder laden — auch der beschenkten Person, damit
      // ihre Geräte-Tokens unter anderen UIDs gesperrt werden können.
      const tokensByUid = await loadTokensByUid(db, members.map((m) => m.uid), groupId);
      const plans = planBirthdayPushes({ groupId, persons, members, tokensByUid, today });
      if (plans.length === 0) continue;
      groups++;

      let handled = 0;
      for (const plan of plans) {
        if (handled >= MAX_BIRTHDAYS_PER_GROUP) break;
        if (!(await claimPushMarker(db, groupId, plan.markerId, "birthday"))) continue;
        handled++;
        let delivered = false;
        try {
          for (const push of [plan.others, plan.self]) {
            if (push.tokens.length === 0) continue;
            const res = await sendAndCleanup(db, {
              groupId,
              tokens: push.tokens,
              tokensByUid,
              data: push.data,
              urgency: "normal",
              ttlSeconds: BIRTHDAY_PUSH_TTL_SECONDS,
            });
            sent += res.sent;
            delivered = true;
          }
        } catch (err) {
          // Noch nichts raus → Marker freigeben, der nächste Lauf im
          // 28–30-Tage-Fenster holt nach. Ging ein Teil schon raus, bleibt er
          // (lieber eine fehlende als eine doppelte Meldung).
          if (!delivered) await releasePushMarker(db, groupId, plan.markerId);
          throw err;
        }
      }
    } catch (err) {
      // Eine kaputte Gruppe darf die anderen nicht aufhalten.
      logger.error(`notifyUpcomingBirthdays: Gruppe ${groupId} fehlgeschlagen`, err);
    }
  }
  return { sent, groups };
}
