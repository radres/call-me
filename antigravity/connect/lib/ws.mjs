// Just enough WebSocket (RFC 6455) for Codex's app-server control socket,
// which speaks WebSocket over an HTTP Upgrade on a UNIX socket. Text frames,
// fragmentation, ping/pong, close. Clients mask, servers do not. The server
// half (serverHandshake) exists for the test suite's mock app-server.

import { createHash, randomBytes } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function acceptKey(key) {
  return createHash("sha1").update(`${key}${GUID}`).digest("base64");
}

export function encodeFrame(payload, { opcode = 0x1, mask = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, masked]);
}

/** Incremental decoder: push() bytes, get whole messages back. */
export class FrameDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.partOpcode = 0;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (this.buf.length < 2) break;
      const fin = (this.buf[0] & 0x80) !== 0;
      const opcode = this.buf[0] & 0x0f;
      const masked = (this.buf[1] & 0x80) !== 0;
      let len = this.buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) break;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) break;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const keyOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) break;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        const key = this.buf.subarray(keyOff, keyOff + 4);
        const plain = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) plain[i] = payload[i] ^ key[i & 3];
        payload = plain;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = this.buf.subarray(off + len);
      if (opcode >= 0x8) {
        out.push({ opcode, payload });
        continue;
      }
      if (opcode !== 0) this.partOpcode = opcode;
      this.parts.push(payload);
      if (fin) {
        out.push({ opcode: this.partOpcode, payload: Buffer.concat(this.parts) });
        this.parts = [];
      }
    }
    return out;
  }
}

/** Client side of the Upgrade. Resolves with bytes that arrived after the headers. */
export function clientHandshake(socket, { path = "/", host = "localhost", headers = {}, timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error("websocket handshake timed out")), timeoutMs);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      cleanup();
      const text = head.subarray(0, end).toString("latin1");
      const rest = head.subarray(end + 4);
      if (!/^HTTP\/1\.1 101/.test(text)) return reject(new Error(`websocket upgrade refused: ${text.split("\r\n")[0]}`));
      const accept = /\r\nsec-websocket-accept:\s*(\S+)/i.exec(text)?.[1];
      if (accept !== acceptKey(key)) return reject(new Error("websocket upgrade: bad Sec-WebSocket-Accept"));
      resolve(rest);
    };
    const onClose = () => fail(new Error("socket closed during websocket handshake"));
    function fail(error) {
      cleanup();
      reject(error);
    }
    function cleanup() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", fail);
    }
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", fail);
    const extra = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("");
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
    );
  });
}

/** Server side of the Upgrade (mock app-server in tests). Resolves with {headers, rest}. */
export function serverHandshake(socket) {
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const text = head.subarray(0, end).toString("latin1");
      const headers = {};
      for (const line of text.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const key = headers["sec-websocket-key"];
      if (!key) {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return reject(new Error("not a websocket upgrade"));
      }
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
      );
      resolve({ headers, rest: head.subarray(end + 4) });
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}
