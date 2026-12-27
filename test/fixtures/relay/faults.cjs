const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

const [option, turn] = (process.env.FAKE_CANCEL_AT || '').split(' ');
const lateBytes = Number(process.env.FAKE_LATE_BYTES || 0);
const faults = new Set((process.env.FAKE_FAULTS || '').split(' '));
const { spawn } = childProcess;
const { closeSync, openSync, renameSync, writeFileSync } = fs;
let seen = 0;

childProcess.spawn = (file, args, options) => {
  if (file === 'git' && option && args.includes('diff') && args.includes(option)) {
    seen += 1;
    if (seen === Number(turn)) {
      fs.writeFileSync(path.join(path.dirname(options.env.GIT_INDEX_FILE), 'cancel'), '');
    }
  }
  if (file === 'git' && lateBytes && args.includes('--binary')) {
    const late = `setTimeout(() => process.stdout.write('x'.repeat(${lateBytes})), 500)`;
    const early = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(late)}], { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true }).unref()`;
    return spawn(process.execPath, ['-e', early], options);
  }
  return spawn(file, args, options);
};
if (faults.has('no-hard-links')) {
  fs.linkSync = () => {
    throw Object.assign(new Error('EPERM: no hard links'), { code: 'EPERM' });
  };
}
if (faults.has('disk-full')) {
  fs.writeFileSync = (file, data, options) => {
    if (options?.flag === 'wx' || typeof file === 'number') {
      writeFileSync(file, '', options);
      throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' });
    }
    return writeFileSync(file, data, options);
  };
}
if (faults.has('bad-close')) {
  const locks = new Set();
  fs.openSync = (file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (flags === 'wx') {
      locks.add(fd);
    }
    return fd;
  };
  fs.closeSync = (fd) => {
    closeSync(fd);
    if (locks.delete(fd)) {
      throw Object.assign(new Error('EIO: cannot close'), { code: 'EIO' });
    }
  };
}
if (faults.has('no-files-left')) {
  const refuse = () => {
    throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  };
  fs.openSync = (file, flags, mode) => (flags === 'wx' ? refuse() : openSync(file, flags, mode));
  fs.writeFileSync = (file, data, options) => (options?.flag === 'wx' ? refuse() : writeFileSync(file, data, options));
}
if (faults.has('disk-full-patch')) {
  fs.writeFileSync = (file, data, options) => {
    if (String(file).includes('all.patch')) {
      writeFileSync(file, data.subarray(0, data.length / 2), options);
      throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' });
    }
    return writeFileSync(file, data, options);
  };
}
if (faults.has('no-rename')) {
  fs.renameSync = (from, to) => {
    if (path.basename(from).startsWith('new-')) {
      throw Object.assign(new Error('EACCES: cannot rename'), { code: 'EACCES' });
    }
    return renameSync(from, to);
  };
}
syncBuiltinESMExports();
