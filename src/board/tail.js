import fs from 'node:fs';

const NEWLINE = 10;

export function newTail(file) {
  return { file, offset: 0 };
}

export function readNewLines(tail) {
  let fd;
  try {
    fd = fs.openSync(tail.file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { lines: [], reset: false };
    }
    throw err;
  }
  try {
    const { size } = fs.fstatSync(fd);
    const reset = size < tail.offset;
    if (reset) {
      tail.offset = 0;
    }
    const buffer = Buffer.alloc(size - tail.offset);
    let filled = 0;
    while (filled < buffer.length) {
      const n = fs.readSync(fd, buffer, filled, buffer.length - filled, tail.offset + filled);
      if (n === 0) {
        break;
      }
      filled += n;
    }
    const end = buffer.subarray(0, filled).lastIndexOf(NEWLINE) + 1;
    tail.offset += end;
    return { lines: buffer.toString('utf8', 0, end).split('\n').filter((l) => l.trim() !== ''), reset };
  } finally {
    fs.closeSync(fd);
  }
}
