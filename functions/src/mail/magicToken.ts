import * as crypto from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

const MAGIC_TOKEN_TTL_MS = 7 * 86_400_000;

/** Einmal-Link (7 Tage) auf die Wunschliste einer Person; liefert das Token. */
export async function issueMagicToken(
  db: Firestore,
  groupId: string,
  personId: string,
  now: number,
): Promise<string> {
  const token = crypto.randomBytes(32).toString("hex");
  await db.doc(`magic_tokens/${token}`).set({
    groupId,
    personId,
    scope: "wishlist",
    createdAt: now,
    expiresAt: now + MAGIC_TOKEN_TTL_MS,
  });
  return token;
}

/**
 * Kern von consumeMagicToken: Token prüfen, als benutzt markieren und den
 * Aufrufer als Mitglied der Gruppe eintragen.
 */
export async function redeemMagicToken(
  db: Firestore,
  uid: string,
  token: string,
  now: number = Date.now(),
): Promise<{ groupId: string; personId: string }> {
  const tokenRef = db.doc(`magic_tokens/${token}`);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(tokenRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Token unknown or already cleaned up");
    }
    const data = snap.data() as {
      groupId?: string;
      personId?: string;
      expiresAt?: number;
      consumedAt?: number;
    };
    if (typeof data.groupId !== "string" || typeof data.personId !== "string") {
      throw new HttpsError("internal", "Token payload malformed");
    }
    if (data.consumedAt) {
      throw new HttpsError("failed-precondition", "Token already used");
    }
    if (typeof data.expiresAt === "number" && now > data.expiresAt) {
      throw new HttpsError("deadline-exceeded", "Token expired");
    }
    tx.update(tokenRef, { consumedAt: now, consumedBy: uid });
    return { groupId: data.groupId, personId: data.personId };
  });

  // Make caller a member (idempotent — merge:true).
  await db
    .doc(`groups/${result.groupId}/members/${uid}`)
    .set({ joinedAt: now, uid, viaMagicLink: true }, { merge: true });

  return result;
}
