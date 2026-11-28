/**
 * The startup error screen never shows a bare OS error as its explanation: `StartupError.detail` is whatever the
 * system said («Отказано в доступе. (os error 5)», an English SQLite sentence …) and goes under «Подробности».
 * This turns the Windows error code inside it into one plain sentence about what to check.
 */

import { t, type Key } from '@/i18n';

/** Windows error code from a Rust `io::Error` text («… (os error 5)»), or null. */
export function osErrorCode(detail: string): number | null {
  const m = /\(os error (\d+)\)/i.exec(detail) ?? /\bos error (\d+)\b/i.exec(detail);
  return m ? Number(m[1]) : null;
}

const BY_CODE: Array<[codes: number[], text: Key]> = [
  [[5, 1314], 'startup.os.noAccess'],
  [[2, 3, 15], 'startup.os.notFound'],
  [[19], 'startup.os.writeProtected'],
  [[21, 1167, 433], 'startup.os.notReady'],
  [[32, 33], 'startup.os.inUse'],
  [[39, 112], 'startup.os.diskFull'],
  [[53, 59, 64, 67, 1231, 1232], 'startup.os.network'],
  [[123, 161, 206, 267], 'startup.os.badPath'],
  [[183, 80], 'startup.os.fileInPlace'],
  [[23, 1117, 1392, 1393], 'startup.os.diskErrors'],
  [[225, 226], 'startup.os.antivirus'],
  [[1224, 1920], 'startup.os.locked'],
];

/** One sentence about the cause, or null when the text holds no code we know. */
export function explainOsError(detail: string): string | null {
  const code = osErrorCode(detail);
  if (code == null) return null;
  const key = BY_CODE.find(([codes]) => codes.includes(code))?.[1];
  return key ? t(key) : null;
}
