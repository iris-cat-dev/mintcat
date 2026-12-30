use super::*;
use Key::{Folder, Mod};
use Position::{After, Before, Inside};

fn fixture(path: &std::path::Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.execute_batch(&crate::library_db::schema())?;
    db.execute_batch(crate::download_receipt::CREATE_PINS)?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
         INSERT INTO games(id,name,display_name) VALUES(1,'drg','DRG');
         INSERT INTO users(id,username) VALUES(1,'u');
         INSERT INTO profiles(id,name,display_name,game_id,user_id,is_active)
            VALUES(1,'main','Main',1,1,1),(2,'other','Other',1,1,0);
         INSERT INTO mods(mod_id,game_id,display_name,original_name,url,source_type)
            VALUES(1,1,'A','A','a','Local'),(2,1,'B','B','b','Local'),(3,1,'C','C','c','Local');
         INSERT INTO profile_folders(id,profile_id,name,sort_order)
            VALUES(1,1,'One',0),(2,1,'Two',1),(3,2,'Other',0);
         INSERT INTO profile_mods(id,profile_id,mod_id,parent_folder_id,sort_order,is_enabled,sync_to_room,used_version)
            VALUES(10,1,1,1,0,0,1,'v2'),(11,1,2,1,1,1,0,''),(12,1,3,2,0,1,0,''),(13,2,1,3,0,1,0,'');"
    )?;
    Ok(db)
}

#[test]
fn failed_import_leaves_no_library_item_and_repeating_an_import_keeps_the_original_group() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    let local = || ImportItem::New(ImportMod {
        source: "Local".into(), name_id: "tools.pak".into(), platform_id: 0,
        url: "/tools.pak".into(), display_name: "tools".into(), tags: vec![],
        approval: String::new(), version: "-".into(), versions: vec![],
        download_url: String::new(), file_size: 200, updated: 99, selected_file: None,
    });
    db.execute_batch("CREATE TRIGGER deny BEFORE INSERT ON profile_mods BEGIN SELECT RAISE(ABORT,'full'); END;")?;
    assert!(change(&mut db, 1, |tree| tree.append(1, local())).is_err());
    assert!(!db.prepare("SELECT 1 FROM mods WHERE url='/tools.pak'")?.exists([])?);
    db.execute_batch("DROP TRIGGER deny")?;
    assert!(change(&mut db, 1, |tree| tree.append(1, local()))?);
    assert!(!change(&mut db, 1, |tree| tree.append(2, local()))?);
    assert!(db.prepare(
        "SELECT 1 FROM profile_mods p JOIN mod_downloads d USING(mod_id) JOIN mod_status s USING(mod_id)
         WHERE p.profile_id=1 AND p.parent_folder_id=1 AND p.sort_order=2 AND d.cache_path='/tools.pak'
         AND d.download_progress=100 AND s.last_update_date=99"
    )?.exists([])?);
    Ok(())
}

#[test]
fn nexus_file_links_pin_only_the_new_member_and_reject_other_games() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    let link = |domain: &str, file_id: u64| ImportItem::New(ImportMod {
        source: "nexusmods".into(), name_id: format!("{domain}-42"), platform_id: 42,
        url: format!("https://www.nexusmods.com/{domain}/mods/42"), display_name: "HUD".into(),
        tags: vec![], approval: String::new(), version: "2".into(), versions: vec![],
        download_url: format!("https://www.nexusmods.com/{domain}/mods/42?tab=files&file_id=210"),
        file_size: 230, updated: 99,
        selected_file: Some(SelectedFile { file_id, version: "1".into(), size: 150 }),
    });
    assert!(change(&mut db, 1, |t| t.append(1, link("deeprockgalacticroguecore", 11))).is_err());
    assert!(change(&mut db, 1, |t| t.append(1, link("deeprockgalactic", 11)))?);
    assert!(!change(&mut db, 1, |t| t.append(2, link("deeprockgalactic", 12)))?);
    assert!(db.prepare(
        "SELECT 1 FROM profile_mods p JOIN profile_mod_files f ON f.profile_mod_id=p.id
         JOIN mod_versions v ON p.mod_id=v.mod_id WHERE p.parent_folder_id=1 AND p.used_version='1'
         AND f.file_id='11' AND f.cache_path='' AND v.current_version='2'"
    )?.exists([])?);
    Ok(())
}

#[test]
fn repeated_drops_preserve_membership_ids_flags_and_hidden_siblings_after_reopen() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("library.sqlite");
    let mut db = fixture(&path)?;
    change(&mut db, 1, |t| t.move_node(Mod(2), Folder(1), Inside))?;
    change(&mut db, 1, |t| t.move_node(Mod(1), Folder(1), Inside))?;
    change(&mut db, 1, |t| t.move_node(Mod(1), Mod(3), After))?;
    change(&mut db, 1, |t| t.move_node(Folder(1), Folder(2), Inside))?;
    drop(db);
    let mut db = crate::library_db::open_existing(&path)?;
    change(&mut db, 1, |t| {
        assert_eq!(t.children(None)?, [Folder(2)]);
        assert_eq!(t.children(Some(2))?, [Folder(1), Mod(3), Mod(1)]);
        assert_eq!(t.children(Some(1))?, [Mod(2)]);
        Ok(())
    })?;
    let kept: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM profile_mods WHERE id=10 AND mod_id=1
        AND parent_folder_id=2 AND NOT is_enabled AND sync_to_room AND used_version='v2')",
        [],
        |r| r.get(0),
    )?;
    assert!(kept);
    assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Ok(())
}

#[test]
fn invalid_destinations_and_mid_move_write_errors_cannot_detach_a_mod() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    change(&mut db, 1, |t| t.move_node(Folder(1), Folder(2), Inside))?;
    for (profile, src, dest) in [
        (1, Folder(2), Folder(1)),
        (1, Mod(1), Folder(3)),
        (1, Mod(1), Folder(88)),
        (2, Mod(1), Folder(3)),
    ] {
        assert!(change(&mut db, profile, |t| t.move_node(src, dest, Inside)).is_err());
    }
    db.execute_batch(
        "CREATE TRIGGER abort_move BEFORE UPDATE ON profile_mods WHEN OLD.id=10
                      BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
    )?;
    assert!(change(&mut db, 1, |t| t.move_node(Mod(1), Mod(3), Before)).is_err());
    assert!(change(&mut db, 1, |t| t.delete_group(2)).is_err());
    change(&mut db, 1, |t| {
        assert_eq!(t.children(Some(1))?, [Mod(1), Mod(2)]);
        assert_eq!(t.children(Some(2))?, [Folder(1), Mod(3)]);
        Ok(())
    })?;
    let position: i64 =
        db.query_row("SELECT sort_order FROM profile_mods WHERE id=11", [], |r| {
            r.get(0)
        })?;
    assert_eq!(position, 1);
    Ok(())
}

#[test]
fn a_stale_or_partial_sort_rolls_back_all_groups() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    let mut groups = vec![
        GroupOrder {
            parent_folder_id: None,
            before: vec![Folder(1), Folder(2)],
            after: vec![Folder(2), Folder(1)],
        },
        GroupOrder {
            parent_folder_id: Some(1),
            before: vec![Mod(1), Mod(2)],
            after: vec![Mod(1), Mod(1)],
        },
    ];
    assert!(change(&mut db, 1, |t| t.sort(&groups)).is_err());
    groups[1].after = vec![Mod(2), Mod(1)];
    change(&mut db, 1, |t| t.move_node(Mod(3), Folder(1), Inside))?;
    assert!(change(&mut db, 1, |t| t.sort(&groups)).is_err());
    change(&mut db, 1, |t| {
        assert_eq!(t.children(None)?, [Folder(1), Folder(2)]);
        assert_eq!(t.children(Some(1))?, [Mod(3), Mod(1), Mod(2)]);
        t.sort(&groups[..1])?;
        assert_eq!(t.children(None)?, [Folder(2), Folder(1)]);
        Ok(())
    })
}

#[test]
fn copying_after_reparenting_preserves_ancestry_and_never_mutates_an_existing_profile() -> Result<()>
{
    let mut db = fixture(":memory:".as_ref())?;
    db.execute(
        "INSERT INTO profile_mod_files VALUES(10,'v2','61','hud-61-v2.zip',27)",
        [],
    )?;
    change(&mut db, 1, |t| t.move_node(Folder(1), Folder(2), Inside))?;
    assert!(copy_profile(&mut db, 1, "other").is_err());
    copy_profile(&mut db, 1, "copy")?;
    change(&mut db, 1, |t| t.delete_group(1))?;
    let names: (String, String, String) = db.query_row(
        "SELECT p.name,f.name,parent.name FROM profiles p JOIN profile_mods m ON p.id=m.profile_id
         JOIN profile_folders f ON m.parent_folder_id=f.id AND f.profile_id=p.id
         JOIN profile_folders parent ON f.parent_folder_id=parent.id AND parent.profile_id=p.id
         JOIN profile_mod_files a ON a.profile_mod_id=m.id AND a.version=m.used_version
         WHERE m.mod_id=1 AND m.used_version='v2' AND sync_to_room AND NOT is_enabled
           AND a.file_id='61' AND a.cache_path='hud-61-v2.zip'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    assert_eq!(names, ("copy".into(), "One".into(), "Two".into()));
    let other: i64 = db.query_row(
        "SELECT count(*) FROM profile_mods WHERE profile_id=2",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(other, 1);
    Ok(())
}
