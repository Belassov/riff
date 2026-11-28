import { describe, expect, it } from 'vitest';
import { explainOsError, osErrorCode } from './explain';

describe('startup error explanation', () => {
  it('finds the Windows error code in a Rust io::Error text', () => {
    expect(osErrorCode('Отказано в доступе. (os error 5)')).toBe(5);
    expect(osErrorCode('create C:\\Riff\\data\\covers: The system cannot find the path specified. (os error 3)')).toBe(3);
    expect(osErrorCode('file is not a database')).toBeNull();
    expect(osErrorCode('')).toBeNull();
  });

  it('explains the common causes in Russian', () => {
    expect(explainOsError('Отказано в доступе. (os error 5)')).toMatch(/не разрешает/);
    expect(explainOsError('Системе не удается найти указанный путь. (os error 3)')).toMatch(/не найдена/);
    expect(explainOsError('There is not enough space on the disk. (os error 112)')).toMatch(/не осталось места/);
    expect(explainOsError('Cannot create a file when that file already exists. (os error 183)')).toMatch(/лежит файл/);
    expect(explainOsError('The process cannot access the file because it is being used by another process. (os error 32)')).toMatch(/занят/);
  });

  it('says nothing about codes it does not know (the raw text stays under «Подробности»)', () => {
    expect(explainOsError('something odd (os error 99999)')).toBeNull();
    expect(explainOsError('database disk image is malformed')).toBeNull();
  });
});
