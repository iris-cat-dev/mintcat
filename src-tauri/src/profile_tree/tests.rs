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
        download_url: String::new(), file_size: 200, updated: 99, pin: None,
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
fn nexus_file_is_pinned_per_profile_without_storing_authorization() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    let nexus = |game, file_id| ImportItem::New(ImportMod {
        source: "nexusmods".into(), name_id: "17".into(), platform_id: 17,
        url: crate::library_import::nexus_url(game, 17, None).unwrap(),
        download_url: crate::library_import::nexus_url(game, 17, Some(99)).unwrap(),
        display_name: "HUD".into(), tags: vec![], approval: String::new(),
        version: "2".into(), versions: vec!["2".into(), "1".into()], file_size: 42, updated: 99,
        pin: Some(ImportPin {file_id, version: "1".into(), size: 35}),
    });
    assert!(change(&mut db, 1, |tree| tree.append(1, nexus("rc", 5))).is_err());
    let mut signed = nexus("drg", 5);
    if let ImportItem::New(item) = &mut signed {
        item.download_url.push_str("&key=secret");
    }
    assert!(change(&mut db, 1, |tree| tree.append(1, signed)).is_err());
    assert!(change(&mut db, 1, |tree| tree.append(1, nexus("drg", 5)))?);
    assert!(!change(&mut db, 1, |tree| tree.append(2, nexus("drg", 6)))?);
    db.execute("UPDATE profiles SET is_active=(id=2)", [])?;
    assert!(change(&mut db, 2, |tree| tree.append(3, nexus("drg", 7)))?);
    let rows = db.prepare(
        "SELECT p.profile_id, p.parent_folder_id, f.file_id, p.used_version, v.current_version
         FROM profile_mods p JOIN profile_mod_files f ON p.id=f.profile_mod_id
         JOIN mod_versions v ON v.mod_id=p.mod_id ORDER BY p.profile_id"
    )?.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?,
                             r.get::<_, String>(3)?, r.get::<_, String>(4)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(rows, [(1, 1, "5".into(), "1".into(), "2".into()),
                      (2, 3, "7".into(), "1".into(), "2".into())]);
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
fn group_moves_keep_hidden_siblings_pins_and_the_order_of_incoming_members() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("library.sqlite");
    let mut db = fixture(&path)?;
    db.execute_batch(
        "INSERT INTO profile_mod_files VALUES(10,'v2','61','hud-61-v2.zip',27);
         INSERT INTO profile_folders(id,profile_id,name,parent_folder_id,sort_order,is_expanded)
            VALUES(4,1,'Nested',2,1,0);
         INSERT INTO mods(mod_id,game_id,display_name,original_name,url,source_type)
            VALUES(4,1,'D','D','d','Local'),(5,1,'E','E','e','Local');
         INSERT INTO profile_mods(id,profile_id,mod_id,parent_folder_id,sort_order)
            VALUES(14,1,4,4,0),(15,1,5,4,1);",
    )?;
    // A search shows only D, C and A. C belongs to the destination already.
    change(&mut db, 1, |t| t.move_mods(&[14, 12, 10], Some(2)))?;
    drop(db);
    let mut db = crate::library_db::open_existing(&path)?;
    change(&mut db, 1, |t| {
        assert_eq!(t.children(Some(1))?, [Mod(2)]);
        assert_eq!(t.children(Some(4))?, [Mod(5)]);
        assert_eq!(t.children(Some(2))?, [Mod(4), Mod(1), Mod(3), Folder(4)]);
        t.move_mods(&[12, 10, 14], Some(2))?;
        assert_eq!(t.children(Some(2))?, [Mod(4), Mod(1), Mod(3), Folder(4)]);
        t.move_mods(&[10, 14], None)?;
        assert_eq!(t.children(None)?, [Mod(1), Mod(4), Folder(1), Folder(2)]);
        assert_eq!(t.children(Some(2))?, [Mod(3), Folder(4)]);
        Ok(())
    })?;
    assert!(db.prepare(
        "SELECT 1 FROM profile_mods m JOIN profile_mod_files p ON p.profile_mod_id=m.id
         WHERE m.id=10 AND mod_id=1 AND parent_folder_id IS NULL AND NOT is_enabled
         AND sync_to_room AND used_version='v2' AND p.file_id='61'",
    )?.exists([])?);
    assert!(db.prepare("SELECT 1 FROM profile_folders WHERE id=4 AND NOT is_expanded")?.exists([])?);
    assert!(!db.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Ok(())
}

#[test]
fn stale_batch_members_or_a_mid_move_error_roll_back_the_entire_selection() -> Result<()> {
    let mut db = fixture(":memory:".as_ref())?;
    for ids in [&[][..], &[10, 10], &[10, 13], &[10, 99]] {
        assert!(change(&mut db, 1, |t| t.move_mods(ids, Some(2))).is_err());
    }
    for folder in [3, 99] {
        assert!(change(&mut db, 1, |t| t.move_mods(&[10, 11], Some(folder))).is_err());
    }
    assert!(change(&mut db, 2, |t| t.move_mods(&[13], None)).is_err());
    db.execute_batch(
        "CREATE TRIGGER abort_second BEFORE UPDATE ON profile_mods WHEN OLD.id=11
            BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
    )?;
    assert!(change(&mut db, 1, |t| t.move_mods(&[10, 11], Some(2))).is_err());
    change(&mut db, 1, |t| {
        assert_eq!(t.children(Some(1))?, [Mod(1), Mod(2)]);
        assert_eq!(t.children(Some(2))?, [Mod(3)]);
        Ok(())
    })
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
