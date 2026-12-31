import type { DriveTransport, RemoteBlockTransport } from '@paymentplan/sync';
import type { VaultSession } from './session.ts';
export interface SyncResult { readonly downloaded: number; readonly uploaded: number; readonly remaining: number }
export interface DownloadProgress { readonly received: number; readonly total: number }
type ReportProgress = (progress: DownloadProgress) => void;

export async function synchronize(session: VaultSession, remote: RemoteBlockTransport, report?: ReportProgress): Promise<SyncResult> {
  await session.refresh();
  const files = [], cursors = new Set<string>(); let cursor: string | null = null;
  do {
    const page = await remote.list(session.header.vaultId, cursor); files.push(...page.files); cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw Error('El servidor repitió una página.'); if (cursor) cursors.add(cursor);
    if (files.length > 100_000 || cursors.size > 1000) throw Error('La cartera excede el límite de esta versión.');
  } while (cursor);
  const known = new Set((await session.backup()).blocks.map(b => b.blockId));
  const missing = files.filter(file => {
    if (file.vaultId !== session.header.vaultId) throw Error('El servidor mezcló carteras.');
    if (known.has(file.blockId)) return false;
    known.add(file.blockId);
    return true;
  });
  let downloaded = 0, uploaded = 0;
  const batchSize = 6;
  report?.({ received: 0, total: missing.length });
  for (let start = 0; start < missing.length; start += batchSize) {
    const blocks = await Promise.all(missing.slice(start, start + batchSize).map(async file => {
      const block = await remote.download(file.remoteId);
      if (block.blockId !== file.blockId) throw Error('La identidad remota no coincide con el bloque.');
      return block;
    }));
    await session.receive(blocks);
    downloaded += blocks.length;
    report?.({ received: downloaded, total: missing.length });
  }
  // Never acknowledge before remote upload succeeds; a lost response leaves the block queued.
  const uploadedIds = new Set(files.map(file => file.blockId));
  for (const block of await session.pending()) {
    if (!uploadedIds.has(block.blockId)) { await remote.upload(block); uploaded++; }
    await session.acknowledge(block.blockId);
  }
  return { downloaded, uploaded, remaining: session.pendingCount };
}
export async function synchronizeDrive(session: VaultSession, remote: DriveTransport, report?: ReportProgress): Promise<SyncResult> {
  await remote.publishHeader(session.header);
  return synchronize(session, remote, report);
}
