import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";

import { listZipEntries, readZipEntry } from "../zip-reader.js";

function buildTestZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content, method } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const raw = Buffer.from(content, "utf8");
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

async function writeTestZip(files) {
  const dir = await mkdtemp(path.join(tmpdir(), "zip-reader-"));
  const zipPath = path.join(dir, "code.zip");
  await writeFile(zipPath, buildTestZip(files));
  return zipPath;
}

test("listZipEntries reads names, sizes, and folders from the central directory", async () => {
  const zipPath = await writeTestZip([
    { name: "src/", content: "", method: 0 },
    { name: "src/main.py", content: "print('hi')\n", method: 8 },
    { name: "notes.txt", content: "plain", method: 0 },
  ]);
  const entries = await listZipEntries(zipPath);
  assert.deepEqual(
    entries.map(({ name, size, directory }) => ({ name, size, directory })),
    [
      { name: "src/", size: 0, directory: true },
      { name: "src/main.py", size: 12, directory: false },
      { name: "notes.txt", size: 5, directory: false },
    ]
  );
});

test("readZipEntry returns stored and deflated content", async () => {
  const zipPath = await writeTestZip([
    { name: "a.js", content: "const a = 1;\n".repeat(50), method: 8 },
    { name: "b.txt", content: "stored", method: 0 },
  ]);
  assert.equal((await readZipEntry(zipPath, "a.js", 1024)).toString(), "const a = 1;\n".repeat(50));
  assert.equal((await readZipEntry(zipPath, "b.txt", 1024)).toString(), "stored");
});

test("readZipEntry rejects missing and oversized entries", async () => {
  const zipPath = await writeTestZip([{ name: "big.txt", content: "x".repeat(100), method: 8 }]);
  await assert.rejects(readZipEntry(zipPath, "../etc/passwd", 1024), { statusCode: 404 });
  await assert.rejects(readZipEntry(zipPath, "big.txt", 10), { statusCode: 413 });
});

test("listZipEntries rejects files that are not zip archives", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zip-reader-"));
  const filePath = path.join(dir, "fake.zip");
  await writeFile(filePath, "not a zip");
  await assert.rejects(listZipEntries(filePath), { statusCode: 422 });
});
