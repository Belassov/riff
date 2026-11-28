/**
 * Guard: no hard-coded UI text. Cyrillic outside comments is allowed only in src/i18n/ (dictionaries, language
 * self-names), the browser mock (`src/api/mock*.ts`, demo data), tests, Rust unit tests / CLI tools, and on lines
 * marked `i18n-ok: <reason>` (keyboard-layout tables, matching Russian words in data). Rules + CLI:
 * scripts/i18n-scan.mjs (`node scripts/i18n-scan.mjs <path>` lists what is left).
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain JS module shared with the CLI
import { findCyrillic, guardedFiles, scanFiles } from '../../scripts/i18n-scan.mjs';

type Hit = { file: string; line: number; text: string };

describe('no hard-coded Cyrillic', () => {
  it('TS / TSX / Rust sources keep user-visible text in src/i18n', () => {
    const hits = (scanFiles(guardedFiles()) as Hit[]).map((h) => `${h.file}:${h.line}: ${h.text}`);
    expect(hits).toEqual([]);
  });

  it('the scanner ignores comments and marked lines, finds strings', () => {
    const find = (s: string, rust = false) => (findCyrillic(s, rust) as Hit[]).map((h) => h.line);
    expect(find("// Привет\nconst a = 'x'; /* Мир */")).toEqual([]);
    expect(find("const a = 'Привет';")).toEqual([1]);
    expect(find('const a = `Привет ${b}`;')).toEqual([1]);
    expect(find("const re = /['\"]/; const b = 'Да';")).toEqual([1]);
    expect(find("const k = 'Ж'; // i18n-ok: layout")).toEqual([]);
    expect(find('let s = r#"Привет"#;', true)).toEqual([1]);
    expect(find('fn a<\'x>() {}\n// «Тест»\nlet c = \'я\';', true)).toEqual([3]);
    expect(find('#[cfg(test)]\nmod t;\nlet a = "Да";\n#[cfg(test)]\nmod tests {\n  let b = "Нет";\n}', true)).toEqual([3]);
  });
});
