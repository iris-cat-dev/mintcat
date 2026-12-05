//! Offline, read-only implementation of the Oodle interface used by repak.
//! No native library discovery, downloads, or writes are needed to read a PAK.

use oozextract::Extractor;

#[derive(Debug, thiserror::Error)]
#[error("Oodle encoding is not supported")]
pub struct Error;

pub enum Compressor {
    Mermaid,
}

pub enum CompressionLevel {
    Normal,
}

pub struct Oodle;

pub fn oodle() -> Result<Oodle, Error> {
    Ok(Oodle)
}

impl Oodle {
    pub fn decompress(&self, input: &[u8], output: &mut [u8]) -> isize {
        // Each PAK chunk is an independent stream. Do not carry adaptive decoder state across chunks.
        Extractor::new()
            .read_from_slice(input, output)
            .ok()
            .filter(|&written| written == output.len())
            .and_then(|written| isize::try_from(written).ok())
            .unwrap_or(0)
    }

    pub fn compress(&self, _: &[u8], _: Compressor, _: CompressionLevel) -> Result<Vec<u8>, Error> {
        // MintCat writes uncompressed or Zlib PAKs; never substitute another output codec.
        Err(Error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decompresses_kraken_quantum_and_rejects_truncation() {
        // Restarted Kraken block containing a run of 0x2a bytes.
        let block = [0x8c, 0x06, 0x07, 0xff, 0xff, 0x2a];
        let mut output = [0; 64];
        assert_eq!(Oodle.decompress(&block, &mut output), 64);
        assert_eq!(output, [0x2a; 64]);
        assert_eq!(Oodle.decompress(&block[..5], &mut output), 0);
    }
}
