import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { readLiveGroup } from "./groups";
import { verifyPassword } from "./password";
import { releaseJoinAttempt, reserveJoinAttempt, type Caller, type LimitScope } from "./rateLimit";

export interface JoinDeps {
  now?: () => number;
  /** Eine Zeile je Rate-Limit-Ablehnung; nie Passwort, Gruppen-ID oder IP. */
  logRateLimited?: (info: { uid: string; scope: LimitScope }) => void;
}

/**
 * Kern von joinGroup (index.ts prüft Auth und Eingaben). Jeder Versuch wird
 * vor der Passwortprüfung gezählt; ab der Grenze wird abgelehnt, auch mit
 * richtigem Passwort – sonst ließe sich die Sperre durch Weiterprobieren
 * testen. Unbekannte Gruppen zählen mit (Gruppen-IDs nicht durchprobierbar).
 */
export async function runJoinGroup(
  db: Firestore,
  caller: Caller,
  groupId: string,
  password: string,
  deps: JoinDeps = {},
): Promise<{ ok: true }> {
  const now = deps.now ?? Date.now;
  const blocked = await reserveJoinAttempt(db, caller, now());
  if (blocked) {
    deps.logRateLimited?.({ uid: caller.uid, scope: blocked });
    throw new HttpsError("resource-exhausted", "Too many attempts, try again later");
  }

  const groupSnap = await db.doc(`groups/${groupId}`).get();
  if (!groupSnap.exists) {
    throw new HttpsError("not-found", "Group not found");
  }

  await verifyPassword(db, groupId, password);

  // Erneut prüfen: Während der Passwortprüfung kann die Löschung begonnen haben.
  await db.runTransaction(async (tx) => {
    if (!(await readLiveGroup(tx, db, groupId))) throw new HttpsError("not-found", "Group not found");
    const memberRef = db.doc(`groups/${groupId}/members/${caller.uid}`);
    tx.set(memberRef, { joinedAt: now(), uid: caller.uid }, { merge: true });
  });
  await releaseJoinAttempt(db, caller, now());
  return { ok: true };
}
