import * as admin from "firebase-admin";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { defineSecret, defineString } from "firebase-functions/params";
import { logger } from "firebase-functions/v2";
import * as crypto from "crypto";
import { archiveChange } from "./archiveChange";
import { requireMember, runCreateGroup, runDeleteGroup } from "./groups";
import { runJoinGroup } from "./join";
import { clientIp } from "./rateLimit";
import { redeemMagicToken } from "./mail/magicToken";
import { runBirthdayReminders } from "./mail/reminderJob";
import { sendMailViaSmtp, type MailContent } from "./mail/smtp";
import { runTestMail } from "./mail/testMail";
import { hashPassword, randomSalt, verifyPassword } from "./password";
import { JOB_RESOURCES } from "./paging";
import { runBirthdayPush } from "./push/birthdayJob";
import { runTestPush } from "./push/testPush";

admin.initializeApp();
const db = admin.firestore();

const REGION = "europe-west1";
const APP_URL = "https://geschenke-manager-ec19e.web.app";
// Must match Brevo verified-sender record EXACTLY (case-sensitive).
// Context7: firebase-functions params; Wert in functions/.env (gitignored)
const MAIL_FROM = defineString("MAIL_FROM");
const UNSUB_SECRET = defineSecret("UNSUB_SECRET");
const BREVO_SMTP_USER = defineSecret("BREVO_SMTP_USER");
const BREVO_SMTP_PASS = defineSecret("BREVO_SMTP_PASS");

function sendMail(mail: MailContent): Promise<void> {
  return sendMailViaSmtp(mail, {
    user: BREVO_SMTP_USER.value(),
    pass: BREVO_SMTP_PASS.value(),
    from: MAIL_FROM.value(),
  });
}

const GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{2,29}$/;
function requireAuth(auth: { uid?: string } | undefined): string {
  if (!auth?.uid) {
    throw new HttpsError("unauthenticated", "Anonymous sign-in required");
  }
  return auth.uid;
}

function requireGroupId(value: unknown): string {
  if (typeof value !== "string" || !GROUP_ID_PATTERN.test(value)) {
    throw new HttpsError(
      "invalid-argument",
      "Group id must match ^[A-Za-z0-9][A-Za-z0-9-]{2,29}$",
    );
  }
  return value;
}

function requirePassword(value: unknown, field = "password"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpsError("invalid-argument", `${field} required`);
  }
  return value;
}

// ─── createGroup ────────────────────────────────────────
export const createGroup = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const groupId = requireGroupId((request.data as { groupId?: unknown })?.groupId);
  const password = requirePassword((request.data as { password?: unknown })?.password);

  const caller = { uid, ip: clientIp(request.rawRequest) };
  return runCreateGroup(db, caller, groupId, password, Date.now(), (info) =>
    logger.warn("createGroup rate-limited", info),
  );
});

// ─── joinGroup ──────────────────────────────────────────
export const joinGroup = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const groupId = requireGroupId((request.data as { groupId?: unknown })?.groupId);
  const password = requirePassword((request.data as { password?: unknown })?.password);
  // Rate-Limit je UID und je Client-IP (rateLimit.ts); Log ohne Passwort,
  // Gruppen-ID und IP.
  return runJoinGroup(db, { uid, ip: clientIp(request.rawRequest) }, groupId, password, {
    logRateLimited: ({ uid: who, scope }) =>
      logger.warn("joinGroup rate-limited", { uid: who, scope }),
  });
});

// ─── listMyGroups ───────────────────────────────────────
// Returns every groupId the caller is a member of. Uses a collectionGroup
// query over members docs where the `uid` field equals the caller's uid.
// Requires a single-field collection-group index on members.uid (defined
// in firestore.indexes.json).
export const listMyGroups = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const snap = await db
    .collectionGroup("members")
    .where("uid", "==", uid)
    .get();
  const groupIds = snap.docs
    .map((d) => d.ref.parent.parent?.id)
    .filter((x): x is string => !!x);
  logger.info("listMyGroups", {
    uid,
    isAnonymous: request.auth?.token?.firebase?.sign_in_provider === "anonymous",
    signInProvider: request.auth?.token?.firebase?.sign_in_provider ?? null,
    groupIds,
    count: groupIds.length,
  });
  return { groupIds };
});

// ─── changePassword ─────────────────────────────────────
export const changePassword = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const groupId = requireGroupId((request.data as { groupId?: unknown })?.groupId);
  const oldPassword = requirePassword(
    (request.data as { oldPassword?: unknown })?.oldPassword,
    "oldPassword",
  );
  const newPassword = requirePassword(
    (request.data as { newPassword?: unknown })?.newPassword,
    "newPassword",
  );

  await requireMember(db, groupId, uid);
  await verifyPassword(db, groupId, oldPassword);

  const newSalt = randomSalt();
  const newHash = await hashPassword(newPassword, newSalt);
  await db.doc(`groups/${groupId}/_meta/auth`).set({
    salt: newSalt,
    hash: newHash,
    version: 1,
  });

  return { ok: true };
});

// ─── notifyUpcomingBirthdays ────────────────────────────
//
// Läuft täglich 08:00 Europe/Vienna. Personen, deren Geburtstag 28–30 Tage
// entfernt ist, rutschen in den 30-Tage-Stack: alle Mitglieder mit
// notifyStack bekommen einen Push — außer der beschenkten Person selbst (auch
// nicht über geteilte Geräte-Tokens); sie bekommt stattdessen den Hinweis,
// ihre Wunschliste zu ergänzen. Einmal pro Person und Jahr (Marker in _push).
// Logik: push/birthdayJob.ts, push/birthday.ts, push/recipients.ts.
export const notifyUpcomingBirthdays = onSchedule(
  {
    region: REGION,
    schedule: "0 8 * * *",
    timeZone: "Europe/Vienna",
    ...JOB_RESOURCES,
  },
  async () => {
    const { sent, groups } = await runBirthdayPush(db);
    logger.info(
      `notifyUpcomingBirthdays: sent ${sent} push messages across ${groups} group(s)`,
    );
  },
);

// ─── deleteGroup ────────────────────────────────────────
export const deleteGroup = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const groupId = requireGroupId((request.data as { groupId?: unknown })?.groupId);
  const password = requirePassword((request.data as { password?: unknown })?.password);

  return runDeleteGroup(db, uid, groupId, password);
});

// ─── Birthday-reminder helpers ──────────────────────────

const UNSUB_TOKEN_TTL_MS = 365 * 86_400_000;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function signUnsubToken(personId: string, groupId: string): string {
  const exp = Date.now() + UNSUB_TOKEN_TTL_MS;
  const payload = `${groupId}|${personId}|${exp}`;
  const sig = crypto
    .createHmac("sha256", UNSUB_SECRET.value())
    .update(payload)
    .digest("hex");
  return Buffer.from(`${payload}|${sig}`).toString("base64url");
}

function verifyUnsubToken(
  token: string,
): { personId: string; groupId: string } | null {
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const parts = decoded.split("|");
    if (parts.length !== 4) return null;
    const [groupId, personId, expStr, sig] = parts;
    const exp = +expStr;
    if (!exp || Date.now() > exp) return null;
    const expected = crypto
      .createHmac("sha256", UNSUB_SECRET.value())
      .update(`${groupId}|${personId}|${exp}`)
      .digest("hex");
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return null;
    }
    return { groupId, personId };
  } catch {
    return null;
  }
}

function buildBirthdayMail(opts: {
  to: string;
  name: string;
  daysLeft: number;
  magicLink: string;
  unsubLink: string;
}): MailContent {
  const { to, name, daysLeft, magicLink, unsubLink } = opts;
  const safeName = escapeHtml(name);
  const safeMagic = escapeHtml(magicLink);
  const safeUnsub = escapeHtml(unsubLink);
  const subject = `🎂 In ${daysLeft} Tagen ist Geburtstag — magst du eine Wunschliste?`;

  const html = `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#FAF7F2;color:#1C1917;padding:24px;margin:0;">
  <div style="max-width:560px;margin:0 auto;background:white;border-radius:16px;padding:32px;border:1px solid #F0EBE6;">
    <h1 style="font-size:22px;margin:0 0 14px;letter-spacing:-0.01em;">Hi ${safeName} 🎉</h1>
    <p style="font-size:16px;line-height:1.55;color:#44403C;margin:0 0 12px;">
      In <b>${daysLeft} Tagen</b> ist dein Geburtstag.
    </p>
    <p style="font-size:15px;line-height:1.55;color:#57534E;margin:0 0 20px;">
      Deine Familie und Freunde planen schon, was sie dir schenken könnten. Verrate doch in einer kleinen Wunschliste, was du dir wünschst — lose Ideen sind völlig okay.
    </p>
    <p style="text-align:center;margin:28px 0;">
      <a href="${safeMagic}"
         style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg,#6366F1,#7C3AED);color:white;text-decoration:none;border-radius:12px;font-weight:600;font-size:15px;">
        Wunschliste öffnen
      </a>
    </p>
    <p style="font-size:13px;color:#78716C;text-align:center;line-height:1.5;margin:0;">
      Der Link führt dich ohne Passwort direkt rein — er ist 7 Tage gültig.
    </p>
  </div>
  <p style="text-align:center;font-size:11px;color:#A8A29E;margin:20px auto 0;line-height:1.6;max-width:560px;">
    Du bekommst diese Mail, weil dich jemand in der Geschenke-Manager-App eingetragen hat.<br>
    <a href="${safeUnsub}" style="color:#A8A29E;">Mail-Erinnerungen abbestellen</a>
  </p>
</body></html>`;

  const text = `Hi ${name},

in ${daysLeft} Tagen ist dein Geburtstag. Magst du eine Wunschliste schreiben? Lose Ideen reichen schon.

Wunschliste öffnen (ohne Passwort, 7 Tage gültig):
${magicLink}

— Geschenke-Manager

Mail-Erinnerungen abbestellen:
${unsubLink}`;

  return { to, subject, html, text };
}

// ─── sendBirthdayReminders (scheduled) ──────────────────
// Runs every day at 09:00 Europe/Berlin. Walks every persons doc across
// every group, looks at days-until-next-birthday, and if it hits one of
// the stage thresholds (60/30/14 ± tolerance) and the per-year marker
// hasn't been set yet, queues a mail to the Trigger-Email extension.
export const sendBirthdayReminders = onSchedule(
  {
    region: REGION,
    schedule: "every day 09:00",
    timeZone: "Europe/Berlin",
    ...JOB_RESOURCES,
    secrets: [UNSUB_SECRET, BREVO_SMTP_USER, BREVO_SMTP_PASS],
  },
  async () => {
    const { scanned, queued, failed } = await runBirthdayReminders(
      db,
      ({ to, name, daysLeft, magicToken, personId, groupId }) =>
        sendMail(
          buildBirthdayMail({
            to,
            name,
            daysLeft,
            magicLink: `${APP_URL}/m/${magicToken}`,
            unsubLink: `${APP_URL}/unsub?t=${signUnsubToken(personId, groupId)}`,
          }),
        ),
    );
    console.log(
      `birthday-reminders: scanned ${scanned} persons, queued ${queued} mails, ${failed} failed`,
    );
  },
);

// ─── consumeMagicToken ──────────────────────────────────
// Frontend hits /m/:token → calls this with { token }. We validate, mark
// the token consumed, ensure the caller's anonymous UID is a member of
// the target group, and return { groupId, personId } so the frontend
// can switch into that group and pre-select the person as the identity.
export const consumeMagicToken = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const tokenStr = (request.data as { token?: unknown })?.token;
  if (typeof tokenStr !== "string" || !/^[a-f0-9]{64}$/.test(tokenStr)) {
    throw new HttpsError("invalid-argument", "Invalid token format");
  }

  return redeemMagicToken(db, uid, tokenStr);
});

// ─── unsubscribeEmail (HTTP, HMAC-signed token) ─────────
// Public HTTPS endpoint linked from every reminder mail. No auth — the
// token in the URL is itself the credential (HMAC-signed, can't be
// forged without UNSUB_SECRET).
export const unsubscribeEmail = onRequest(
  { region: REGION, secrets: [UNSUB_SECRET], cors: false },
  async (req, res) => {
    const t = typeof req.query.t === "string" ? req.query.t : "";
    const decoded = t ? verifyUnsubToken(t) : null;

    if (!decoded) {
      res.status(400).type("html").send(
        renderHtmlPage(
          "Link ungültig",
          "Dieser Abmelde-Link ist abgelaufen oder ungültig. Falls du weiterhin Erinnerungen bekommen willst, brauchst du nichts tun.",
        ),
      );
      return;
    }

    try {
      await db
        .doc(`groups/${decoded.groupId}/persons/${decoded.personId}`)
        .update({ emailOptIn: false });
    } catch (err) {
      console.warn("unsubscribe: person update failed", err);
      // Person/group may have been deleted — still show success so the
      // user isn't worried.
    }

    res.status(200).type("html").send(
      renderHtmlPage(
        "Abgemeldet",
        "Du bekommst keine Geburtstags-Erinnerungen mehr für diese Person. Falls das ein Versehen war, kannst du die Mail-Adresse in der App jederzeit neu eintragen.",
      ),
    );
  },
);

// ─── sendTestMail (manual mail-pipeline check) ──────────
// User-facing knob in the Person profile. Sends one immediate mail to
// person.email so they can confirm the whole chain works (Trigger Email
// extension, SMTP credentials, sender verification). Caller must be a
// member of the group; limits and checks: mail/testMail.ts.
export const sendTestMail = onCall(
  { region: REGION, secrets: [UNSUB_SECRET, BREVO_SMTP_USER, BREVO_SMTP_PASS] },
  async (request) => {
    const uid = requireAuth(request.auth);
    const groupId = requireGroupId(
      (request.data as { groupId?: unknown })?.groupId,
    );
    const personId = (request.data as { personId?: unknown })?.personId;
    if (typeof personId !== "string" || personId.length === 0) {
      throw new HttpsError("invalid-argument", "personId required");
    }

    const caller = { uid, ip: clientIp(request.rawRequest) };
    return runTestMail(
      db,
      caller,
      groupId,
      personId,
      ({ to, name, magicToken }) =>
        sendMail(
          buildTestMail({
            to,
            name,
            magicLink: `${APP_URL}/m/${magicToken}`,
            unsubLink: `${APP_URL}/unsub?t=${signUnsubToken(personId, groupId)}`,
          }),
        ),
      Date.now(),
      (info) => logger.warn("sendTestMail rate-limited", info),
    );
  },
);

function buildTestMail(opts: {
  to: string;
  name: string;
  magicLink: string;
  unsubLink: string;
}): MailContent {
  const { to, name, magicLink, unsubLink } = opts;
  const safeName = escapeHtml(name);
  const safeMagic = escapeHtml(magicLink);
  const safeUnsub = escapeHtml(unsubLink);
  return {
    to,
    subject: "🧪 Test-Mail vom Geschenke-Manager",
    html: `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><title>Test-Mail</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#FAF7F2;color:#1C1917;padding:24px;margin:0;">
  <div style="max-width:560px;margin:0 auto;background:white;border-radius:16px;padding:32px;border:1px solid #F0EBE6;">
    <h1 style="font-size:22px;margin:0 0 14px;letter-spacing:-0.01em;">Hi ${safeName} 👋</h1>
    <p style="font-size:16px;line-height:1.55;color:#44403C;margin:0 0 12px;">
      Diese Test-Mail bestätigt, dass die Geburtstags-Erinnerungen für deine Adresse funktionieren.
    </p>
    <p style="font-size:15px;line-height:1.55;color:#57534E;margin:0 0 20px;">
      Wenn du das hier liest, läuft alles richtig. Vor deinem Geburtstag bekommst du automatisch eine Erinnerung mit Link zur Wunschliste.
    </p>
    <p style="text-align:center;margin:28px 0;">
      <a href="${safeMagic}" style="display:inline-block;padding:14px 28px;background:linear-gradient(135deg,#6366F1,#7C3AED);color:white;text-decoration:none;border-radius:12px;font-weight:600;font-size:15px;">
        Test-Link öffnen
      </a>
    </p>
    <p style="font-size:13px;color:#78716C;text-align:center;line-height:1.5;margin:0;">
      Der Link funktioniert wie der echte später — direkt rein in die Wunschliste, ohne Passwort. 7 Tage gültig.
    </p>
  </div>
  <p style="text-align:center;font-size:11px;color:#A8A29E;margin:20px auto 0;line-height:1.6;max-width:560px;">
    Test-Mail manuell ausgelöst aus deiner Geschenke-Manager-App.<br>
    <a href="${safeUnsub}" style="color:#A8A29E;">Mail-Erinnerungen abbestellen</a>
  </p>
</body></html>`,
    text: `Hi ${name},

das ist eine Test-Mail vom Geschenke-Manager.

Wenn du das hier liest, funktionieren die Geburtstags-Erinnerungen für deine Adresse. Vor deinem Geburtstag bekommst du automatisch einen Reminder.

Test-Link (öffnet Wunschliste, ohne Passwort, 7 Tage gültig):
${magicLink}

Abbestellen: ${unsubLink}`,
  };
}

// ─── sendTestPush (manueller Push-Check) ─────────────────
// Einstellungen → Mitteilungen → „Test-Push senden“: schickt an alle Geräte-
// Tokens des Aufrufers (pushTokens/{uid}) eine Test-Meldung und liefert die
// Anzahl zugestellter Meldungen. Aufrufer muss Mitglied der Gruppe sein.
export const sendTestPush = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request.auth);
  const groupId = requireGroupId(
    (request.data as { groupId?: unknown })?.groupId,
  );
  await requireMember(db, groupId, uid);
  return runTestPush(db, uid, groupId);
});

function renderHtmlPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;margin:64px auto;padding:32px;text-align:center;background:#FAF7F2;color:#1C1917;}
  h1{font-size:22px;margin:0 0 14px;letter-spacing:-0.01em;}
  p{font-size:15px;color:#57534E;line-height:1.55;}
  a{color:#7C3AED;}
</style></head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(body)}</p>
  <p style="margin-top:32px;font-size:13px;">
    <a href="${APP_URL}">Zurück zur App</a>
  </p>
</body></html>`;
}

// ───── Archive / History / Undo ──────────────────────────────────
// Cloud-Function-Trigger, der jede Update- oder Delete-Operation an den
// relevanten Group-Subcollections protokolliert. Das vor-dem-Write
// gespeicherte Doc landet in /groups/{groupId}/_archive/{archiveId} und
// kann vom Client per setDoc auf das Original-Doc wiederhergestellt
// werden. Sichert die App gegen versteckte Überschreibungs-Bugs (siehe
// ensureAutoGift-Vorfall am 2026-05-14). Welche Writes archiviert werden,
// entscheidet shouldArchive (./archive.ts) — Polls nur bei Statuswechsel.
export const archiveGroupDocChange = onDocumentWritten(
  {
    document: "groups/{groupId}/{collectionId}/{docId}",
    region: REGION,
  },
  async (event) => {
    const { groupId, collectionId, docId } = event.params;
    const before = event.data?.before;
    const after = event.data?.after;
    await archiveChange(db, {
      groupId,
      collectionId,
      docId,
      before: before?.exists ? before.data() : undefined,
      after: after?.exists ? after.data() : undefined,
    });
  },
);

// ───── Abstimmungs-Push ─────────────────────────────────────────
// onPollWritten: Start-Push an die Wahlberechtigten (ohne Starter, nie an die
// beschenkte Person). sweepPolls (alle 5 Min): Auto-Ende, Waisen, einmalige
// Erinnerung an alle ohne Stimme. Kein Ergebnis-Push. Logik: polls/*.
export { onPollWritten } from "./polls/onPollWritten";
export { sweepPolls } from "./polls/sweepPolls";
