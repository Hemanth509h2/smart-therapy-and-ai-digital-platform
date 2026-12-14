// Reassembles a stream of float32 little-endian PCM bytes into Float32Arrays.
//
// The ZONOS3 engine streams `/v2/generate` audio as raw float32 LE mono at
// 44.1 kHz, but a stream chunk is just bytes: its boundary can fall in the
// middle of a 4-byte sample. Reading each chunk as a Float32Array on its own
// would throw (length not a multiple of 4) or, worse, shift every later sample
// by a byte and turn the rest of the line into noise. The 0-3 leftover bytes of
// each chunk are carried into the next one.
//
// Pure (no DOM), so it can be tested under plain Node.

export interface PcmAssembler {
  /** Feed the next chunk; returns the whole samples it completes (may be empty). */
  push(chunk: Uint8Array): Float32Array<ArrayBuffer>
  /** Bytes still waiting for the rest of their sample (0-3). */
  readonly pending: number
}

export function createPcmAssembler(): PcmAssembler {
  let carry = new Uint8Array(0)

  return {
    push(chunk: Uint8Array): Float32Array<ArrayBuffer> {
      let bytes: Uint8Array
      if (carry.length) {
        bytes = new Uint8Array(carry.length + chunk.length)
        bytes.set(carry, 0)
        bytes.set(chunk, carry.length)
      } else {
        bytes = chunk
      }
      const whole = bytes.length - (bytes.length % 4)
      carry = bytes.slice(whole)
      const out = new Float32Array(whole / 4)
      // DataView rather than a Float32Array view: the chunk's byteOffset need
      // not be 4-aligned, and the wire format is little-endian on every host.
      const view = new DataView(bytes.buffer, bytes.byteOffset, whole)
      for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true)
      return out
    },
    get pending() {
      return carry.length
    },
  }
}
