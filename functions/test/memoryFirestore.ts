// In-Memory-Firestore für Unit-Tests der Functions (kein Emulator nötig).
// Bildet nur ab, was polls/* und push/* aufrufen: doc/collection/
// collectionGroup mit where("==")-Filter, getAll, create/update/set und
// runTransaction (Reads zuerst, Writes beim Commit), dazu recursiveDelete,
// listCollections, merge und Punktpfade in update, limit/startAfter in Pfad-
// reihenfolge und select() ohne Felder. Liegt außerhalb von
// src/, damit tsc es nicht nach lib/ baut und es nie deployt wird.

import type { Firestore } from "firebase-admin/firestore";
import type { BatchResponse, MulticastMessage } from "firebase-admin/messaging";

type Data = Record<string, unknown>;

export interface MemoryFirestoreOptions {
  /** Läuft vor jeder Transaktion — simuliert parallele Writes (z. B. Verlängern). */
  beforeTransaction?: (docs: Map<string, Data>) => void;
  /** Liefert eine Abfrage mehr Docs, „stürzt der Prozess ab“: get() kehrt nie zurück, `crashed` wirft. */
  maxDocsPerGet?: number;
  /** Läuft je von recursiveDelete gelöschtem Doc — ersetzt den Firestore-Trigger. */
  onDelete?: (path: string, before: Data) => void;
}

interface Snap {
  id: string;
  exists: boolean;
  ref: DocRef;
  data: () => Data | undefined;
}

interface DocRef {
  id: string;
  path: string;
  parent: CollRef;
  get: () => Promise<Snap>;
  create: (data: Data) => Promise<void>;
  set: (data: Data, opts?: { merge?: boolean }) => Promise<void>;
  update: (data: unknown, ...rest: unknown[]) => Promise<void>;
  delete: () => Promise<void>;
  listCollections: () => Promise<CollRef[]>;
}

interface CollRef {
  id: string;
  path: string;
  parent: DocRef | null;
}

export function memoryFirestore(initial: Record<string, Data>, options: MemoryFirestoreOptions = {}) {
  const docs = new Map<string, Data>(Object.entries(initial));
  let autoId = 0;

  const segments = (path: string) => path.split("/").filter(Boolean);
  /** Reihenfolge wie Firestore nach documentId: Abschnitt für Abschnitt. */
  const comparePaths = (a: string, b: string): number => {
    const [x, y] = [segments(a), segments(b)];
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return x.length - y.length;
  };
  let crash: (err: Error) => void = () => undefined;
  const crashed = new Promise<never>((_, reject) => {
    crash = reject;
  });
  crashed.catch(() => undefined);

  function collRef(path: string): CollRef {
    const parts = segments(path);
    return {
      id: parts[parts.length - 1],
      path,
      parent: parts.length > 1 ? docRef(parts.slice(0, -1).join("/")) : null,
    };
  }

  function snapOf(path: string): Snap {
    const data = docs.get(path);
    return { id: segments(path).pop() as string, exists: data !== undefined, ref: docRef(path), data: () => data };
  }

  function applyUpdate(path: string, data: unknown) {
    const cur = docs.get(path);
    if (!cur) throw Object.assign(new Error(`NOT_FOUND ${path}`), { code: 5 });
    // Nur die Objekt-Form; die FieldPath-Form (Token-Cleanup) ist hier ein No-op.
    if (!data || typeof data !== "object" || data.constructor !== Object) return;
    const next: Data = { ...cur };
    for (const [key, value] of Object.entries(data)) {
      const [field, ...rest] = key.split(".");
      // Punktpfad "a.b" setzt nur den Eintrag b im Feld a.
      next[field] = rest.length ? { ...(next[field] as Data | undefined), [rest.join(".")]: value } : value;
    }
    docs.set(path, next);
  }

  function applySet(path: string, data: Data, opts?: { merge?: boolean }) {
    docs.set(path, opts?.merge ? { ...docs.get(path), ...data } : data);
  }

  function applyCreate(path: string, data: Data) {
    if (docs.has(path)) throw Object.assign(new Error(`ALREADY_EXISTS ${path}`), { code: 6 });
    docs.set(path, data);
  }

  function docRef(path: string): DocRef {
    const parts = segments(path);
    return {
      id: parts[parts.length - 1],
      path,
      parent: collRef(parts.slice(0, -1).join("/")),
      get: async () => snapOf(path),
      create: async (data) => applyCreate(path, data),
      set: async (data, opts) => applySet(path, data, opts),
      update: async (data) => applyUpdate(path, data),
      delete: async () => void docs.delete(path),
      listCollections: async () => {
        const below = [...docs.keys()].filter((k) => k.startsWith(`${path}/`));
        return [...new Set(below.map((k) => segments(k)[parts.length]))].map((id) => collRef(`${path}/${id}`));
      },
    };
  }

  /** Direkte Kinder-Docs einer Collection. */
  function childrenOf(path: string): string[] {
    const depth = segments(path).length + 1;
    return [...docs.keys()].filter((k) => k.startsWith(`${path}/`) && segments(k).length === depth);
  }

  interface QueryState {
    filters: [string, unknown][];
    max?: number;
    after?: string;
    idsOnly?: boolean;
  }

  function query(paths: () => string[], state: QueryState = { filters: [] }) {
    const { filters, max, after, idsOnly } = state;
    const more = (extra: Partial<QueryState>) => query(paths, { ...state, ...extra });
    return {
      where: (field: string, op: string, value: unknown) => {
        if (op !== "==") throw new Error(`memoryFirestore: Operator ${op} nicht unterstützt`);
        return more({ filters: [...filters, [field, value]] });
      },
      // Reihenfolge ist für die Tests egal.
      orderBy: () => more({}),
      limit: (n: number) => more({ max: n }),
      startAfter: (cursor: { path?: string; ref?: DocRef }) => more({ after: cursor.ref?.path ?? cursor.path }),
      select: (...fields: string[]) => {
        if (fields.length > 0) throw new Error("memoryFirestore: select nur ohne Felder");
        return more({ idsOnly: true });
      },
      get: async () => {
        const matching = paths()
          .filter((p) => filters.every(([f, v]) => docs.get(p)?.[f] === v))
          .sort(comparePaths)
          .filter((p) => after === undefined || comparePaths(p, after) > 0)
          .slice(0, max);
        if (options.maxDocsPerGet !== undefined && matching.length > options.maxDocsPerGet) {
          crash(new Error(`Speicher voll: ${matching.length} Docs in einer Abfrage`));
          return new Promise<never>(() => undefined);
        }
        return { docs: matching.map((p) => (idsOnly ? { ...snapOf(p), data: () => ({}) } : snapOf(p))), size: matching.length, empty: matching.length === 0 };
      },
    };
  }

  const db = {
    doc: (path: string) => {
      // Wie das Admin-SDK: eine ungerade Zahl an Abschnitten ist kein Dokument.
      if (path.includes("//") || segments(path).length % 2 !== 0) throw new Error(`Kein Dokument-Pfad: ${path}`);
      return docRef(path);
    },
    collection: (path: string) => ({
      ...collRef(path),
      ...query(() => childrenOf(path)),
      listDocuments: async () => {
        const depth = segments(path).length;
        const below = [...docs.keys()].filter((k) => k.startsWith(`${path}/`));
        return [...new Set(below.map((k) => segments(k)[depth]))].sort().map((id) => docRef(`${path}/${id}`));
      },
      doc: (id: string = `auto${++autoId}`) => docRef(`${path}/${id}`),
      add: async (data: Data) => {
        const ref = docRef(`${path}/auto${++autoId}`);
        docs.set(ref.path, data);
        return ref;
      },
    }),
    collectionGroup: (id: string) =>
      query(() =>
        [...docs.keys()].filter((k) => {
          const parts = segments(k);
          return parts.length % 2 === 0 && parts[parts.length - 2] === id;
        }),
      ),
    recursiveDelete: async (ref: DocRef | CollRef) => {
      for (const path of [...docs.keys()].filter((k) => k === ref.path || k.startsWith(`${ref.path}/`))) {
        const before = docs.get(path) as Data;
        docs.delete(path);
        options.onDelete?.(path, before);
      }
    },
    getAll: async (...refs: DocRef[]) => refs.map((r) => snapOf(r.path)),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      options.beforeTransaction?.(docs);
      const writes: (() => void)[] = [];
      const tx = {
        get: async (ref: DocRef) => snapOf(ref.path),
        update: (ref: DocRef, data: Data) => {
          writes.push(() => applyUpdate(ref.path, data));
          return tx;
        },
        set: (ref: DocRef, data: Data, opts?: { merge?: boolean }) => {
          writes.push(() => applySet(ref.path, data, opts));
          return tx;
        },
        create: (ref: DocRef, data: Data) => {
          writes.push(() => applyCreate(ref.path, data));
          return tx;
        },
        delete: (ref: DocRef) => {
          writes.push(() => docs.delete(ref.path));
          return tx;
        },
      };
      const result = await fn(tx);
      writes.forEach((w) => w());
      return result;
    },
    // Batch wie die Transaktion: Writes erst beim Commit.
    batch: () => {
      const writes: (() => void)[] = [];
      const batch = {
        set: (ref: DocRef, data: Data) => {
          writes.push(() => docs.set(ref.path, data));
          return batch;
        },
        update: (ref: DocRef, data: Data) => {
          writes.push(() => applyUpdate(ref.path, data));
          return batch;
        },
        commit: async () => {
          writes.forEach((w) => w());
        },
      };
      return batch;
    },
  };

  /** Alle Docs direkt unter `path` (z. B. groups/g1/_push) als Pfad → Daten. */
  const list = (path: string) => Object.fromEntries(childrenOf(path).map((p) => [p, docs.get(p)]));

  return { db: db as unknown as Firestore, docs, list, crashed };
}

/** Versand-Attrappe: merkt sich jede Multicast-Nachricht, alle Tokens „zugestellt“. */
export function captureTransport() {
  const messages: MulticastMessage[] = [];
  const groups: string[] = [];
  const transportFor = (groupId: string) => async (message: MulticastMessage): Promise<BatchResponse> => {
    messages.push(message);
    groups.push(groupId);
    return {
      successCount: message.tokens.length,
      failureCount: 0,
      responses: message.tokens.map(() => ({ success: true, messageId: "test" })),
    };
  };
  return { messages, groups, transportFor };
}
