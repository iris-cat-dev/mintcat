use std::{
    collections::{hash_map::Entry, HashMap},
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Seek, Write},
    path::Path,
};

use anyhow::{bail, ensure, Context, Result};
use glob::{MatchOptions, Pattern};
use mintcat_unreal_pak::{
    normalize_entry_path, PakArchive, PakBuildCodec, PakBuildTarget, PakBundleWriter, PakCodec,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::workspace::{check_entry, validate_relative};

const MAX_FILES: usize = 65_536;
const MAX_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 8 * 1024 * 1024 * 1024;

struct Filter(Vec<Pattern>);

impl Filter {
    fn new(include: &[String]) -> Result<Self> {
        include
            .iter()
            .map(|pattern| Pattern::new(pattern).context("invalid PAK include pattern"))
            .collect::<Result<_>>()
            .map(Self)
    }

    fn matches(&self, path: &str) -> bool {
        let options = MatchOptions {
            case_sensitive: false,
            require_literal_separator: false,
            require_literal_leading_dot: false,
        };
        self.0.is_empty() || self.0.iter().any(|p| p.matches_with(path, options))
    }
}

pub(crate) fn info(input: &Path) -> Result<Value> {
    let metadata = PakArchive::open(&mut BufReader::new(File::open(input)?))?.into_metadata();
    Ok(json!({
        "version": metadata.version,
        "mountPoint": metadata.mount_point,
        "encryptedIndex": metadata.encrypted_index,
        "codecs": metadata.codecs,
        "fileCount": metadata.files.len(),
    }))
}

// PakArchive sorts stored names. The common mount prefix preserves that order.
fn matching<'a>(
    archive: &'a PakArchive,
    filter: &'a Filter,
) -> impl Iterator<Item = Result<(String, &'a str)>> + 'a {
    let metadata = archive.metadata();
    metadata.files.iter().filter_map(move |stored| {
        let path = match normalize_entry_path(&metadata.mount_point, stored) {
            Ok(path) => path,
            Err(error) => return Some(Err(error.into())),
        };
        filter.matches(&path).then_some(Ok((path, stored.as_str())))
    })
}

struct LimitedWriter<W> {
    output: W,
    remaining: u64,
}

impl<W: Write> Write for LimitedWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.remaining {
            return Err(io::Error::other("expanded PAK data exceeds byte limit"));
        }
        let count = self.output.write(bytes)?;
        self.remaining -= count as u64;
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

fn read_entry(
    archive: &PakArchive,
    reader: &mut (impl Read + Seek),
    stored: &str,
    output: impl Write,
    budget: u64,
) -> Result<u64> {
    let limit = budget.min(MAX_ENTRY_BYTES);
    let mut writer = LimitedWriter {
        output,
        remaining: limit,
    };
    archive
        .read_file_to(stored, reader, &mut writer)
        .with_context(|| format!("failed to read PAK entry {stored} (limit {limit} bytes)"))?;
    writer.flush()?;
    Ok(limit - writer.remaining)
}

pub(crate) fn list(
    input: &Path,
    include: &[String],
    hashes: bool,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let filter = Filter::new(include)?;
    let mut reader = BufReader::new(File::open(input)?);
    let archive = PakArchive::open(&mut reader)?;
    let mut total = 0;
    let mut items = Vec::with_capacity(limit);
    let mut budget = MAX_TOTAL_BYTES;
    for entry in matching(&archive, &filter) {
        let (path, stored) = entry?;
        if total >= offset && items.len() < limit {
            let mut item = json!({"path": path});
            if hashes {
                let mut hash = Sha256::new();
                let size = read_entry(&archive, &mut reader, stored, &mut hash, budget)?;
                budget -= size;
                item["size"] = json!(size);
                item["digest"] = json!(format!("sha256:{:x}", hash.finalize()));
            }
            items.push(item);
        }
        total += 1;
    }
    crate::page_iter(total, items.into_iter(), offset, limit)
}

// Check both leaves and directories before creating anything: A, a/b and A/B, a/c
// would otherwise collide or silently change case on a Windows destination.
fn validate_selection<'a>(paths: impl Iterator<Item = &'a str>) -> Result<()> {
    let mut names = HashMap::new();
    for path in paths {
        validate_relative(path)?;
        for end in path.match_indices('/').map(|(i, _)| i).chain([path.len()]) {
            let name = &path[..end];
            let directory = end != path.len();
            match names.entry(name.to_lowercase()) {
                Entry::Vacant(slot) => {
                    slot.insert((name, directory));
                }
                Entry::Occupied(slot) => ensure!(
                    directory && *slot.get() == (name, true),
                    "colliding PAK path: {name}"
                ),
            }
        }
    }
    ensure!(!names.is_empty(), "no files match the PAK selection");
    Ok(())
}

pub(crate) fn unpack(input: &Path, dest: &Path, include: &[String]) -> Result<Value> {
    let filter = Filter::new(include)?;
    let mut reader = BufReader::new(File::open(input)?);
    let archive = PakArchive::open(&mut reader)?;
    let entries = matching(&archive, &filter)
        .take(MAX_FILES + 1)
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        entries.len() <= MAX_FILES,
        "PAK selection exceeds {MAX_FILES} files"
    );
    validate_selection(entries.iter().map(|(path, _)| path.as_str()))?;

    let mut bytes = 0;
    for (path, stored) in &entries {
        let output = dest.join(path);
        fs::create_dir_all(output.parent().context("missing PAK entry parent")?)?;
        let file = File::create_new(output).with_context(|| format!("cannot extract {path}"))?;
        bytes += read_entry(
            &archive,
            &mut reader,
            stored,
            BufWriter::new(file),
            MAX_TOTAL_BYTES - bytes,
        )?;
    }
    Ok(json!({"fileCount": entries.len(), "bytes": bytes}))
}

fn sources(input: &Path, filter: &Filter) -> Result<Vec<(String, u64)>> {
    let mut files = Vec::new();
    let mut bytes = 0;
    for entry in WalkDir::new(input)
        .follow_links(false)
        .follow_root_links(false)
    {
        let entry = entry
            .map_err(|e| anyhow::anyhow!("cannot enumerate PAK input at depth {}", e.depth()))?;
        let metadata = check_entry(entry.path())?;
        if metadata.is_dir() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(input)?
            .to_str()
            .context("non-UTF-8 PAK path")?;
        #[cfg(windows)]
        let relative = std::borrow::Cow::<str>::Owned(relative.replace('\\', "/"));
        #[cfg(not(windows))]
        let relative = std::borrow::Cow::Borrowed(relative);
        if !filter.matches(&relative) {
            continue;
        }
        ensure!(
            files.len() < MAX_FILES,
            "PAK selection exceeds {MAX_FILES} files"
        );
        ensure!(
            metadata.len() <= MAX_ENTRY_BYTES,
            "{relative} exceeds {MAX_ENTRY_BYTES} bytes"
        );
        bytes += metadata.len();
        ensure!(
            bytes <= MAX_TOTAL_BYTES,
            "PAK input exceeds {MAX_TOTAL_BYTES} bytes"
        );
        files.push((relative.into_owned(), metadata.len()));
    }
    validate_selection(files.iter().map(|(path, _)| path.as_str()))?;
    files.sort_unstable();
    Ok(files)
}

pub(crate) fn pack(
    input: &Path,
    output: &mut File,
    compression: &str,
    include: &[String],
) -> Result<Value> {
    let codec = match compression {
        "none" => PakBuildCodec::None,
        "zlib" => PakBuildCodec::Zlib,
        _ => bail!("PAK compression must be none or zlib"),
    };
    let target = PakBuildTarget {
        codec,
        ..PakBuildTarget::default()
    };
    let files = sources(input, &Filter::new(include)?)?;
    let mut writer = PakBundleWriter::new(BufWriter::new(&mut *output), &[], &target)?;
    let mut hashes = Vec::with_capacity(files.len());
    let mut data = Vec::new();
    for (path, size) in &files {
        let source = input.join(path);
        ensure!(
            check_entry(&source)?.is_file(),
            "PAK source is no longer a file: {path}"
        );
        data.clear();
        data.reserve_exact(*size as usize + 1);
        File::open(source)?.take(size + 1).read_to_end(&mut data)?;
        ensure!(
            data.len() as u64 == *size,
            "PAK source size changed: {path}"
        );
        hashes.push(Sha256::digest(&data));
        writer.write_file(path, &data)?;
    }
    writer.finish()?.flush()?;
    drop(data);

    output.rewind()?;
    let mut reader = BufReader::new(output);
    let archive = PakArchive::open(&mut reader)?;
    let metadata = archive.metadata();
    let compressed = codec == PakBuildCodec::Zlib && files.iter().any(|(_, size)| *size != 0);
    ensure!(
        metadata.version == format!("V{}", target.version)
            && metadata.mount_point == target.mount_point
            && !metadata.encrypted_index
            && metadata.files.len() == files.len()
            && if compressed {
                metadata.codecs == [PakCodec::Zlib]
            } else {
                metadata.codecs.is_empty()
            },
        "generated PAK index does not match the build target"
    );
    for ((stored, (path, size)), expected) in metadata.files.iter().zip(&files).zip(hashes) {
        ensure!(
            stored == path,
            "generated PAK path differs: expected {path}, found {stored}"
        );
        let mut hash = Sha256::new();
        let actual = read_entry(&archive, &mut reader, stored, &mut hash, *size)?;
        ensure!(
            actual == *size && hash.finalize() == expected,
            "generated PAK entry failed verification: {path}"
        );
    }
    reader.rewind()?;
    let mut hash = Sha256::new();
    let bytes = io::copy(&mut reader, &mut hash)?;
    Ok(json!({
        "fileCount": files.len(),
        "bytes": bytes,
        "digest": format!("sha256:{:x}", hash.finalize()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_case_aliases_and_file_directory_conflicts_before_extraction() {
        for entries in [
            ["FSD/A.uasset", "FSD/a.uasset"],
            ["FSD/A", "fsd/B"],
            ["FSD/A", "FSD/A/B"],
            ["FSD/A/B", "FSD/A"],
        ] {
            assert!(
                validate_selection(entries.into_iter()).is_err(),
                "{entries:?}"
            );
        }
    }

    #[test]
    fn selective_unpack_keeps_the_cooked_pair_under_the_original_mount() -> Result<()> {
        let work = tempfile::tempdir()?;
        let root = work.path().join("source");
        let dir = root.join("FSD/Content/Game");
        fs::create_dir_all(&dir)?;
        fs::write(dir.join("Test.uasset"), b"header")?;
        fs::write(dir.join("Test.uexp"), b"payload")?;
        fs::write(dir.join("TestOther.uexp"), b"unrelated")?;
        let mut archive = tempfile::NamedTempFile::new_in(work.path())?;
        pack(&root, archive.as_file_mut(), "zlib", &[])?;
        let dest = work.path().join("unpacked");
        unpack(archive.path(), &dest, &["**/Test.*".into()])?;
        let extracted = dest.join("FSD/Content/Game");
        assert_eq!(fs::read(extracted.join("Test.uasset"))?, b"header");
        assert_eq!(fs::read(extracted.join("Test.uexp"))?, b"payload");
        assert!(!extracted.join("TestOther.uexp").try_exists()?);
        Ok(())
    }
}
