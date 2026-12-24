// Prüfung der frei eingebbaren Personenfelder, bevor sie in eine Mail gehen.
// Die Firestore-Regeln prüfen bei persons weder Typ noch Länge.

const MAX_ADDRESS_LENGTH = 254;
const MAX_NAME_LENGTH = 60;
/** Trennzeichen für Listen, Anzeigenamen und Gruppen sind nicht erlaubt. */
const ADDRESS_PATTERN = /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+\.[^\s@,;:<>()[\]"\\]+$/;

/** Genau eine Mail-Adresse, sonst null (auch bei Listen oder falschem Typ). */
export function singleAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim();
  return address.length <= MAX_ADDRESS_LENGTH && ADDRESS_PATTERN.test(address) ? address : null;
}

/**
 * Name für den Mailtext: eine Zeile, höchstens 60 Zeichen und nichts, was
 * Mailprogramme selbst zu einem Link machen ("Dr. Huber" bleibt unverändert).
 */
export function mailName(value: unknown): string {
  if (typeof value !== "string") return "";
  const oneLine = value
    .normalize("NFKC")
    // Unsichtbare Formatzeichen weg; der Verbinder U+200D hält Emojis zusammen.
    .replace(/(?!\u200d)\p{Cf}/gu, "")
    .replace(/[\p{Cc}\p{Z}]+/gu, " ")
    .replace(/[/\\:@<>]+/g, " ")
    .replace(/([.。])(?=[^\s.。])/gu, "$1 ")
    .replace(/ {2,}/g, " ")
    .trim();
  return [...oneLine].slice(0, MAX_NAME_LENGTH).join("").trim();
}
