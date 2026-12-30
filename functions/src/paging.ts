// Seitenweises Lesen mit einer Grenze je Gruppe, für die geplanten Läufe und
// den Abstimmungs-Push: Der Speicherbedarf hängt so nicht davon ab, wie viel
// in einer Gruppe liegt, und eine sehr große Gruppe hält die anderen nicht auf.
// Context7: @google-cloud/firestore (orderBy documentId, startAfter, limit).

import {
  DocumentReference,
  FieldPath,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";

/** Docs je Abfrage. Bewusst klein: Eine Seite liegt immer ganz im Speicher. */
export const PAGE_SIZE = 5;

/** Speicher und Laufzeit der geplanten Läufe (Standard: 256 MiB, 60 s). */
export const JOB_RESOURCES = { memory: "2GiB", timeoutSeconds: 300 } as const;

export interface GroupLimits {
  docs: number;
  bytes: number;
}

/** Weit über jedem Freundeskreis: 500 Personen, Mitglieder … bzw. 4 MB je Lesevorgang. */
export const GROUP_LIMITS: GroupLimits = { docs: 500, bytes: 4_000_000 };

export class GroupTooLargeError extends Error {
  constructor(groupId: string) {
    super(`Gruppe ${groupId} ist größer als vorgesehen`);
  }
}

/** Auch ein leerer Wert ist im Speicher ein eigenes Objekt. */
const BYTES_PER_VALUE = 64;

/** Ungefährer Platz eines Firestore-Werts im Speicher. */
function sizeOf(value: unknown): number {
  if (typeof value === "string") return BYTES_PER_VALUE + value.length;
  if (value instanceof Uint8Array) return BYTES_PER_VALUE + value.byteLength;
  if (Array.isArray(value)) return value.reduce<number>((sum, v) => sum + sizeOf(v), BYTES_PER_VALUE);
  if (value && typeof value === "object") {
    if (Object.getPrototypeOf(value) === Object.prototype) {
      return Object.entries(value).reduce((sum, [k, v]) => sum + k.length + sizeOf(v), BYTES_PER_VALUE);
    }
    if (value instanceof DocumentReference) return BYTES_PER_VALUE + value.path.length;
    // VectorValue; firebase-admin exportiert die Klasse nicht.
    const vector = value as { toArray?: () => number[] };
    if (typeof vector.toArray === "function") return BYTES_PER_VALUE * (1 + vector.toArray().length);
  }
  return BYTES_PER_VALUE;
}

/** Zählt Docs und Größe mit und wirft, sobald eine Grenze überschritten ist. */
export function groupBudget(groupId: string, limits: GroupLimits = GROUP_LIMITS): (data: unknown) => void {
  let docs = 0;
  let bytes = 0;
  return (data) => {
    docs += 1;
    bytes += sizeOf(data);
    if (docs > limits.docs || bytes > limits.bytes) throw new GroupTooLargeError(groupId);
  };
}

/**
 * Alle Docs einer Abfrage innerhalb einer Gruppe. Wirft GroupTooLargeError,
 * statt still zu kürzen: Fehlte ein Mitglied, wären die Geräte der beschenkten
 * Person nicht mehr gesperrt.
 */
export async function readGroupDocs(
  query: Query,
  groupId: string,
  limits: GroupLimits = GROUP_LIMITS,
): Promise<QueryDocumentSnapshot[]> {
  const spend = groupBudget(groupId, limits);
  const out: QueryDocumentSnapshot[] = [];
  let next = query;
  for (;;) {
    const { docs } = await next.limit(PAGE_SIZE).get();
    for (const doc of docs) {
      spend(doc.data());
      out.push(doc);
    }
    if (docs.length < PAGE_SIZE) return out;
    next = query.startAfter(docs[docs.length - 1]);
  }
}

/**
 * Geht die Docs einer Sammlungsgruppe (groups/{gid}/x/{id}) Seite für Seite
 * durch. Ist eine Gruppe über der Grenze oder liefert `visit` "skip-group", geht es
 * hinter ihr weiter, ohne den Rest zu lesen. Docs außerhalb von groups/
 * kommen mit `groupId` null an.
 */
export async function eachDocByGroup(
  db: Firestore,
  query: Query,
  visit: (doc: QueryDocumentSnapshot, groupId: string | null) => Promise<"skip-group" | undefined>,
  limits: GroupLimits = GROUP_LIMITS,
): Promise<void> {
  const ordered = query.orderBy(FieldPath.documentId());
  let next = ordered;
  let current: string | null = null;
  let spend = groupBudget("");
  for (;;) {
    let page = (await next.limit(PAGE_SIZE).get()).docs;
    const last = page.length === PAGE_SIZE ? page[page.length - 1].ref : null;
    let jump: DocumentReference | null = null;

    // Erst die ganze Seite zählen, dann besuchen: `visit` liest selbst weiter,
    // bis dahin sollen Docs über der Grenze aus dem Speicher sein.
    const todo: { doc: QueryDocumentSnapshot; groupId: string | null }[] = [];
    for (const doc of page) {
      const groupRef = doc.ref.parent.parent;
      const groupId = groupRef?.parent?.id === "groups" && !groupRef.parent.parent ? groupRef.id : null;
      if (groupId !== current) {
        current = groupId;
        spend = groupBudget(groupId ?? "", limits);
      }
      if (groupId !== null) {
        try {
          spend(doc.data());
        } catch (err) {
          if (!(err instanceof GroupTooLargeError)) throw err;
          logger.warn(err.message);
          jump = behindGroup(db, doc.ref);
          break;
        }
      }
      todo.push({ doc, groupId });
    }
    page = [];

    for (const { doc, groupId } of todo) {
      if ((await visit(doc, groupId)) === "skip-group" && groupId !== null) {
        jump = behindGroup(db, doc.ref);
        break;
      }
    }

    if (jump) {
      next = ordered.startAfter(jump);
      current = null; // Docs hinter dem Sprung werden neu gelesen und neu gezählt
    } else if (last) {
      next = ordered.startAfter(last);
    } else {
      return;
    }
  }
}

/**
 * Zeiger hinter alles aus der Gruppe von `ref` und vor die nächste Gruppe:
 * „!“ kommt vor jedem Zeichen, das in einer Gruppen-ID stehen darf.
 */
function behindGroup(db: Firestore, ref: DocumentReference): DocumentReference {
  return db.doc(`groups/${ref.parent.parent?.id}!/${ref.parent.id}/x`);
}
