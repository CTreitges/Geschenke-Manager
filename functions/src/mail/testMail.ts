import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireMember } from "../groups";
import { reserveTestMail, type Caller, type LimitScope } from "../rateLimit";
import { issueMagicToken } from "./magicToken";
import { mailName, singleAddress } from "./sanitize";
import { mailErrorCode } from "./smtp";

export interface TestMail {
  to: string;
  name: string;
  magicToken: string;
}

/**
 * Kern von sendTestMail (index.ts prüft Auth und Eingaben): eine Test-Mail an
 * die hinterlegte Adresse einer Person, begrenzt je Nutzer, IP, Empfänger und
 * insgesamt (rateLimit.ts). `send` baut und verschickt die Mail.
 */
export async function runTestMail(
  db: Firestore,
  caller: Caller,
  groupId: string,
  personId: string,
  send: (mail: TestMail) => Promise<void>,
  now: number = Date.now(),
  logRateLimited?: (info: { uid: string; scope: LimitScope }) => void,
): Promise<{ ok: true }> {
  await requireMember(db, groupId, caller.uid);

  const personSnap = await db.doc(`groups/${groupId}/persons/${personId}`).get();
  if (!personSnap.exists) {
    throw new HttpsError("not-found", "Person not found");
  }
  // Die Regeln prüfen bei persons keine Feldtypen.
  const person = personSnap.data() as { name?: unknown; email?: unknown; emailOptIn?: unknown };
  const email = singleAddress(person.email);
  if (!email) {
    throw new HttpsError("failed-precondition", "Person hat keine gültige E-Mail hinterlegt");
  }
  if (person.emailOptIn === false) {
    throw new HttpsError("failed-precondition", "Mail-Erinnerungen sind für diese Person abgestellt");
  }

  const blocked = await reserveTestMail(db, caller, email, now);
  if (blocked) {
    logRateLimited?.({ uid: caller.uid, scope: blocked });
    throw new HttpsError("resource-exhausted", "Zu viele Test-Mails – bitte morgen erneut probieren");
  }

  // Issue a real magic token so the test mail's link is a working
  // wishlist-shortcut, not a dead URL.
  const magicToken = await issueMagicToken(db, groupId, personId, now);

  console.log(`sendTestMail: person=${JSON.stringify(personId)}`);
  try {
    await send({ to: email, name: mailName(person.name), magicToken });
  } catch (err) {
    const code = mailErrorCode(err);
    console.error(`sendTestMail SMTP error: ${code}`);
    throw new HttpsError("internal", `Mailversand gescheitert (Code ${code})`);
  }
  return { ok: true };
}
