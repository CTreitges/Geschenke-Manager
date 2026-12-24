import type { Firestore, Transaction } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { hashPassword, randomSalt, verifyPassword } from "./password";
import { reserveGroupCreation, type Caller, type LimitScope } from "./rateLimit";
import { NOT_MEMBER_MESSAGE } from "./shared/errors";

/**
 * Sperrvermerk je gelöschter Gruppen-ID, für Clients gesperrt. Er bleibt
 * dauerhaft: Trigger laufen verspätet, und alte Links oder Reste dürfen nie in
 * einer neuen Gruppe gleicher ID auftauchen.
 */
const DELETED_GROUPS_COLLECTION = "_deletedGroups";

/** In der Transaktion lesen, die danach unter groups/{groupId} schreibt. */
export async function isGroupDeleted(tx: Transaction, db: Firestore, groupId: string): Promise<boolean> {
  return (await tx.get(db.doc(`${DELETED_GROUPS_COLLECTION}/${groupId}`))).exists;
}

/** Gruppen-Daten, wenn die Gruppe existiert und nicht gerade gelöscht wird. */
export async function readLiveGroup(
  tx: Transaction,
  db: Firestore,
  groupId: string,
): Promise<Record<string, unknown> | null> {
  if (await isGroupDeleted(tx, db, groupId)) return null;
  const snap = await tx.get(db.doc(`groups/${groupId}`));
  return snap.exists ? (snap.data() as Record<string, unknown>) : null;
}

export async function requireMember(db: Firestore, groupId: string, uid: string): Promise<void> {
  const member = await db.doc(`groups/${groupId}/members/${uid}`).get();
  if (!member.exists) {
    throw new HttpsError("permission-denied", NOT_MEMBER_MESSAGE);
  }
}

/** Kern von createGroup (index.ts prüft Auth und Eingaben). */
export async function runCreateGroup(
  db: Firestore,
  caller: Caller,
  groupId: string,
  password: string,
  now: number = Date.now(),
  logRateLimited?: (info: { uid: string; scope: LimitScope }) => void,
): Promise<{ ok: true }> {
  const groupRef = db.doc(`groups/${groupId}`);
  const taken = () => new HttpsError("already-exists", "Group already exists");

  const blocked = await reserveGroupCreation(db, caller, now);
  if (blocked) {
    logRateLimited?.({ uid: caller.uid, scope: blocked });
    throw new HttpsError("resource-exhausted", "Too many attempts, try again later");
  }

  // Vor Einführung des Sperrvermerks gelöschte Gruppen können noch Reste
  // haben, die ein neues Mitglied lesen dürfte. Lebende Gruppen haben immer
  // Untersammlungen.
  if ((await groupRef.listCollections()).length > 0) throw taken();

  const salt = randomSalt();
  const hash = await hashPassword(password, salt);

  await db.runTransaction(async (tx) => {
    if ((await isGroupDeleted(tx, db, groupId)) || (await tx.get(groupRef)).exists) throw taken();
    tx.set(groupRef, { defaultBudget: 10, darkMode: true, createdAt: now });
    tx.set(db.doc(`groups/${groupId}/_meta/auth`), { salt, hash, version: 1 });
    tx.set(db.doc(`groups/${groupId}/members/${caller.uid}`), { joinedAt: now, uid: caller.uid });
  });
  return { ok: true };
}

/** Kern von deleteGroup (index.ts prüft Auth und Eingaben). */
export async function runDeleteGroup(
  db: Firestore,
  uid: string,
  groupId: string,
  password: string,
): Promise<{ ok: true }> {
  await requireMember(db, groupId, uid);
  await verifyPassword(db, groupId, password);

  // Zuerst der Sperrvermerk: Jede gelöschte Person löst archiveGroupDocChange
  // aus, das sonst eine Kopie zurückschreibt. Scheitert das Löschen danach,
  // bleibt er stehen, und ein neuer Versuch macht weiter.
  await db.doc(`${DELETED_GROUPS_COLLECTION}/${groupId}`).set({ deletedAt: Date.now() });

  // Recursive delete handles all subcollections (persons, gifts,
  // suggestions, wishlist, polls, members, _meta, _archive, _push,
  // _debugPush) plus the group doc.
  await db.recursiveDelete(db.doc(`groups/${groupId}`));
  return { ok: true };
}
