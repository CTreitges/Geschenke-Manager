import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { shouldArchive } from "./archive";

export interface DocChange {
  groupId: string;
  collectionId: string;
  docId: string;
  before: Record<string, unknown> | undefined;
  after: Record<string, unknown> | undefined;
}

/** Kern von archiveGroupDocChange: Vorher-Stand nach _archive schreiben. */
export async function archiveChange(db: Firestore, change: DocChange): Promise<void> {
  const { groupId, collectionId, docId, before, after } = change;
  // !before: Create-Events brauchen kein Archiv (auch in shouldArchive).
  if (!before || !shouldArchive(collectionId, before, after)) return;

  const op = !after ? "delete" : "update";
  const archive = db.collection(`groups/${groupId}/_archive`);

  await archive.doc().set({
    collection: collectionId,
    docId,
    op,
    data: before,
    archivedAt: FieldValue.serverTimestamp(),
  });

  logger.info("archived", { groupId, collectionId, docId, op });

  // Cleanup: max 20 Archive pro (collection, docId). Älteste werden
  // entfernt, damit eine einzelne Karte nicht hunderte Versionen
  // ansammelt.
  try {
    const snap = await archive
      .where("collection", "==", collectionId)
      .where("docId", "==", docId)
      .orderBy("archivedAt", "desc")
      .get();
    if (snap.size > 20) {
      const toDelete = snap.docs.slice(20);
      const batch = db.batch();
      toDelete.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  } catch (err) {
    logger.warn("archive cleanup failed", { err });
  }
}
