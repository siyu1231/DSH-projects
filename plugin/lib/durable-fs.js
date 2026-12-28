/** Directory fsync after rename, where the platform supports it. */
import { openSync, closeSync, fsyncSync } from 'node:fs'
// ponytail: Windows has no directory fsync (EPERM on a directory handle); NTFS keeps the metadata journal.
export function syncDirectory(path) {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
// Windows refuses FlushFileBuffers on a read-only handle, so open the file writable there.
export function syncFile(path) {
  const fd = openSync(path, process.platform === 'win32' ? 'r+' : 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
