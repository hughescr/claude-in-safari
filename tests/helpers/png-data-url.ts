/**
 * A `data:image/png;base64,…` URL whose PNG header (signature + IHDR) says
 * `width` × `height`, for tests that fake a capture's size. Nothing follows
 * the header, so it is not a decodable image: the code under test only reads
 * the size, and anything that would decode it is stubbed.
 */
export function pngDataUrlOfSize(width: number, height: number, tag = ''): string {
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]).copy(header);
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    return `data:image/png;base64,${header.toString('base64')}${tag}`;
}
