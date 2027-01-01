import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw } from "node:zlib";
import { easternParts } from "@/lib/time";

/**
 * A small streaming zip writer for the full export (unit 6.4). Each entry is
 * deflated as it is produced and written straight to `out` (a file on disk),
 * so no entry and no zip is ever held whole in memory.
 *
 * The format (PKWARE APPNOTE 6.3): each entry is a local header with general
 * purpose flag bit 3 (sizes and CRC-32 follow the data in a data descriptor,
 * because they are only known once the entry is written) and bit 11 (names
 * are UTF-8), the raw-deflated data, then the data descriptor; after the last
 * entry, the central directory and its end record. Classic zip only (no
 * Zip64): at most 65,535 entries and 4 GB per entry and in total; going past
 * that throws rather than writing a broken file.
 *
 * Entry times are US Eastern wall-clock time (zip stores local times without
 * a zone; eastern-times.md).
 */

const LOCAL_HEADER = 0x04034b50;
const DATA_DESCRIPTOR = 0x08074b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const VERSION = 20; // 2.0: deflate
const FLAGS = 0x0808; // bit 3 data descriptor, bit 11 UTF-8 names
const DEFLATE = 8;
const ZIP32_MAX = 0xffffffff;
const MAX_ENTRIES = 0xffff;

interface CentralEntry {
  name: Buffer;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
}

function dosTimeDate(at: Date): { time: number; date: number } {
  const p = easternParts(at);
  const year = Math.min(Math.max(p.year, 1980), 2107);
  return {
    time: (p.hour << 11) | (p.minute << 5) | Math.floor(p.second / 2),
    date: ((year - 1980) << 9) | (p.month << 5) | p.day,
  };
}

export class ZipTooLargeError extends Error {
  constructor() {
    super("The export is too large for a zip file (over 4 GB or 65,535 files).");
    this.name = "ZipTooLargeError";
  }
}

export class ZipWriter {
  private offset = 0;
  private readonly entries: CentralEntry[] = [];
  private readonly time: number;
  private readonly date: number;
  private finished = false;

  constructor(
    private readonly out: Writable,
    at: Date = new Date(),
  ) {
    const dos = dosTimeDate(at);
    this.time = dos.time;
    this.date = dos.date;
  }

  /** Bytes written so far. */
  get bytesWritten(): number {
    return this.offset;
  }

  private async write(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    // 0xFFFFFFFF itself is the Zip64 marker, so it is already too large.
    if (this.offset >= ZIP32_MAX) throw new ZipTooLargeError();
    if (!this.out.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          this.out.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          this.out.off("drain", onDrain);
          reject(error);
        };
        this.out.once("drain", onDrain);
        this.out.once("error", onError);
      });
    }
  }

  /**
   * Adds one entry, reading `content` to its end. `content` yields strings
   * (written as UTF-8) or bytes; it is consumed as the zip is written, so
   * a generator that pages through a table never holds more than its page.
   */
  async addEntry(name: string, content: AsyncIterable<string | Buffer> | Iterable<string | Buffer>): Promise<void> {
    if (this.finished) throw new Error("The zip is already finished.");
    if (this.entries.length >= MAX_ENTRIES) throw new ZipTooLargeError();
    const nameBytes = Buffer.from(name, "utf8");
    const offset = this.offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_HEADER, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(FLAGS, 6);
    header.writeUInt16LE(DEFLATE, 8);
    header.writeUInt16LE(this.time, 10);
    header.writeUInt16LE(this.date, 12);
    // CRC-32 and both sizes stay 0 here: they are in the data descriptor (flag bit 3).
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    await this.write(header);
    await this.write(nameBytes);

    let crc = 0;
    let size = 0;
    let compressed = 0;
    const source = Readable.from(
      (async function* () {
        for await (const part of content) {
          const bytes = typeof part === "string" ? Buffer.from(part, "utf8") : part;
          if (!bytes.length) continue;
          crc = crc32(bytes, crc);
          size += bytes.length;
          if (size > ZIP32_MAX) throw new ZipTooLargeError();
          yield bytes;
        }
      })(),
    );
    const writeOut = (chunk: Buffer) => this.write(chunk);
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        compressed += chunk.length;
        writeOut(chunk).then(() => done(), done);
      },
    });
    await pipeline(source, createDeflateRaw({ level: 6 }), sink);

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressed, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.write(descriptor);

    this.entries.push({ name: nameBytes, crc: crc >>> 0, compressed, size, offset });
  }

  /**
   * Writes the central directory and ends the zip. `order` lists entry names
   * to put first in the directory (zip tools list entries in directory
   * order; the README is written last, once the counts are known, but is
   * listed first). Does not end `out`.
   */
  async finish(order: readonly string[] = []): Promise<number> {
    if (this.finished) throw new Error("The zip is already finished.");
    this.finished = true;
    const rank = (entry: CentralEntry) => {
      const i = order.indexOf(entry.name.toString("utf8"));
      return i === -1 ? order.length : i;
    };
    const listed = this.entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
      .map(({ entry }) => entry);

    const start = this.offset;
    for (const entry of listed) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL_HEADER, 0);
      header.writeUInt16LE(VERSION, 4); // made by: MS-DOS / FAT attributes, spec 2.0
      header.writeUInt16LE(VERSION, 6); // needed to extract
      header.writeUInt16LE(FLAGS, 8);
      header.writeUInt16LE(DEFLATE, 10);
      header.writeUInt16LE(this.time, 12);
      header.writeUInt16LE(this.date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressed, 20);
      header.writeUInt32LE(entry.size, 24);
      header.writeUInt16LE(entry.name.length, 28);
      // extra length, comment length, disk number, internal and external attributes: all 0.
      header.writeUInt32LE(entry.offset, 42);
      await this.write(header);
      await this.write(entry.name);
    }
    const size = this.offset - start;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_OF_CENTRAL, 0);
    end.writeUInt16LE(listed.length, 8);
    end.writeUInt16LE(listed.length, 10);
    end.writeUInt32LE(size, 12);
    end.writeUInt32LE(start, 16);
    await this.write(end);
    return this.offset;
  }
}
