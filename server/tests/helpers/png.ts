import { crc32, deflateSync } from 'node:zlib';

export function chunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export function ihdr(width: number, height: number, depth = 8, colorType = 0): Buffer {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = depth;
  d[9] = colorType;
  return chunk('IHDR', d);
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG cinza de 8 bits. As dimensões declaradas podem ser mentira (bomba): o IDAT é sempre pequeno. */
export function makePng(o: { width?: number; height?: number; before?: Buffer[]; after?: Buffer[]; idatBytes?: number; trailing?: Buffer } = {}): Buffer {
  const width = o.width ?? 4;
  const height = o.height ?? 2;
  const raw = Buffer.alloc(Math.min((width + 1) * height, o.idatBytes ?? 10));
  return Buffer.concat([
    SIGNATURE,
    ihdr(width, height),
    ...(o.before ?? []),
    chunk('IDAT', deflateSync(raw)),
    ...(o.after ?? []),
    chunk('IEND'),
    o.trailing ?? Buffer.alloc(0),
  ]);
}

export const toB64 = (b: Buffer): string => b.toString('base64');
