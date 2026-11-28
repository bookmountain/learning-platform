import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

const eocdSignature = 0x06054b50;
const centralSignature = 0x02014b50;
const localSignature = 0x04034b50;
const maxCommentLength = 0xffff;

export class ZipEntryError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.statusCode = statusCode;
  }
}

// Reads only the central directory, so large archives are never loaded whole.
export async function listZipEntries(filePath) {
  const handle = await open(filePath, "r");
  try {
    return await readCentralDirectory(handle);
  } finally {
    await handle.close();
  }
}

export async function readZipEntry(filePath, entryName, maxBytes) {
  const handle = await open(filePath, "r");
  try {
    const entries = await readCentralDirectory(handle);
    const entry = entries.find((candidate) => candidate.name === entryName);
    if (!entry) throw new ZipEntryError("File not found in archive", 404);
    if (entry.size > maxBytes) throw new ZipEntryError("File is too large to preview", 413);

    const localHeader = await readExact(handle, entry.localHeaderOffset, 30);
    if (localHeader.readUInt32LE(0) !== localSignature) throw new ZipEntryError("Corrupt archive", 422);
    const dataOffset =
      entry.localHeaderOffset + 30 + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28);
    const compressed = await readExact(handle, dataOffset, entry.compressedSize);

    if (entry.method === 0) return compressed;
    if (entry.method === 8) return inflateRawSync(compressed, { maxOutputLength: Math.max(maxBytes, 1) });
    throw new ZipEntryError("Unsupported compression method", 415);
  } finally {
    await handle.close();
  }
}

async function readCentralDirectory(handle) {
  const { size } = await handle.stat();
  const tailLength = Math.min(size, 22 + maxCommentLength);
  const tail = await readExact(handle, size - tailLength, tailLength);

  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === eocdSignature) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new ZipEntryError("Not a zip archive", 422);

  const count = tail.readUInt16LE(eocd + 10);
  const directorySize = tail.readUInt32LE(eocd + 12);
  const directoryOffset = tail.readUInt32LE(eocd + 16);
  if (directoryOffset + directorySize > size) throw new ZipEntryError("Corrupt archive", 422);

  const directory = await readExact(handle, directoryOffset, directorySize);
  const entries = [];
  let cursor = 0;

  for (let index = 0; index < count && cursor + 46 <= directory.length; index += 1) {
    if (directory.readUInt32LE(cursor) !== centralSignature) break;
    const flags = directory.readUInt16LE(cursor + 8);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    const nameBytes = directory.subarray(cursor + 46, cursor + 46 + nameLength);
    // Bit 11 marks UTF-8 names; older tools write CP437, which latin1 approximates well enough.
    const name = nameBytes.toString(flags & 0x0800 ? "utf8" : "latin1").replace(/\\/g, "/");

    entries.push({
      name,
      method: directory.readUInt16LE(cursor + 10),
      compressedSize: directory.readUInt32LE(cursor + 20),
      size: directory.readUInt32LE(cursor + 24),
      localHeaderOffset: directory.readUInt32LE(cursor + 42),
      directory: name.endsWith("/"),
      encrypted: Boolean(flags & 0x0001),
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

async function readExact(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new ZipEntryError("Corrupt archive", 422);
  return buffer;
}
