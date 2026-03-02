import { EventEmitter } from 'node:events';

export const FRAME_VERSION = 1;
export const HEADER_SIZE = 12;

export const enum FrameType {
  Hello = 1,
  HelloAck = 2,
  Proof = 3,
  Error = 4,
  StreamOpen = 10,
  StreamData = 11,
  StreamHalfClose = 12,
  StreamClose = 13,
  WindowUpdate = 14,
  Ping = 20,
  Pong = 21,
}

export type Frame = {
  version: number;
  type: FrameType;
  flags: number;
  streamId: number;
  payload: Buffer;
};

export type StreamEvents = {
  open: (streamId: number, metadata: Buffer) => void;
  data: (streamId: number, chunk: Buffer) => void;
  close: (streamId: number) => void;
  error: (streamId: number, error: Error) => void;
  frame: (frame: Frame) => void;
};

export function encodeFrame(frame: Frame): Buffer {
  const bodyLength = frame.payload.length;
  const out = Buffer.allocUnsafe(HEADER_SIZE + bodyLength);
  out.writeUInt8(frame.version, 0);
  out.writeUInt8(frame.type, 1);
  out.writeUInt8(frame.flags, 2);
  out.writeUInt8(0, 3);
  out.writeUInt32BE(frame.streamId >>> 0, 4);
  out.writeUInt32BE(bodyLength >>> 0, 8);
  frame.payload.copy(out, HEADER_SIZE);
  return out;
}

export function decodeFrame(buf: Buffer): Frame {
  if (buf.length < HEADER_SIZE) {
    throw new Error('buffer shorter than header');
  }

  const version = buf.readUInt8(0);
  const type = buf.readUInt8(1) as FrameType;
  const flags = buf.readUInt8(2);
  const streamId = buf.readUInt32BE(4);
  const payloadLength = buf.readUInt32BE(8);

  if (buf.length !== HEADER_SIZE + payloadLength) {
    throw new Error('buffer length mismatch');
  }

  return {
    version,
    type,
    flags,
    streamId,
    payload: buf.subarray(HEADER_SIZE),
  };
}

export class FrameDecoder {
  private readonly maxFrameSize: number;
  private buffer: Buffer;

  constructor(maxFrameSize = 1024 * 1024) {
    this.maxFrameSize = maxFrameSize;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk: Buffer): Frame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: Frame[] = [];

    while (this.buffer.length >= HEADER_SIZE) {
      const payloadLength = this.buffer.readUInt32BE(8);
      if (payloadLength > this.maxFrameSize) {
        throw new Error(`frame payload exceeds max size: ${payloadLength}`);
      }

      const frameLength = HEADER_SIZE + payloadLength;
      if (this.buffer.length < frameLength) {
        break;
      }

      const frameBuf = this.buffer.subarray(0, frameLength);
      frames.push(decodeFrame(frameBuf));
      this.buffer = this.buffer.subarray(frameLength);
    }

    return frames;
  }
}

type MuxOptions = {
  maxFrameSize?: number;
  write: (chunk: Buffer) => boolean;
  onBackpressure?: () => Promise<void>;
};

export class StreamMux extends EventEmitter {
  private readonly decoder: FrameDecoder;
  private readonly writeFn: (chunk: Buffer) => boolean;
  private readonly onBackpressure?: () => Promise<void>;
  private nextStreamId: number;

  constructor(options: MuxOptions) {
    super();
    this.decoder = new FrameDecoder(options.maxFrameSize);
    this.writeFn = options.write;
    this.onBackpressure = options.onBackpressure;
    this.nextStreamId = 1;
  }

  async send(frame: Frame): Promise<void> {
    const encoded = encodeFrame(frame);
    const accepted = this.writeFn(encoded);
    if (!accepted && this.onBackpressure) {
      await this.onBackpressure();
    }
  }

  async openStream(metadata: Buffer, flags = 0): Promise<number> {
    const streamId = this.nextStreamId;
    this.nextStreamId += 2;
    await this.send({
      version: FRAME_VERSION,
      type: FrameType.StreamOpen,
      flags,
      streamId,
      payload: metadata,
    });
    return streamId;
  }

  async streamData(streamId: number, chunk: Buffer): Promise<void> {
    await this.send({
      version: FRAME_VERSION,
      type: FrameType.StreamData,
      flags: 0,
      streamId,
      payload: chunk,
    });
  }

  async closeStream(streamId: number): Promise<void> {
    await this.send({
      version: FRAME_VERSION,
      type: FrameType.StreamClose,
      flags: 0,
      streamId,
      payload: Buffer.alloc(0),
    });
  }

  ingest(chunk: Buffer): void {
    const frames = this.decoder.push(chunk);
    for (const frame of frames) {
      switch (frame.type) {
        case FrameType.StreamOpen:
          this.emit('open', frame.streamId, frame.payload);
          break;
        case FrameType.StreamData:
          this.emit('data', frame.streamId, frame.payload);
          break;
        case FrameType.StreamClose:
          this.emit('close', frame.streamId);
          break;
        case FrameType.Error:
          this.emit('error', frame.streamId, new Error(frame.payload.toString('utf8')));
          break;
        default:
          this.emit('frame', frame);
      }
    }
  }

  on<K extends keyof StreamEvents>(event: K, listener: StreamEvents[K]): this;
  override on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }
}
