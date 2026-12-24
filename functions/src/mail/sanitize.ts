// Prüfung der frei eingebbaren Personenfelder, bevor sie in eine Mail gehen.
// Die Firestore-Regeln prüfen bei persons weder Typ noch Länge.

import { domainToASCII } from "url";

const MAX_ADDRESS_LENGTH = 254;
const MAX_NAME_LENGTH = 60;
/** Übliche Zeichen vor dem @; keine Listen, Anzeigenamen oder Steuerzeichen. */
const LOCAL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
/** Die Endung enthält einen Buchstaben, sonst wäre es eine IP-Adresse. */
const DOMAIN_PATTERN = /^([a-z0-9_-]+\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/;
/** Daran schneidet domainToASCII ab oder wandelt um, statt abzulehnen. */
const NOT_IN_DOMAIN = /[/?#\\%:]/;

/**
 * Genau eine Mail-Adresse, sonst null (auch bei Listen oder falschem Typ). Die
 * Domain kommt in einheitlicher Schreibweise zurück, damit Versand und
 * Rate-Limit dieselbe Adresse sehen.
 */
export function singleAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_ADDRESS_LENGTH) return null;
  const address = value.trim();
  if (/[\p{C}\p{Z}]/u.test(address)) return null;
  const [local, domain, ...rest] = address.split("@");
  if (!domain || rest.length > 0 || !LOCAL_PATTERN.test(local) || NOT_IN_DOMAIN.test(domain)) return null;
  const asciiDomain = domainToASCII(domain);
  return DOMAIN_PATTERN.test(asciiDomain) ? `${local}@${asciiDomain}` : null;
}

/**
 * Name für den Mailtext: eine Zeile, höchstens 60 Zeichen und nichts, was
 * Mailprogramme selbst zu einem Link machen ("Dr. Huber" bleibt unverändert).
 */
export function mailName(value: unknown): string {
  if (typeof value !== "string") return "";
  const oneLine = value
    // Zuerst grob kürzen: normalize braucht für lange Zeichenketten Minuten.
    .slice(0, 4 * MAX_NAME_LENGTH)
    .normalize("NFKC")
    // Unsichtbare Formatzeichen weg; der Verbinder U+200D hält Emojis zusammen.
    .replace(/(?!\u200d)[\p{Cf}\p{Cs}]/gu, "")
    .replace(/[\p{Cc}\p{Z}]+/gu, " ")
    .replace(/[/\\:@<>]+/g, " ")
    .replace(/([.。])(?=[^\s.。])/gu, "$1 ")
    .replace(/ {2,}/g, " ")
    .trim();
  return [...oneLine].slice(0, MAX_NAME_LENGTH).join("").trim();
}
