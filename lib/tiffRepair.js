/**
 * Some apps save TIFFs with a stray second "directory" after the image: a
 * block holding their own private data and no picture. Photoshop and Preview
 * skip it, but libvips (inside sharp) treats it as a broken second page and
 * fails with: TIFF directory is missing required "ImageLength" field.
 *
 * We only ever read the first image, so the fix is a copy of the file that
 * ends after the first directory. The copy is an APFS clone, which is instant
 * and takes no extra space even for files of hundreds of MB; only the few
 * bytes we change are actually written. The original is never touched.
 */

import fs from "fs";
import path from "path";

const TIFF_EXTENSIONS = [".tif", ".tiff"];

function isTiff(file) {
  return TIFF_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

// True for the libvips error that a stray directory causes.
function isStrayDirectoryError(err) {
  return /TIFF directory is missing required/i.test(err?.message ?? "");
}

// Where the "next directory" pointer of the first directory sits, and how wide it is.
function firstDirectoryNextPointer(fd) {
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const order = head.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") throw new Error("Not a TIFF file");
  const le = order === "II";
  const u16 = (b, o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u64 = (b, o) => Number(le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o));
  const u32 = (b, o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));

  const big = u16(head, 2) === 43; // BigTIFF: 64-bit offsets and counts
  const first = big ? u64(head, 8) : u32(head, 4);

  const countBuf = Buffer.alloc(8);
  fs.readSync(fd, countBuf, 0, big ? 8 : 2, first);
  const entries = big ? u64(countBuf, 0) : u16(countBuf, 0);

  return big
    ? { at: first + 8 + entries * 20, width: 8 }
    : { at: first + 2 + entries * 12, width: 4 };
}

/**
 * Clones `input` into `dir` (put it on the same drive as the input so the
 * clone is instant) with everything after the first directory cut off.
 * Returns the clone's path; the caller deletes it.
 */
function cloneFirstImageOnly(input, dir) {
  const clone = path.join(dir, `.${path.basename(input)}.${process.pid}-${Date.now()}.tif`);
  fs.copyFileSync(input, clone, fs.constants.COPYFILE_FICLONE); // falls back to a full copy off APFS
  try {
    const fd = fs.openSync(clone, "r+");
    try {
      const { at, width } = firstDirectoryNextPointer(fd);
      fs.writeSync(fd, Buffer.alloc(width), 0, width, at);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    fs.rmSync(clone, { force: true });
    throw err;
  }
  return clone;
}

export { isTiff, isStrayDirectoryError, cloneFirstImageOnly };
