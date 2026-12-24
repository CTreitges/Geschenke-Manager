import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { hashPassword, randomSalt, verifyPassword } from "./password";
import { NOT_MEMBER_MESSAGE } from "./shared/errors";

export async function requireMember(db: Firestore, groupId: string, uid: string): Promise<void> {
  const member = await db.doc(`groups/${groupId}/members/${uid}`).get();
  if (!member.exists) {
    throw new HttpsError("permission-denied", NOT_MEMBER_MESSAGE);
  }
}

export interface GroupCaller {
  uid: string;
  /** Client-IP laut rawRequest (rateLimit.ts). */
  ip?: string;
}

/** Kern von createGroup (index.ts prüft Auth und Eingaben). */
export async function runCreateGroup(
  db: Firestore,
  caller: GroupCaller,
  groupId: string,
  password: string,
  now: number = Date.now(),
): Promise<{ ok: true }> {
  const groupRef = db.doc(`groups/${groupId}`);
  const existing = await groupRef.get();
  if (existing.exists) {
    throw new HttpsError("already-exists", "Group already exists");
  }

  const salt = randomSalt();
  const hash = await hashPassword(password, salt);

  const batch = db.batch();
  batch.set(groupRef, { defaultBudget: 10, darkMode: true, createdAt: now });
  batch.set(db.doc(`groups/${groupId}/_meta/auth`), { salt, hash, version: 1 });
  batch.set(db.doc(`groups/${groupId}/members/${caller.uid}`), { joinedAt: now, uid: caller.uid });
  await batch.commit();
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

  // Recursive delete handles all subcollections (persons, gifts,
  // suggestions, wishlist, polls, members, _meta, _archive, _push,
  // _debugPush) plus the group doc.
  await db.recursiveDelete(db.doc(`groups/${groupId}`));
  return { ok: true };
}
