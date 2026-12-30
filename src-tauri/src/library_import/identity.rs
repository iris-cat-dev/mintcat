use anyhow::Result;
use rusqlite::{params, Connection};
use std::borrow::Cow;
use tauri::Url;

const DRG: &str = "deeprockgalactic";
const RC: &str = "deeprockgalacticroguecore";

pub(crate) fn nexus_url(game: &str, mod_id: i64, file_id: Option<i64>) -> Option<String> {
    let domain = match game {
        "drg" => DRG,
        "rc" => RC,
        _ => return None,
    };
    if mod_id <= 0 || file_id.is_some_and(|id| id <= 0) {
        return None;
    }
    let mut url = format!("https://www.nexusmods.com/{domain}/mods/{mod_id}");
    if let Some(id) = file_id {
        use std::fmt::Write;
        write!(url, "?tab=files&file_id={id}").unwrap();
    }
    Some(url)
}

pub(super) fn decimal(value: &str) -> Option<i64> {
    value.trim().parse().ok().filter(|id| *id > 0)
}

pub(super) fn version_file(value: &str) -> Option<i64> {
    decimal(value.strip_prefix("file:")?)
}

fn provider(raw: &str) -> &str {
    if matches!(raw, "Modio" | "modcat" | "nexusmods" | "Local" | "Unknown") {
        return raw;
    }
    let key = raw.trim().to_ascii_lowercase();
    let key = key.strip_prefix("source:").unwrap_or(&key);
    match key.replace([' ', '-', '_', '.'], "").as_str() {
        "nexus" | "nexusmods" | "nxm" => "nexusmods",
        "modcat" | "mintcat" => "modcat",
        "modio" => "Modio",
        "local" | "localfile" => "Local",
        "" | "unknown" | "legacyunknown" => "Unknown",
        _ => raw,
    }
}

#[derive(Clone, Copy)]
struct Nexus {
    game: &'static str,
    id: i64,
    file: Option<i64>,
}

fn domain_game(domain: &str) -> Option<&'static str> {
    if domain.eq_ignore_ascii_case(DRG) {
        Some("drg")
    } else if domain.eq_ignore_ascii_case(RC) {
        Some("rc")
    } else {
        None
    }
}

// 0.6 persisted both nxm callbacks and temporary CDN links. Read only the
// public identity, never copy their query strings into the new library.
fn nexus(url: &Url) -> Option<Nexus> {
    let host = url.host_str()?;
    let mut parts = url.path_segments()?.filter(|p| !p.is_empty());
    let game = match (url.scheme(), host) {
        ("nxm", domain) => domain_game(domain)?,
        ("https" | "http", "www.nexusmods.com" | "nexusmods.com") => {
            let first = parts.next()?;
            domain_game(if first.eq_ignore_ascii_case("games") { parts.next()? } else { first })?
        }
        ("https" | "http", cdn) if cdn == "nexus-cdn.com" || cdn.ends_with(".nexus-cdn.com") => {
            let mut game = None;
            let mut id = None;
            let mut file = None;
            for pair in url.fragment()?.split('&') {
                match pair.split_once('=') {
                    Some(("mintcat_domain", s)) => game = domain_game(s),
                    Some(("mintcat_mod_id", s)) => id = decimal(s),
                    Some(("mintcat_file_id", s)) => file = decimal(s),
                    _ => {}
                }
            }
            return Some(Nexus { game: game?, id: id?, file });
        }
        _ => return None,
    };
    if !parts.next()?.eq_ignore_ascii_case("mods") {
        return None;
    }
    let id = decimal(parts.next()?)?;
    let file = parts.next().filter(|s| s.eq_ignore_ascii_case("files"))
        .and_then(|_| decimal(parts.next()?))
        .or_else(|| url.query_pairs().find(|(k, _)| k.eq_ignore_ascii_case("file_id"))
            .and_then(|(_, value)| decimal(&value)));
    Some(Nexus { game, id, file })
}

fn modcat_id(url: &Url) -> Option<String> {
    if !matches!(url.host_str(), Some("modcat.top" | "www.modcat.top")) {
        return None;
    }
    let query = url.fragment().and_then(|f| f.split_once('?').map(|(_, q)| q)).or(url.query())?;
    query.split('&').filter_map(|p| p.split_once('='))
        .find(|(key, id)| key.eq_ignore_ascii_case("ModId") && !id.is_empty())
        .map(|(_, id)| id.to_owned())
}

fn modio_slug(url: &Url) -> Option<String> {
    let mut parts = url.path_segments()?;
    match url.host_str()? {
        "mod.io" | "www.mod.io" if parts.next()? == "g" && parts.next()? == "drg" && parts.next()? == "m" => {}
        "drg.mod.io" => {}
        _ => return None,
    }
    Some(parts.next().filter(|slug| !slug.is_empty())?.to_owned())
}

pub(super) struct Identity<'a> {
    pub source: &'a str,
    pub game: &'a str,
    pub platform: i64,
    pub name: Cow<'a, str>,
    pub url: Cow<'a, str>,
    pub file: Option<i64>,
}

fn nexus_link(value: &str) -> Option<Nexus> {
    if !value.contains("://") {
        return None;
    }
    nexus(&Url::parse(value.trim()).ok()?)
}

impl<'a> Identity<'a> {
    pub fn resolve(game: &'a str, source: &'a str, remote: &'a str, name: &'a str, url: &'a str, download: &str) -> Self {
        let page = Url::parse(url.trim()).ok();
        let from_page = page.as_ref().and_then(nexus).or_else(|| nexus_link(name));
        let from_download = nexus_link(download);
        let link = from_page.or(from_download);
        let cat = page.as_ref().and_then(modcat_id);
        let slug = page.as_ref().and_then(modio_slug);
        // Old JSON importers sometimes marked all URLs as Local or Modio.
        let source = if link.is_some() || page.as_ref().is_some_and(|u| u.scheme() == "nxm") {
            "nexusmods"
        } else if cat.is_some() {
            "modcat"
        } else if slug.is_some() {
            "Modio"
        } else {
            provider(source)
        };
        let mut result = Self {
            source, game, platform: remote.parse().unwrap_or(0), name: name.into(), url: url.into(), file: None,
        };
        match source {
            "nexusmods" => {
                if let Some(link) = link {
                    result.game = link.game;
                    result.file = from_download.filter(|d| d.game == link.game && d.id == link.id)
                        .and_then(|d| d.file).or(link.file);
                }
                // Legacy name_id could be a display slug, not the numeric mod ID.
                result.platform = link.map(|l| l.id).or_else(|| decimal(remote)).or_else(|| decimal(name)).unwrap_or(0);
                if let Some(page) = nexus_url(result.game, result.platform, None) {
                    result.name = result.platform.to_string().into();
                    result.url = page.into();
                } else {
                    if name.contains("://") {
                        result.name = "".into();
                    }
                    if url.contains("://") {
                        result.url = "".into();
                    }
                }
            }
            "modcat" => {
                if let Some(id) = cat {
                    result.name = id.into();
                } else if !matches!(remote, "" | "0") && !remote.starts_with("legacy-local:") {
                    result.name = remote.trim().into();
                }
                if !result.name.is_empty() {
                    result.url = format!("https://modcat.top/#/modDetail?ModId={}", result.name).into();
                }
            }
            "Modio" => {
                let canonicalize = slug.is_some() || url.is_empty();
                if let Some(slug) = slug {
                    result.name = slug.into();
                } else if name.is_empty() && !remote.starts_with("legacy-local:") && remote != "0" {
                    result.name = remote.into();
                }
                if canonicalize && !result.name.is_empty() {
                    result.url = format!("https://mod.io/g/drg/m/{}", result.name).into();
                }
                if result.platform == 999999 {
                    result.platform = 0;
                }
            }
            _ => {}
        }
        result
    }

    pub fn online(&self) -> bool {
        matches!(self.source, "nexusmods" | "Modio" | "modcat")
    }

    pub fn download(&self, file: Option<i64>) -> Option<String> {
        file.and_then(|id| nexus_url(self.game, self.platform, Some(id)))
    }

    pub fn file_from_link(&self, url: &str) -> Option<i64> {
        let link = nexus_link(url)?;
        link.file.filter(|_| link.game == self.game && link.id == self.platform)
    }

    // A metadata-only update can leave the previous file in cache. Version
    // labels alone are not evidence that it is the selected upload.
    pub fn cached_file(&self, path: &str, version: &str) -> Option<i64> {
        if path.is_empty() || matches!(version, "" | "-") {
            return None;
        }
        let domain = if self.game == "rc" { RC } else { DRG };
        let name = path.rsplit(['/', '\\']).next()?.strip_suffix(".zip")?;
        let rest = name.strip_prefix(&format!("nexusmods-{domain}-{}-", self.platform))?;
        let (file, name_version) = rest.split_once('-')?;
        let suffix = name_version.strip_suffix(version)?.strip_suffix('-')?;
        if suffix.is_empty() { return None; }
        decimal(file)
    }

    pub fn legacy_selection<'b>(&self, used: &'b str, current: &'b str, legacy: bool, cached: Option<i64>) -> (Cow<'b, str>, Option<i64>) {
        if let Some(file) = version_file(used) {
            return (used.into(), Some(file));
        }
        let selected = self.file.or_else(|| version_file(current));
        if !matches!(used, "" | "-") {
            return (used.into(), selected.filter(|_| used == current).or(cached));
        }
        // Before profile_mod_files, an explicitly chosen NXM file was only
        // recorded in download_url, and used_version was left empty.
        if let Some(file) = selected.filter(|_| legacy) {
            return (if matches!(current, "" | "-") {
                format!("file:{file}").into()
            } else {
                current.into()
            }, Some(file));
        }
        ("".into(), None)
    }
}

// URL is globally unique in 0.5.5. Two legacy records may differ only by
// credentials or spelling, yet belong to different groups with different pins.
pub(super) fn unique_url<'a>(db: &Connection, url: &'a str, id: i64) -> Result<Cow<'a, str>> {
    let mut candidate = Cow::Borrowed(url);
    let mut exists = db.prepare_cached("SELECT 1 FROM mods WHERE url=?1 AND mod_id<>?2")?;
    let mut suffix = id;
    while exists.exists(params![candidate, id])? {
        candidate = format!("{url}#mintcat-{suffix}").into();
        suffix += 1;
    }
    Ok(candidate)
}
