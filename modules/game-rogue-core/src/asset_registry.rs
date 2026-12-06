use anyhow::{ensure, Context, Result};
use mintcat_integrator_core::uasset_utils::asset_registry::{AssetRegistry, Readable as _};

// Wire versions and serialized fields: UE FAssetRegistryVersion / FAssetRegistryHeader.
// See https://github.com/FabianFG/CUE4Parse/tree/master/CUE4Parse/UE4/AssetRegistry
const GUID: [u8; 16] = [
    0xe7, 0x9e, 0x7f, 0x71, 0x3a, 0x49, 0xb0, 0xe9, 0x32, 0x91, 0xb3, 0x88, 0x07, 0x81, 0x38, 0x1b,
];
const COOKED_REGISTRY_VERSION: u32 = 21; // ExternalActorToWorldIsEditorOnly (UE 5.6).

pub(crate) fn validate(bytes: &[u8]) -> Result<()> {
    let mut input = Reader(bytes);
    let guid = input.take(16)?;
    let version = input.u32()?;
    if version < 16 {
        // Older fixed-tag layout, without the cooked/editor header flag.
        AssetRegistry::read(&mut std::io::Cursor::new(bytes))?;
        return Ok(());
    }
    ensure!(guid == GUID, "invalid AssetRegistry GUID");
    ensure!(
        version == COOKED_REGISTRY_VERSION,
        "unsupported AssetRegistry version {version}"
    );
    ensure!(input.u32()? == 1, "expected a cooked AssetRegistry");

    let name_count = input.u32()?;
    let string_bytes = input.u32()?;
    input.take(8)?; // Hash algorithm identifier.
    input.skip_array(name_count, 8)?; // Name hashes.
    let lengths = input.array_bytes(name_count, 2)?;
    let strings_len: u64 = lengths
        .chunks_exact(2)
        .map(|part| {
            let length = u16::from_be_bytes(part.try_into().unwrap());
            u64::from(length & 0x7fff) * if length & 0x8000 == 0 { 1 } else { 2 }
        })
        .sum();
    ensure!(strings_len == u64::from(string_bytes), "invalid AssetRegistry name batch length");
    input.skip_array(string_bytes, 1)?;

    let tags = input.tag_store(name_count)?;
    let assets = input.u32()?;
    for _ in 0..assets {
        // Package path, class package and class, package name, asset name.
        input.names(5, name_count)?;
        let handle = input.u64()?;
        let limit = tags[usize::from(handle >> 63 == 0)];
        let start = u64::from(handle as u32);
        let count = u64::from((handle >> 32) as u16);
        ensure!(start + count <= u64::from(limit), "invalid AssetRegistry tag map range");
        for _ in 0..input.u32()? {
            input.names(1, name_count)?; // Bundle name.
            for _ in 0..input.u32()? {
                input.names(2, name_count)?; // Top-level asset path.
                input.string()?; // Subobject path.
            }
        }
        let chunk_count = input.u32()?;
        input.skip_array(chunk_count, 4)?;
        input.take(4)?; // Package flags.
    }

    // Rogue Core's cooked registry stores no dependency nodes or package metadata.
    ensure!(
        input.u64()? == 4 && input.u32()? == 0 && input.u32()? == 0 && input.0.is_empty(),
        "unexpected dependency or package data in cooked AssetRegistry"
    );
    Ok(())
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let (part, rest) = self.0.split_at_checked(len).context("truncated AssetRegistry")?;
        self.0 = rest;
        Ok(part)
    }

    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }

    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn array_bytes(&mut self, count: u32, width: usize) -> Result<&'a [u8]> {
        self.take(
            (count as usize)
                .checked_mul(width)
                .context("oversized AssetRegistry section")?,
        )
    }

    fn skip_array(&mut self, count: u32, width: usize) -> Result<()> {
        self.array_bytes(count, width).map(|_| ())
    }

    fn string(&mut self) -> Result<()> {
        let length = self.u32()? as i32;
        self.skip_array(length.unsigned_abs(), if length < 0 { 2 } else { 1 })
    }

    fn names(&mut self, count: u32, name_count: u32) -> Result<()> {
        for _ in 0..count {
            let index = self.u32()?;
            ensure!(index & 0x7fff_ffff < name_count, "invalid AssetRegistry name index");
            if index & 0x8000_0000 != 0 {
                self.take(4)?; // Instance number.
            }
        }
        Ok(())
    }

    fn tag_store(&mut self, name_count: u32) -> Result<[u32; 2]> {
        ensure!(self.u32()? == 0x1234_5679, "invalid AssetRegistry tag store header");
        let mut counts = [0; 11];
        for count in &mut counts {
            *count = self.u32()?;
        }
        let [plain_names, names, plain_paths, paths, text, ansi_offsets, wide_offsets, ansi, wide, plain_pairs, pairs] =
            counts;
        let text_bytes = self.u32()?;
        let mut strings = Reader(self.array_bytes(text_bytes, 1)?);
        for _ in 0..text {
            strings.string()?;
        }
        ensure!(strings.0.is_empty(), "invalid AssetRegistry tag text length");
        self.skip_array(plain_names, 4)?;
        self.names(names, name_count)?;
        self.skip_array(plain_paths, 16)?;
        for _ in 0..paths {
            self.names(4, name_count)?;
        }
        self.skip_array(ansi_offsets, 4)?;
        self.skip_array(wide_offsets, 4)?;
        self.skip_array(ansi, 1)?;
        self.skip_array(wide, 2)?;
        self.skip_array(plain_pairs, 8)?;
        for _ in 0..pairs {
            self.names(1, name_count)?;
            self.take(4)?; // Packed value handle.
        }
        ensure!(self.u32()? == 0x8765_4321, "invalid AssetRegistry tag store footer");
        Ok([plain_pairs, pairs])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(values: &[u32]) -> impl Iterator<Item = u8> + '_ {
        values.iter().flat_map(|word| word.to_le_bytes())
    }

    #[test]
    fn cooked_registry_checks_references_and_section_boundaries() {
        let mut bytes = GUID.to_vec();
        bytes.extend(words(&[21, 1, 1, 1, 0, 0, 0, 0])); // Header and one name hash.
        bytes.extend([0, 1, b'A']); // Big-endian name length and ANSI name.
        bytes.extend(0x1234_5679_u32.to_le_bytes());
        bytes.extend([0; 48]); // Empty tag tables and zero text bytes.
        bytes.extend(words(&[0x8765_4321, 1])); // End of tag store, one asset.
        let asset_start = bytes.len();
        bytes.extend(words(&[0; 10])); // Names, tag handle, bundles, chunks, flags.
        bytes.extend(words(&[4, 0, 0, 0])); // Empty dependency and package data.
        validate(&bytes).unwrap();

        assert!(validate(&bytes[..bytes.len() - 1]).is_err());
        bytes[asset_start] = 1;
        assert!(validate(&bytes).unwrap_err().to_string().contains("name index"));
    }
}
