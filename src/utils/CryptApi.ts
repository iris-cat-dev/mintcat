const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
];

const r = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];

function leftRotate(x, c) {
    return (x << c) | (x >>> (32 - c));
}

// Existing preview and installation hashes use the original sparse-word encoding.
// New archive names must agree byte-for-byte with Rust's md5::compute.
export function md5(input: string, encoding: 'legacy' | 'standard' = 'legacy') {
    const utf8Array = new TextEncoder().encode(input);
    const m: number[] = encoding === 'standard'
        ? new Array(((utf8Array.length + 8) >>> 6) * 16 + 16).fill(0)
        : [];

    for (let i = 0; i < utf8Array.length; i++) {
        m[i >> 2] |= utf8Array[i] << ((i % 4) * 8);
    }

    m[utf8Array.length >> 2] |= 0x80 << ((utf8Array.length % 4) * 8);
    m[((utf8Array.length + 8) >> 6) * 16 + 14] = utf8Array.length * 8;

    let [a, b, c, d] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];

    for (let i = 0; i < m.length; i += 16) {
        const [aa, bb, cc, dd] = [a, b, c, d];

        for (let j = 0; j < 64; j++) {
            let f, g;

            if (j < 16) {
                f = (b & c) | (~b & d);
                g = j;
            } else if (j < 32) {
                f = (d & b) | (~d & c);
                g = (5 * j + 1) % 16;
            } else if (j < 48) {
                f = b ^ c ^ d;
                g = (3 * j + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * j) % 16;
            }

            const temp = d;
            d = c;
            c = b;
            b = b + leftRotate((a + f + K[j] + m[i + g]) | 0, r[j]) | 0;
            a = temp;
        }

        a = (a + aa) | 0;
        b = (b + bb) | 0;
        c = (c + cc) | 0;
        d = (d + dd) | 0;
    }

    if (encoding === 'standard') {
        const digest = new DataView(new ArrayBuffer(16));
        [a, b, c, d].forEach((word, i) => digest.setInt32(i * 4, word, true));
        return Array.from(new Uint8Array(digest.buffer), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    return [a, b, c, d].map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

