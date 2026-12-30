import type { Firestore } from "firebase-admin/firestore";
import { groupBudget, GroupTooLargeError, PAGE_SIZE } from "../paging";

/** Geräte aller Mitglieder einer Gruppe zusammen: passt in einen Versand-Aufruf (send.ts). */
export const MAX_TOKENS_PER_GROUP = 500;

/**
 * Liest pushTokens/{uid} für die gegebenen UIDs. Jeder Key des Docs ist ein
 * FCM-Token (Wert = Metadaten wie ua/addedAt/lastSeenAt). UIDs ohne Doc
 * fehlen im Ergebnis. Doppelte UIDs werden nur einmal gelesen; die
 * Deduplizierung gleicher Tokens über mehrere UIDs passiert in recipients.ts.
 * Wirft GroupTooLargeError über der Grenze je Gruppe, statt zu kürzen (readGroupDocs).
 */
export async function loadTokensByUid(
  db: Firestore,
  uids: string[],
  groupId: string,
): Promise<Record<string, string[]>> {
  const unique = [...new Set(uids.filter((u) => !!u))];
  const spend = groupBudget(groupId);
  const out: Record<string, string[]> = {};
  let count = 0;
  for (let i = 0; i < unique.length; i += PAGE_SIZE) {
    const refs = unique.slice(i, i + PAGE_SIZE).map((uid) => db.doc(`pushTokens/${uid}`));
    for (const snap of await db.getAll(...refs)) {
      if (!snap.exists) continue;
      const data = snap.data() ?? {};
      spend(data);
      const keys = Object.keys(data).filter((k) => k.length > 0);
      count += keys.length;
      if (count > MAX_TOKENS_PER_GROUP) throw new GroupTooLargeError(groupId);
      if (keys.length > 0) out[snap.id] = keys;
    }
  }
  return out;
}
