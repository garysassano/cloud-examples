// Minimal zero-dependency protobuf decoder for OTLP/HTTP ExportLogsServiceRequest and
// ExportTraceServiceRequest messages delivered by CloudWatch Logs subscription filters.

interface RawField {
  field: number;
  wire: number;
  varint?: bigint;
  fixed64?: bigint;
  fixed32?: number;
  bytes?: Buffer;
}

function readVarint(buf: Buffer, pos: number): [bigint, number] {
  let val = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    if (b === undefined) throw new Error("unexpected end of buffer");
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7n;
    if (shift > 64n) throw new Error("varint overflow");
  }
  throw new Error("truncated varint");
}

function parseFields(buf: Buffer): RawField[] {
  const fields: RawField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [tag, afterTag] = readVarint(buf, pos);
    pos = afterTag;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const [varint, next] = readVarint(buf, pos);
      pos = next;
      fields.push({ field, wire, varint });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error("truncated fixed64");
      fields.push({ field, wire, fixed64: buf.readBigUInt64LE(pos) });
      pos += 8;
    } else if (wire === 2) {
      const [len, afterLen] = readVarint(buf, pos);
      pos = afterLen;
      const end = pos + Number(len);
      if (end > buf.length) throw new Error("truncated length-delimited field");
      fields.push({ field, wire, bytes: buf.subarray(pos, end) });
      pos = end;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error("truncated fixed32");
      fields.push({ field, wire, fixed32: buf.readUInt32LE(pos) });
      pos += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function decodeAnyValue(buf: Buffer): unknown {
  for (const f of parseFields(buf)) {
    if (f.field === 1 && f.bytes) return f.bytes.toString("utf8");
    if (f.field === 2 && f.varint !== undefined) return f.varint !== 0n;
    if (f.field === 3 && f.varint !== undefined) return Number(f.varint);
    if (f.field === 4 && f.fixed64 !== undefined) {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(f.fixed64);
      return b.readDoubleLE();
    }
    if (f.field === 5 && f.bytes) {
      // ArrayValue: repeated AnyValue values = 1
      return parseFields(f.bytes)
        .filter((v) => v.field === 1 && v.bytes)
        .map((v) => decodeAnyValue(v.bytes as Buffer));
    }
    if (f.field === 6 && f.bytes) {
      // KeyValueList: repeated KeyValue values = 1
      return decodeAttributes(parseFields(f.bytes), 1);
    }
    if (f.field === 7 && f.bytes) return f.bytes.toString("hex");
  }
  return null;
}

function decodeAttributes(fields: RawField[], fieldNumber: number): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.field !== fieldNumber || !f.bytes) continue;
    let key = "";
    let value: unknown = null;
    for (const kv of parseFields(f.bytes)) {
      if (kv.field === 1 && kv.bytes) key = kv.bytes.toString("utf8");
      if (kv.field === 2 && kv.bytes) value = decodeAnyValue(kv.bytes);
    }
    if (key) attrs[key] = value;
  }
  return attrs;
}

function decodeScope(buf: Buffer): { name?: string; version?: string } {
  const scope: { name?: string; version?: string } = {};
  for (const f of parseFields(buf)) {
    if (f.field === 1 && f.bytes) scope.name = f.bytes.toString("utf8");
    if (f.field === 2 && f.bytes) scope.version = f.bytes.toString("utf8");
  }
  return scope;
}

export function decodeOtlpLogs(buf: Buffer) {
  return parseFields(buf)
    .filter((f) => f.field === 1 && f.bytes)
    .map((rl) => {
      const rlFields = parseFields(rl.bytes as Buffer);
      const resourceBuf = rlFields.find((f) => f.field === 1)?.bytes;
      const resource = resourceBuf ? decodeAttributes(parseFields(resourceBuf), 1) : {};
      const scopeLogs = rlFields
        .filter((f) => f.field === 2 && f.bytes)
        .map((sl) => {
          const slFields = parseFields(sl.bytes as Buffer);
          const scopeBuf = slFields.find((f) => f.field === 1)?.bytes;
          const logRecords = slFields
            .filter((f) => f.field === 2 && f.bytes)
            .map((lr) => {
              const record: Record<string, unknown> = {};
              const lrFields = parseFields(lr.bytes as Buffer);
              for (const f of lrFields) {
                if (f.field === 1 && f.fixed64 !== undefined)
                  record.timeUnixNano = f.fixed64.toString();
                if (f.field === 2 && f.varint !== undefined)
                  record.severityNumber = Number(f.varint);
                if (f.field === 3 && f.bytes) record.severityText = f.bytes.toString("utf8");
                if (f.field === 5 && f.bytes) record.body = decodeAnyValue(f.bytes);
                if (f.field === 9 && f.bytes) record.traceId = f.bytes.toString("hex");
                if (f.field === 10 && f.bytes) record.spanId = f.bytes.toString("hex");
                if (f.field === 11 && f.fixed64 !== undefined)
                  record.observedTimeUnixNano = f.fixed64.toString();
              }
              const attributes = decodeAttributes(lrFields, 6);
              if (Object.keys(attributes).length > 0) record.attributes = attributes;
              return record;
            });
          return {
            ...(scopeBuf ? { scope: decodeScope(scopeBuf) } : {}),
            logRecords,
          };
        });
      return { resource, scopeLogs };
    });
}

export function decodeOtlpTraces(buf: Buffer) {
  return parseFields(buf)
    .filter((f) => f.field === 1 && f.bytes)
    .map((rs) => {
      const rsFields = parseFields(rs.bytes as Buffer);
      const resourceBuf = rsFields.find((f) => f.field === 1)?.bytes;
      const resource = resourceBuf ? decodeAttributes(parseFields(resourceBuf), 1) : {};
      const scopeSpans = rsFields
        .filter((f) => f.field === 2 && f.bytes)
        .map((ss) => {
          const ssFields = parseFields(ss.bytes as Buffer);
          const scopeBuf = ssFields.find((f) => f.field === 1)?.bytes;
          const spans = ssFields
            .filter((f) => f.field === 2 && f.bytes)
            .map((sp) => {
              const span: Record<string, unknown> = {};
              const spFields = parseFields(sp.bytes as Buffer);
              for (const f of spFields) {
                if (f.field === 1 && f.bytes) span.traceId = f.bytes.toString("hex");
                if (f.field === 2 && f.bytes) span.spanId = f.bytes.toString("hex");
                if (f.field === 4 && f.bytes) span.parentSpanId = f.bytes.toString("hex");
                if (f.field === 5 && f.bytes) span.name = f.bytes.toString("utf8");
                if (f.field === 6 && f.varint !== undefined) span.kind = Number(f.varint);
                if (f.field === 7 && f.fixed64 !== undefined)
                  span.startTimeUnixNano = f.fixed64.toString();
                if (f.field === 8 && f.fixed64 !== undefined)
                  span.endTimeUnixNano = f.fixed64.toString();
              }
              const attributes = decodeAttributes(spFields, 9);
              if (Object.keys(attributes).length > 0) span.attributes = attributes;
              return span;
            });
          return {
            ...(scopeBuf ? { scope: decodeScope(scopeBuf) } : {}),
            spans,
          };
        });
      return { resource, scopeSpans };
    });
}
