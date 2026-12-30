use super::*;
use serde_json::json;
use std::fs;

#[test]
fn aliases_and_legacy_links_recover_only_the_public_identity() {
    for (raw, expected) in [
        ("  NeXus  ", "nexusmods"), ("source:nexus-mods", "nexusmods"),
        ("MOD_CAT", "modcat"), ("MintCat", "modcat"), ("Mod.IO", "Modio"),
        (" LOCAL ", "Local"), ("Workshop", "Workshop"),
    ] {
        assert_eq!(Identity::resolve("drg", raw, "0", "", "", "").source, expected);
    }
    let origin = Identity::resolve("drg", "legacy-unknown", "legacy-local:7", "", "",
        "https://files.nexus-cdn.com/mod.zip?key=secret#mintcat_domain=deeprockgalactic&mintcat_mod_id=7&mintcat_file_id=94");
    assert_eq!(origin.source, "nexusmods");
    assert_eq!(origin.name, "7");
    assert_eq!(origin.url, "https://www.nexusmods.com/deeprockgalactic/mods/7");
    assert_eq!(origin.file, Some(94));
    let stale = Identity::resolve("drg", "Local", "999999", "", "https://mod.io/g/drg/m/hud", "");
    assert_eq!(stale.source, "Modio");
    assert_eq!(stale.name, "hud");
    assert_eq!(stale.platform, 0);
}

#[test]
fn portable_selection_is_distinct_from_latest_even_with_equal_labels() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let snapshot = dir.path().join("portable.json");
    let live = dir.path().join("live.sqlite");
    let db = Connection::open(&live)?;
    db.execute_batch(&crate::library_db::schema())?;
    db.execute_batch(crate::download_receipt::CREATE_PINS)?;
    db.execute_batch(
        "INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG'),(2,'rc','RC');
         INSERT INTO users(username) VALUES('player');",
    )?;
    let content = json!({"library": {
        "profiles": [
            {"profileId":"a","gameId":"game:rogue-core","displayName":"A","name":"A","active":true,"description":""},
            {"profileId":"b","gameId":"game:rogue-core","displayName":"B","name":"B","active":false,"description":""}
        ],
        "groups": [{"groupId":"f","profileId":"a","name":"G","groupType":"custom","sortOrder":1,"expanded":false}],
        "mods": [{"modId":"m","gameId":"game:rogue-core","sourceId":"Nexus_Mods","remoteModId":"legacy-local:17",
                  "nameId":"47","displayName":"Mod","originalName":"Mod","tags":[],"approvalStatus":"",
                  "url":"nxm://deeprockgalacticroguecore/mods/47/files/77?key=private&expires=0",
                  "lastUpdateAtMs":0,"onlineUpdateAtMs":0,"onlineAvailable":true}],
        "versions": [
            {"modId":"m","versionId":"file:90","displayVersion":"2.1","current":true,"fileSize":90},
            {"modId":"m","versionId":"file:77","remoteFileId":"77","displayVersion":"2.1","current":false,
             "legacyLocation":live.to_string_lossy(),"fileSize":77}
        ],
        "profileMods": [
            {"profileId":"a","modId":"m","groupId":"f","sortOrder":1,"enabled":true,"syncToRoom":true,
             "versionSelectionKind":"pinned","selectedVersionId":"file:77"},
            {"profileId":"b","modId":"m","sortOrder":0,"enabled":true,
             "versionSelectionKind":"auto","selectedVersionId":"file:90"}
        ]
    }}).to_string();
    let manifest = json!({
        "ownerId":"mintcat.backup.portable","formatVersion":2,"ownerSchemaVersion":2,
        "credentialPolicy":"references-only-reauthenticate-on-import",
        "moduleVersions":{"mintcat.library":{"schemaVersion":10}},
        "contentSize":content.len(), "contentDigest":format!("sha256:{:x}", Sha256::digest(content.as_bytes()))
    });
    fs::write(&snapshot, json!({"manifest":manifest,"content":content}).to_string())?;
    let preview = import(&snapshot, &live, None)?;
    assert_eq!((preview.mods, preview.missing), (1, 0));
    import(&snapshot, &live, Some((&preview.fingerprint, false)))?;
    assert!(db.prepare(
        "SELECT 1 FROM mods m JOIN mod_downloads d USING(mod_id) JOIN mod_status s USING(mod_id)
         JOIN profile_mods p USING(mod_id) JOIN profile_mod_files f ON f.profile_mod_id=p.id
         JOIN profile_folders g ON g.id=p.parent_folder_id
         WHERE m.game_id=2 AND m.source_type='nexusmods' AND m.platform_id=47 AND m.name_id='47'
           AND m.url='https://www.nexusmods.com/deeprockgalacticroguecore/mods/47'
           AND d.download_url=m.url||'?tab=files&file_id=90' AND NOT s.is_local_not_found
           AND p.used_version='2.1' AND p.sync_to_room AND NOT g.is_expanded
           AND f.version='2.1' AND f.file_id='77' AND f.cache_path=''",
    )?.exists([])?);
    assert!(db.prepare("SELECT 1 FROM profile_mods p LEFT JOIN profile_mod_files f ON f.profile_mod_id=p.id
                        WHERE p.used_version='' AND f.file_id IS NULL")?.exists([])?);
    Ok(())
}
