import type { Firestore } from "firebase-admin/firestore";
import { createHash } from "crypto";
import { isIPv4, isIPv6 } from "net";

// Rate-Limits der Functions: joinGroup (Security Tier 2), createGroup und
// sendTestMail. Für joinGroup gilt: Gezählt wird je Aufrufer –
// nie je Gruppe allein, sonst könnte ein Dritter mit falschen Passwörtern
// alle echten Mitglieder einer Gruppe aussperren.
//  - uid: enge Grenze; reicht gegen einen einzelnen Client.
//  - ip:  weitere Grenze, weil anonyme UIDs nichts kosten (neues Konto je
//         5 Versuche). Hoch genug für mehrere Leute im selben WLAN/NAT.
// Feste Fenster ab dem ersten Versuch; danach beginnt die Zählung neu.

export const JOIN_WINDOW_MS = 15 * 60 * 1000;
export const JOIN_MAX_ATTEMPTS_PER_UID = 5;
export const JOIN_MAX_ATTEMPTS_PER_IP = 20;

const HOUR_MS = 60 * 60 * 1000;
const CREATE_WINDOW_MS = HOUR_MS;
const CREATE_MAX_PER_UID = 10;
const CREATE_MAX_PER_IP = 30;

// Test-Mails: Die Grenze je Empfänger schützt Dritte, die Gesamtgrenze das
// Tageskontingent des Mailanbieters, das auch die Erinnerungen brauchen.
const TEST_MAIL_WINDOW_MS = 24 * HOUR_MS;
const TEST_MAIL_MAX_PER_UID = 5;
const TEST_MAIL_MAX_PER_IP = 10;
const TEST_MAIL_MAX_PER_RECIPIENT = 3;
const TEST_MAIL_MAX_TOTAL = 50;

/** Zähler-Sammlung; in firestore.rules für Clients komplett gesperrt. */
export const RATE_LIMIT_COLLECTION = "_rateLimits";

export type LimitScope = "uid" | "ip" | "recipient" | "total";

/** Ein Zähler: höchstens `max` Versuche je Fenster. */
interface LimitRule {
  scope: LimitScope;
  path: string;
  max: number;
  windowMs: number;
}

interface Counter {
  count: number;
  windowStart: number;
}

/**
 * Client-IP für den Zähler. Der rechte X-Forwarded-For-Eintrag stammt vom
 * Google Front End; alles links davon kann der Client selbst setzen (sonst
 * ließe sich die IP-Grenze umgehen oder eine fremde IP aussperren).
 * rawRequest.ip ist mit `trust proxy` der linke Eintrag – nur Fallback.
 */
export function clientIp(req: { headers?: Record<string, string | string[] | undefined>; ip?: string } | undefined): string | undefined {
  const header = req?.headers?.["x-forwarded-for"];
  const raw = Array.isArray(header) ? header.join(",") : header;
  const last = raw?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return last || req?.ip || undefined;
}

/** IPv6 → 8 Hextets (Zahlen); eingebettetes IPv4 am Ende wird mit umgerechnet. */
function ipv6Groups(addr: string): number[] {
  let s = addr;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    s = s.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  const part = (x: string | undefined) => (x ? x.split(":").map((h) => parseInt(h, 16)) : []);
  const h = part(head);
  const t = part(tail);
  const zeros = tail === undefined ? [] : new Array(8 - h.length - t.length).fill(0);
  return [...h, ...zeros, ...t];
}

/**
 * Schlüssel des IP-Zählers. IPv6 auf das /64-Präfix gekürzt: Ein Anschluss
 * bekommt meist ein ganzes /64, die hinteren 64 Bit wechselt der Client
 * beliebig (Privacy Extensions) – sonst wäre jede Adresse ein neuer Zähler.
 * IPv4 bleibt, IPv4-mapped IPv6 (::ffff:a.b.c.d) zählt als IPv4.
 * Leere oder kaputte Adressen haben keinen Schlüssel: In einem gemeinsamen
 * Zähler würden sich fremde Leute gegenseitig aussperren.
 */
export function ipBucket(ip: string): string | undefined {
  const addr = ip.trim().replace(/%.*$/, "");
  if (isIPv4(addr)) return addr;
  if (!isIPv6(addr)) return undefined;
  const g = ipv6Groups(addr);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff].join(".");
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/** Für eine Firestore-TTL-Policy auf `_rateLimits.expireAt` (DEPLOY.md, Schritt 6). */
function expireAt(windowStart: number, windowMs: number): Date {
  return new Date(windowStart + 2 * windowMs);
}

export interface Caller {
  uid: string;
  /** Client-IP laut rawRequest; fehlt sie oder ist sie kaputt, zählt nur die UID. */
  ip?: string;
}

function counterPath(prefix: string, scope: LimitScope, key: string): string {
  // IPv6 enthält ":" – in Doc-IDs erlaubt, "/" nicht.
  return `${RATE_LIMIT_COLLECTION}/${prefix}_${scope}_${key.replace(/\//g, "_")}`;
}

function callerRules(prefix: string, caller: Caller, windowMs: number, maxPerUid: number, maxPerIp: number): LimitRule[] {
  const rules: LimitRule[] = [
    { scope: "uid", path: counterPath(prefix, "uid", caller.uid), max: maxPerUid, windowMs },
  ];
  const bucket = caller.ip && ipBucket(caller.ip);
  if (bucket) rules.push({ scope: "ip", path: counterPath(prefix, "ip", bucket), max: maxPerIp, windowMs });
  return rules;
}

const joinRules = (caller: Caller): LimitRule[] =>
  callerRules("join", caller, JOIN_WINDOW_MS, JOIN_MAX_ATTEMPTS_PER_UID, JOIN_MAX_ATTEMPTS_PER_IP);

function current(data: Partial<Counter> | undefined, now: number, windowMs: number): Counter {
  if (!data || typeof data.count !== "number" || typeof data.windowStart !== "number") {
    return { count: 0, windowStart: now };
  }
  if (now - data.windowStart >= windowMs) return { count: 0, windowStart: now };
  return { count: data.count, windowStart: data.windowStart };
}

/**
 * Zählt einen Versuch in allen Zählern oder, wenn einer voll ist, in keinem.
 * Liefert den gesperrten Scope oder null (Versuch gezählt).
 */
async function reserve(db: Firestore, rules: LimitRule[], now: number): Promise<LimitScope | null> {
  return db.runTransaction(async (tx) => {
    const refs = rules.map((r) => db.doc(r.path));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    const counters = snaps.map((s, i) => current(s.data() as Partial<Counter> | undefined, now, rules[i].windowMs));
    const blocked = rules.find((r, i) => counters[i].count >= r.max);
    if (blocked) return blocked.scope;
    refs.forEach((ref, i) => {
      const c = counters[i];
      tx.set(ref, { count: c.count + 1, windowStart: c.windowStart, expireAt: expireAt(c.windowStart, rules[i].windowMs) });
    });
    return null;
  });
}

/**
 * Reserviert einen Versuch in einer Transaktion, *bevor* das Passwort
 * geprüft wird – sonst kämen parallele Anfragen alle an der Grenze vorbei.
 */
export async function reserveJoinAttempt(db: Firestore, caller: Caller, now: number): Promise<LimitScope | null> {
  return reserve(db, joinRules(caller), now);
}

/** Zählt jeden Anlege-Versuch, auch für vergebene IDs (nicht durchprobierbar). */
export async function reserveGroupCreation(db: Firestore, caller: Caller, now: number): Promise<LimitScope | null> {
  return reserve(db, callerRules("create", caller, CREATE_WINDOW_MS, CREATE_MAX_PER_UID, CREATE_MAX_PER_IP), now);
}

/**
 * Gehashter Schlüssel je Postfach. Groß-/Kleinschreibung, "+Zusatz" und Punkte
 * vor dem @ zählen nicht: Viele Anbieter stellen all das demselben Postfach zu.
 */
function recipientKey(address: string): string {
  const [local, domain] = address.toLowerCase().split("@");
  const mailbox = `${local.replace(/\+.*$/, "").replace(/\./g, "")}@${domain}`;
  return createHash("sha256").update(mailbox).digest("hex").slice(0, 32);
}

/** Zählt eine Test-Mail je Nutzer, Client-IP, Empfänger und insgesamt. */
export async function reserveTestMail(
  db: Firestore,
  caller: Caller,
  recipient: string,
  now: number,
): Promise<LimitScope | null> {
  const windowMs = TEST_MAIL_WINDOW_MS;
  return reserve(
    db,
    [
      ...callerRules("testmail", caller, windowMs, TEST_MAIL_MAX_PER_UID, TEST_MAIL_MAX_PER_IP),
      {
        scope: "recipient",
        path: counterPath("testmail", "recipient", recipientKey(recipient)),
        max: TEST_MAIL_MAX_PER_RECIPIENT,
        windowMs,
      },
      { scope: "total", path: counterPath("testmail", "total", "all"), max: TEST_MAIL_MAX_TOTAL, windowMs },
    ],
    now,
  );
}

/**
 * Nach erfolgreichem Beitritt nur den eigenen Versuch zurückgeben – nicht
 * den Zähler löschen: Sonst setzt ein Beitritt zur selbst angelegten Gruppe
 * die Fehlversuche gegen eine fremde Gruppe zurück. Echte Beitritte aus
 * einem WLAN verbrauchen so keine IP-Versuche.
 */
export async function releaseJoinAttempt(db: Firestore, caller: Caller, now: number): Promise<void> {
  const rules = joinRules(caller);
  await db.runTransaction(async (tx) => {
    const refs = rules.map((r) => db.doc(r.path));
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    refs.forEach((ref, i) => {
      if (!snaps[i].exists) return;
      const { windowMs } = rules[i];
      const c = current(snaps[i].data() as Partial<Counter> | undefined, now, windowMs);
      if (c.count > 0) tx.set(ref, { count: c.count - 1, windowStart: c.windowStart, expireAt: expireAt(c.windowStart, windowMs) });
    });
  });
}
