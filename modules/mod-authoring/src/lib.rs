//! Cooked DRG mod authoring. No installation writes, editor subprocesses or game plugin dependencies.
mod asset;
mod blueprint;
mod pak;
mod workspace;

use std::{
    io::Cursor,
    path::{Path, PathBuf},
};

use anyhow::{bail, ensure, Context, Result};
use mintcat_sdk::{ApplicationCommand as Command, ValidatedRequest};
use serde_json::{json, Value};
use unreal_asset::{engine_version::EngineVersion, Asset};
use workspace::Workspace;

fn read_asset(path: &Path) -> Result<Asset<Cursor<Vec<u8>>>> {
    mintcat_integrator_core::uasset_utils::splice::read_asset(path, EngineVersion::VER_UE4_27)
        .context("cannot parse cooked UE4.27 package")
}

fn paging(cursor: Option<&str>, limit: Option<u64>) -> Result<(usize, usize)> {
    let offset = cursor
        .unwrap_or("0")
        .parse()
        .context("invalid page cursor")?;
    let limit = limit.unwrap_or(32);
    ensure!(
        (1..=100).contains(&limit),
        "limit must be between 1 and 100"
    );
    Ok((offset, limit as usize))
}

// Cursor counts *returned* rows: the byte budget can shorten a page independently of limit.
fn page_iter(
    total: usize,
    items: impl Iterator<Item = Value>,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    ensure!(offset <= total, "page cursor is past the end");
    let mut bytes = Vec::new();
    let mut rows = Vec::with_capacity(limit.min(total - offset));
    for item in items.take(limit) {
        serde_json::to_writer(&mut bytes, &item)?;
        if bytes.len() > 48 * 1024 {
            ensure!(!rows.is_empty(), "item too large for a tool response");
            break;
        }
        rows.push(item);
    }
    let next = offset + rows.len();
    let mut result = json!({"total":total});
    result["items"] = Value::Array(rows);
    if next < total {
        ensure!(next > offset, "no progress on page");
        result["nextCursor"] = Value::String(next.to_string());
    }
    Ok(result)
}

/// Only the daemon can resolve a registered main PAK. It is never an output root.
pub fn execute(
    data_dir: &Path,
    request: &ValidatedRequest,
    main_pak: Option<(&Path, &str)>,
    agent: bool,
) -> Result<Value> {
    let params = &request.envelope.params;
    let custom = params.get("workspace").and_then(Value::as_str);
    ensure!(
        !agent || custom.is_none(),
        "Agent workspace cannot be overridden"
    );
    let writing = request.descriptor.classification == "mutation";
    let ws = Workspace::open(data_dir, custom, writing)?;
    let archive = |input: Option<&str>| -> Result<PathBuf> {
        match (input, main_pak) {
            (Some(path), None) => ws.archive(path),
            (None, Some((root, relative))) => {
                let game = Workspace::open(
                    data_dir,
                    Some(root.to_str().context("invalid installation root")?),
                    false,
                )?;
                game.archive(relative)
            }
            _ => bail!("supply exactly one of input and installationId"),
        }
    };
    let mut result = match &request.command {
        Command::DrgWorkspace(p) => {
            let (offset, limit) = paging(p.cursor.as_deref(), p.limit)?;
            ws.list(p.directory.as_deref(), offset, limit, agent)?
        }
        Command::DrgPakInfo(p) => pak::info(&archive(p.input.as_deref())?)?,
        Command::DrgPakList(p) => {
            let (offset, limit) = paging(p.cursor.as_deref(), p.limit)?;
            pak::list(
                &archive(p.input.as_deref())?,
                p.include.as_deref().unwrap_or_default(),
                p.hashes.unwrap_or(false),
                offset,
                limit,
            )?
        }
        Command::DrgPakUnpack(p) => {
            let input = archive(p.input.as_deref())?;
            let include = p.include.as_deref().unwrap_or_default();
            ensure!(
                main_pak.is_none() || !include.is_empty(),
                "include is required for the main PAK"
            );
            ws.unpack(&p.output, |dest| pak::unpack(&input, dest, include))?
        }
        Command::DrgPakPack(p) => ws.pack(&p.input, &p.output, |input, dest| {
            pak::pack(
                input,
                dest,
                p.compression.as_deref().unwrap_or("none"),
                p.include.as_deref().unwrap_or_default(),
            )
        })?,
        Command::DrgAssetInspect(p) => {
            let (offset, limit) = paging(p.cursor.as_deref(), p.limit)?;
            asset::inspect(&ws.asset(&p.input)?, p.filter.as_deref(), offset, limit)?
        }
        Command::DrgAssetValidate(p) => asset::validate(&ws.asset(&p.input)?)?,
        Command::DrgAssetBlueprint(p) => {
            let (offset, limit) = paging(p.cursor.as_deref(), p.limit)?;
            blueprint::analyze(&ws.asset(&p.input)?, p.function.as_deref(), offset, limit)?
        }
        Command::DrgAssetEdit(p) => {
            let input = ws.asset(&p.input)?;
            ws.edit(&p.output, |dest| {
                asset::edit(&input, dest, &p.changes, &p.expected_digest)
            })?
        }
        _ => bail!("not a DRG authoring command"),
    };
    if writing {
        result["output"] = params["output"].clone();
    }
    Ok(result)
}
