import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireMember } from "../groups";
import { issueMagicToken } from "./magicToken";

export interface TestMail {
  to: string;
  name: string;
  magicToken: string;
}

export interface TestMailCaller {
  uid: string;
  /** Client-IP laut rawRequest (rateLimit.ts). */
  ip?: string;
}

/**
 * Kern von sendTestMail (index.ts prüft Auth und Eingaben): eine Test-Mail an
 * die hinterlegte Adresse einer Person. `send` baut und verschickt die Mail.
 */
export async function runTestMail(
  db: Firestore,
  caller: TestMailCaller,
  groupId: string,
  personId: string,
  send: (mail: TestMail) => Promise<void>,
  now: number = Date.now(),
): Promise<{ ok: true }> {
  await requireMember(db, groupId, caller.uid);

  const personSnap = await db.doc(`groups/${groupId}/persons/${personId}`).get();
  if (!personSnap.exists) {
    throw new HttpsError("not-found", "Person not found");
  }
  const person = personSnap.data() as { name?: string; email?: string };
  const email = person.email?.trim();
  if (!email) {
    throw new HttpsError("failed-precondition", "Person hat keine E-Mail hinterlegt");
  }

  // Issue a real magic token so the test mail's link is a working
  // wishlist-shortcut, not a dead URL.
  const magicToken = await issueMagicToken(db, groupId, personId, now);

  console.log(`sendTestMail: person=${personId} email=${email}`);
  try {
    await send({ to: email, name: person.name ?? "", magicToken });
  } catch (err) {
    console.error("sendTestMail SMTP error:", err);
    const msg = (err as { message?: string })?.message ?? String(err);
    throw new HttpsError("internal", `SMTP-Fehler: ${msg}`);
  }
  return { ok: true };
}
