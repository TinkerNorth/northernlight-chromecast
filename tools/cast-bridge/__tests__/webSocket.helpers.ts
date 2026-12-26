/**
 * Build a masked frame as a browser sends it.
 * @param opcode - Frame opcode.
 * @param payload - Payload text.
 * @param options - Frame options.
 * @param options.final - Whether this is the last fragment (default true).
 * @returns Frame bytes.
 */
export function clientFrame(
    opcode: number,
    payload: string,
    options: { readonly final?: boolean } = {}
): Buffer {
    const mask = [0x12, 0x34, 0x56, 0x78];
    const data = Buffer.from(payload).map(
        (byte, index) => byte ^ (mask[index % 4] ?? 0)
    );
    const length = Buffer.alloc(8);

    length.writeBigUInt64BE(BigInt(data.byteLength));

    let head = [0x80 + data.byteLength];

    if (data.byteLength > 0xffff) {
        head = [0xff, ...length];
    } else if (data.byteLength > 125) {
        head = [0xfe, ...length.subarray(6)];
    }

    return Buffer.concat([
        Uint8Array.from([
            opcode + (options.final === false ? 0 : 0x80),
            ...head,
            ...mask
        ]),
        data
    ]);
}
