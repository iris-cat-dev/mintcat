use std::{
    collections::HashMap,
    fmt::Write as _,
    fs,
    io::{Cursor, SeekFrom},
    path::Path,
};

use anyhow::{bail, ensure, Context, Result};
use mintcat_sdk::DrgAssetChange;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use unreal_asset::{
    engine_version::EngineVersion,
    exports::{ExportBaseTrait, ExportNormalTrait},
    properties::{Property, PropertyDataTrait},
    reader::{ArchiveReader, ArchiveTrait},
    types::{fname::ToSerializedName, FName, PackageIndex},
    Asset, AssetBuilder, Export,
};

mod property;

type Package = Asset<Cursor<Vec<u8>>>;

// Hash the exact snapshot parsed by unreal_asset, not a second read of the paths.
// Each part is framed by its little-endian u64 length, header before exports.
fn load(input: &Path) -> Result<(Package, String, u64)> {
    let header_len = fs::metadata(input)?.len();
    let mut package = crate::read_asset(input)?;
    let reader = &mut package.raw_reader;
    let total = reader.data_length()?;
    ensure!(
        header_len >= 4 && total >= header_len + 4,
        "incomplete cooked asset pair"
    );
    reader.seek(SeekFrom::End(-4))?;
    let mut tag = [0; 4];
    reader.read_exact(&mut tag)?;
    ensure!(
        tag == [0xc1, 0x83, 0x2a, 0x9e],
        "invalid .uexp package trailer"
    );

    let mut hash = Sha256::new();
    let mut buf = [0; 16384];
    for (start, mut remaining) in [(0, header_len), (header_len, total - header_len)] {
        // The two cursors in unreal_asset's Chain seek independently.
        reader.seek(SeekFrom::Start(start))?;
        hash.update(remaining.to_le_bytes());
        while remaining != 0 {
            let count = remaining.min(buf.len() as u64) as usize;
            reader.read_exact(&mut buf[..count])?;
            hash.update(&buf[..count]);
            remaining -= count as u64;
        }
    }
    check_tables(&mut package, header_len, total)?;
    Ok((package, format!("sha256:{:x}", hash.finalize()), header_len))
}

fn check_index(index: PackageIndex, imports: usize, exports: usize) -> Result<()> {
    let bound = if index.is_import() { imports } else { exports };
    ensure!(
        index.index.unsigned_abs() as usize <= bound,
        "package index {} outside -{imports}..={exports}",
        index.index
    );
    Ok(())
}

fn check_tables<T: AsRef<[u8]>>(
    package: &mut Asset<Cursor<T>>,
    header_len: u64,
    total: u64,
) -> Result<()> {
    ensure!(
        package
            .get_name_map()
            .get_ref()
            .get_name_map_index_list()
            .iter()
            .all(|s| s.len() <= 4096),
        "oversized package name"
    );
    let imports = package.imports.len();
    let exports = &package.asset_data.exports;
    ensure!(!exports.is_empty(), "cooked asset has no exports");
    for (i, import) in package.imports.iter().enumerate() {
        check_index(import.outer_index, imports, exports.len())
            .with_context(|| format!("invalid outer of import {}", i + 1))?;
    }
    let mut end = header_len;
    for (i, export) in exports.iter().enumerate() {
        let base = export.get_base_export();
        ensure!(
            base.class_index.index != 0,
            "null class on export {}",
            i + 1
        );
        for index in [
            base.class_index,
            base.outer_index,
            base.super_index,
            base.template_index,
        ]
        .iter()
        .chain(&base.serialization_before_serialization_dependencies)
        .chain(&base.create_before_serialization_dependencies)
        .chain(&base.serialization_before_create_dependencies)
        .chain(&base.create_before_create_dependencies)
        {
            check_index(*index, imports, exports.len())
                .with_context(|| format!("invalid reference on export {}", i + 1))?;
        }
        let start = u64::try_from(base.serial_offset).context("negative export offset")?;
        let size = u64::try_from(base.serial_size).context("negative export size")?;
        ensure!(
            start >= end && start + size <= total - 4,
            "invalid extent of export {}",
            i + 1
        );
        end = start + size;
    }
    for (i, export) in package.asset_data.exports.iter_mut().enumerate() {
        visit_export(export, i, |_, _, property| {
            // UE4 serializes two tags for arrays of structs. unreal_asset stores the
            // inner tag as the array name; the element ancestry retains the real outer
            // tag (often GUID-suffixed for Blueprint fields). Restore it on both reads.
            if let Property::ArrayProperty(array) = property {
                if let Some(Property::StructProperty(first)) = array.value.first() {
                    if let Some(outer) = first.ancestry.get_parent() {
                        array.name = outer.clone();
                    }
                }
            }
            Ok(())
        })?;
    }
    Ok(())
}

// Paths use zero-based table/field ordinals, not names: duplicate names, static
// array indices and user-supplied delimiters cannot make two addresses alias.
fn visit_properties(
    properties: &mut [Property],
    path: &mut String,
    depth: usize,
    visitor: &mut impl FnMut(&str, &mut Property) -> Result<()>,
) -> Result<()> {
    ensure!(depth <= 64, "asset property depth exceeds 64");
    let prefix_len = path.len();
    for (i, property) in properties.iter_mut().enumerate() {
        write!(path, "/{i}")?;
        visitor(path, property)?;
        match property {
            Property::ArrayProperty(array) => {
                path.push_str("/items");
                visit_properties(&mut array.value, path, depth + 1, visitor)?;
            }
            Property::StructProperty(structure) => {
                path.push_str("/fields");
                visit_properties(&mut structure.value, path, depth + 1, visitor)?;
            }
            _ => {}
        }
        path.truncate(prefix_len);
    }
    Ok(())
}

fn visit_export(
    export: &mut Export,
    index: usize,
    mut visitor: impl FnMut(&str, Option<&FName>, &mut Property) -> Result<()>,
) -> Result<()> {
    if let Some(normal) = export.get_normal_export_mut() {
        visit_properties(
            &mut normal.properties,
            &mut format!("/exports/{index}/properties"),
            0,
            &mut |path, p| visitor(path, None, p),
        )?;
    }
    match export {
        Export::DataTableExport(table) => {
            for (i, row) in table.table.data.iter_mut().enumerate() {
                visit_properties(
                    &mut row.value,
                    &mut format!("/exports/{index}/rows/{i}/fields"),
                    0,
                    &mut |path, p| visitor(path, Some(&row.name), p),
                )?;
            }
        }
        Export::UserDefinedStructExport(structure) => visit_properties(
            &mut structure.default_struct_instance,
            &mut format!("/exports/{index}/defaults"),
            0,
            &mut |path, p| visitor(path, None, p),
        )?,
        _ => {}
    }
    Ok(())
}

fn matches_filter(value: &Value, filter: &str) -> bool {
    match value {
        Value::String(s) => s.to_lowercase().contains(filter),
        Value::Array(items) => items.iter().any(|item| matches_filter(item, filter)),
        Value::Object(fields) => fields.values().any(|v| matches_filter(v, filter)),
        Value::Null => false,
        _ => value.to_string().contains(filter),
    }
}

pub(crate) fn inspect(
    input: &Path,
    filter: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let (mut package, digest, _) = load(input)?;
    let filter = filter.unwrap_or_default().to_lowercase();
    let mut items = Vec::with_capacity(limit);
    let mut total = 0;
    // Count matches without allocating JSON for the whole property tree.
    let mut push = |make: &dyn Fn() -> Value| {
        let wanted = total >= offset && items.len() < limit;
        if !wanted && filter.is_empty() {
            total += 1;
            return;
        }
        let item = make();
        if filter.is_empty() || matches_filter(&item, &filter) {
            if wanted {
                items.push(item);
            }
            total += 1;
        }
    };
    let exports = &mut package.asset_data.exports;
    let can_edit = !exports
        .iter()
        .any(|e| matches!(e, Export::RawExport(_) | Export::BaseExport(_)));
    for i in 0..exports.len() {
        let base = exports[i].get_base_export();
        let name = property::name(&base.object_name);
        push(&|| {
            let class = base.class_index.index;
            let class_name = if class < 0 {
                &package.imports[class.unsigned_abs() as usize - 1].object_name
            } else {
                &exports[class as usize - 1].get_base_export().object_name
            };
            json!({
                "kind": "export", "index": i + 1, "path": format!("/exports/{i}"),
                "name": name, "type": property::name(class_name), "editable": false,
                "classIndex": class, "outerIndex": base.outer_index.index,
                "superIndex": base.super_index.index, "templateIndex": base.template_index.index,
                "size": base.serial_size, "parsed": exports[i].get_normal_export().is_some(),
            })
        });
        visit_export(&mut exports[i], i, |path, row, p| {
            push(&|| {
                let mut item = json!({
                    "kind": "property", "exportIndex": i + 1, "exportName": name,
                    "name": property::name(&p.get_name()), "type": p.to_serialized_name(),
                    "path": path, "duplicationIndex": p.get_duplication_index(),
                });
                if let Some(row) = row {
                    item["rowName"] = property::name(row).into();
                }
                property::describe(p, &mut item, can_edit);
                item
            });
            Ok(())
        })?;
    }
    for (i, import) in package.imports.iter().enumerate() {
        push(&|| {
            json!({
                "kind": "import", "index": -(i as i64) - 1, "path": format!("/imports/{i}"),
                "name": property::name(&import.object_name), "type": property::name(&import.class_name),
                "classPackage": property::name(&import.class_package),
                "outerIndex": import.outer_index.index, "editable": false,
            })
        });
    }
    let mut page = crate::page_iter(total, items.into_iter(), offset, limit)?;
    page["digest"] = digest.into();
    Ok(page)
}

fn apply_changes(package: &mut Package, changes: &[DrgAssetChange]) -> Result<()> {
    let mut pending = HashMap::with_capacity(changes.len());
    for change in changes {
        ensure!(
            pending
                .insert(change.path.as_str(), &change.value)
                .is_none(),
            "duplicate property path: {}",
            change.path
        );
    }
    for change in changes {
        for (end, _) in change.path.match_indices('/') {
            ensure!(
                !pending.contains_key(&change.path[..end]),
                "overlapping property edits: {}",
                change.path
            );
        }
    }
    let mut names = package.get_name_map();
    let imports = package.imports.len();
    let exports = package.asset_data.exports.len();
    for (i, export) in package.asset_data.exports.iter_mut().enumerate() {
        ensure!(
            !matches!(export, Export::RawExport(_) | Export::BaseExport(_)),
            "export {} could not be decoded; refusing unsafe serialization",
            i + 1
        );
        visit_export(export, i, |path, _, property| {
            if let Property::ObjectProperty(object) = property {
                check_index(object.value, imports, exports)
                    .with_context(|| format!("invalid reference at {path}"))?;
            }
            if let Some(value) = pending.remove(path) {
                property::assign(property, value, &mut names).with_context(|| {
                    format!("invalid edit at {path} ({})", property.to_serialized_name())
                })?;
                if let Property::ObjectProperty(object) = property {
                    check_index(object.value, imports, exports)
                        .with_context(|| format!("invalid replacement at {path}"))?;
                }
            }
            Ok(())
        })?;
    }
    if let Some(path) = pending.keys().next() {
        bail!("unknown or non-property path: {path}");
    }
    Ok(())
}

fn roundtrip(package: &Package) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut header = Cursor::new(Vec::new());
    let mut body = Cursor::new(Vec::new());
    package
        .write_data(&mut header, Some(&mut body))
        .context("cannot serialize cooked asset")?;
    let mut parsed = AssetBuilder::new(
        Cursor::new(header.get_ref().as_slice()),
        EngineVersion::VER_UE4_27,
    )
    .bulk(Cursor::new(body.get_ref().as_slice()))
    .build()
    .context("cannot reparse serialized asset")?;
    let header_len = header.get_ref().len() as u64;
    check_tables(
        &mut parsed,
        header_len,
        header_len + body.get_ref().len() as u64,
    )?;
    // Backed FNames compare by table index and number, so compare the table too.
    ensure!(
        parsed.get_name_map().get_ref().get_name_map_index_list()
            == package.get_name_map().get_ref().get_name_map_index_list()
            && parsed.imports == package.imports
            && parsed.package_guid == package.package_guid
            && parsed.asset_data.exports.len() == package.asset_data.exports.len(),
        "asset tables changed during serialization"
    );
    for (i, (actual, expected)) in parsed
        .asset_data
        .exports
        .iter_mut()
        .zip(&package.asset_data.exports)
        .enumerate()
    {
        // Offsets and sizes are recomputed by write_data. Check the complete
        // decoded export otherwise, including properties, bytecode and extras.
        let a = actual.get_base_export_mut();
        let b = expected.get_base_export();
        a.serial_size = b.serial_size;
        a.serial_offset = b.serial_offset;
        a.first_export_dependency_offset = b.first_export_dependency_offset;
        ensure!(
            &*actual == expected,
            "round-trip mismatch in export {}",
            i + 1
        );
    }
    drop(parsed);
    Ok((header.into_inner(), body.into_inner()))
}

fn matches_bytes(package: &mut Package, offset: u64, bytes: &[u8]) -> Result<bool> {
    let reader = &mut package.raw_reader;
    reader.seek(SeekFrom::Start(offset))?;
    let mut buf = [0; 16384];
    for chunk in bytes.chunks(buf.len()) {
        reader.read_exact(&mut buf[..chunk.len()])?;
        if chunk != &buf[..chunk.len()] {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn edit(
    input: &Path,
    dest: &Path,
    changes: &[DrgAssetChange],
    expected_digest: &str,
) -> Result<Value> {
    ensure!(
        !changes.is_empty(),
        "at least one property change is required"
    );
    let (mut package, digest, header_len) = load(input)?;
    if digest != expected_digest {
        bail!(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "stale asset digest; inspect the pair again before editing"
        ));
    }
    // Not all information is represented by the decoded tree (e.g. an empty
    // array's outer tag). Refuse to edit if even a no-op changes export bytes.
    {
        let (_, body) = roundtrip(&package)?;
        ensure!(
            package.raw_reader.data_length()? == header_len + body.len() as u64
                && matches_bytes(&mut package, header_len, &body)?,
            "unmodified .uexp would change during serialization; refusing unsafe edit"
        );
    }
    apply_changes(&mut package, changes)?;
    let (header, body) = roundtrip(&package)?;
    let mut hash = Sha256::new();
    for bytes in [&header, &body] {
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    fs::write(dest, header)?;
    fs::write(dest.with_extension("uexp"), body)?;
    Ok(json!({"digest": format!("sha256:{:x}", hash.finalize()), "changed": changes.len()}))
}

pub(crate) fn validate(input: &Path) -> Result<Value> {
    let (mut package, digest, header_len) = load(input)?;
    apply_changes(&mut package, &[])?;
    let (header, body) = roundtrip(&package)?;
    let equal = header_len == header.len() as u64
        && package.raw_reader.data_length()? == header_len + body.len() as u64
        && matches_bytes(&mut package, 0, &header)?
        && matches_bytes(&mut package, header_len, &body)?;
    Ok(json!({
        "digest": digest, "exportCount": package.asset_data.exports.len(),
        "importCount": package.imports.len(), "binaryEqual": equal,
    }))
}
