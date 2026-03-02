import { describe, expect, it } from 'vitest';
import { FrameDecoder, FrameType, FRAME_VERSION, decodeFrame, encodeFrame } from '../dist/src/index.js';

describe('frame codec', () => {
  it('round-trips a frame', () => {
    const frame = {
      version: FRAME_VERSION,
      type: FrameType.StreamData,
      flags: 0,
      streamId: 7,
      payload: Buffer.from('hello'),
    };

    const encoded = encodeFrame(frame);
    const decoded = decodeFrame(encoded);

    expect(decoded.version).toBe(FRAME_VERSION);
    expect(decoded.type).toBe(FrameType.StreamData);
    expect(decoded.streamId).toBe(7);
    expect(decoded.payload.toString()).toBe('hello');
  });

  it('decodes split packets', () => {
    const frameA = encodeFrame({
      version: FRAME_VERSION,
      type: FrameType.StreamOpen,
      flags: 0,
      streamId: 1,
      payload: Buffer.from('a'),
    });

    const frameB = encodeFrame({
      version: FRAME_VERSION,
      type: FrameType.StreamClose,
      flags: 0,
      streamId: 1,
      payload: Buffer.alloc(0),
    });

    const decoder = new FrameDecoder();
    const chunk1 = Buffer.concat([frameA, frameB.subarray(0, 4)]);
    const chunk2 = frameB.subarray(4);

    const first = decoder.push(chunk1);
    expect(first).toHaveLength(1);
    expect(first[0]?.type).toBe(FrameType.StreamOpen);

    const second = decoder.push(chunk2);
    expect(second).toHaveLength(1);
    expect(second[0]?.type).toBe(FrameType.StreamClose);
  });
});
