use super::*;
use mintcat_runtime_kernel::physical_volume;
use std::collections::BTreeMap;

#[derive(Default)]
pub struct BlobInventory {
    pub locations: Vec<BlobLocation>,
    pub unavailable: Vec<PathBuf>,
}

pub struct BlobLocation {
    pub directory: PathBuf,
    pub volume: String,
    pub blobs: BTreeMap<String, u64>,
    pub leased: HashSet<String>,
}

impl BlobInventory {
    /// Bytes released at the old locations, and peak additional bytes on the target.
    /// A retry after publication but before unlinking needs no second copy.
    pub fn migration_size(&self, target: &Path) -> (u64, u64) {
        let mut seen = HashSet::new();
        if let Some(current) = self.locations.iter().find(|l| l.directory == target) {
            seen.extend(current.blobs.keys());
        }
        let (mut moved, mut required) = (0, 0);
        for location in self.locations.iter().filter(|l| l.directory != target) {
            for (digest, bytes) in &location.blobs {
                if !location.leased.contains(digest) {
                    moved += bytes;
                    if seen.insert(digest) {
                        required += bytes;
                    }
                }
            }
        }
        (moved, required)
    }
}

// Even inside a cache, a hard link can belong to somebody else. On Windows
// clearing the read-only bit for removal would change every name of the file.
pub(super) fn private_file(path: &Path) -> io::Result<Option<u64>> {
    let metadata = fs::symlink_metadata(path)?;
    Ok(mintcat_runtime_kernel::is_private_file(path, &metadata)?.then_some(metadata.len()))
}

fn verify_blob(path: &Path, digest: &str, bytes: u64) -> Result<(), ArtifactError> {
    if private_file(path)? != Some(bytes) || format_digest(hash_file(path)?) != digest {
        return Err(ArtifactError::UnverifiedArtifact(digest.to_owned()));
    }
    Ok(())
}

impl ArtifactStore {
    fn managed_directory(&self, path: &Path) -> Result<String, ArtifactError> {
        let invalid = || ArtifactError::InvalidCacheDirectory(path.to_owned());
        if !path.is_absolute() || !usable_directory(path)? {
            return Err(invalid());
        }
        let canonical = dunce::canonicalize(path)?;
        if path == self.default_blobs {
            if canonical != self.default_blobs_canonical {
                return Err(invalid());
            }
        } else if canonical != path
            || !path
                .file_name()
                .and_then(|p| p.to_str())
                .is_some_and(|name| name.starts_with("MintCat-cache-"))
        {
            return Err(invalid());
        }
        physical_volume(&canonical).ok_or_else(invalid)
    }

    fn scan_location(&self, directory: &Path) -> Result<BlobLocation, ArtifactError> {
        let volume = self.managed_directory(directory)?;
        let mut blobs = BTreeMap::new();
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let digest = format!("sha256:{}", entry.file_name().to_string_lossy());
            if digest_hex(&digest).is_err() {
                continue;
            }
            if let Some(bytes) = private_file(&entry.path())? {
                blobs.insert(digest, bytes);
            }
        }
        let leases = self
            .leases
            .lock()
            .expect("artifact lease registry poisoned");
        let leased = leases
            .keys()
            .filter_map(|key| key.strip_prefix("blob:"))
            .filter(|digest| blobs.contains_key(*digest))
            .map(str::to_owned)
            .collect();
        Ok(BlobLocation {
            directory: directory.to_owned(),
            volume,
            blobs,
            leased,
        })
    }

    pub fn blob_inventory(&self) -> BlobInventory {
        let mut inventory = BlobInventory::default();
        let mut seen = HashSet::new();
        for directory in self.blob_locations() {
            if !seen.insert(directory.clone()) {
                continue;
            }
            match self.scan_location(&directory) {
                Ok(location) => inventory.locations.push(location),
                Err(_) => inventory.unavailable.push(directory),
            }
        }
        inventory
    }

    /// Only digests from the invalidated, server-side selection are eligible.
    /// grant_blob pins the digest under the same lease lock before resolving it.
    pub fn collect_selected_blobs(
        &self,
        inventory: &BlobInventory,
        selected: &HashSet<String>,
        retained: &HashSet<String>,
        volume: Option<&str>,
    ) -> Result<(u64, GarbageCollectionReport), ArtifactError> {
        let directories = self
            .blob_directories
            .read()
            .expect("blob directories poisoned");
        let leases = self
            .leases
            .lock()
            .expect("artifact lease registry poisoned");
        let mut report = GarbageCollectionReport::default();
        let mut removed_bytes = 0;
        // Only the legacy updates.gc command owns signed module lifecycle cleanup.
        if volume.is_none() {
            collect_modules(&self.modules, retained, &leases, &mut report)?;
        }
        for location in &inventory.locations {
            if volume.is_some_and(|v| v != location.volume) {
                continue;
            }
            let root = &location.directory;
            if !directories
                .locations(&self.default_blobs)
                .any(|d| d == root)
                || self.managed_directory(root)? != location.volume
            {
                return Err(ArtifactError::InvalidCacheDirectory(root.clone()));
            }
            for (digest, bytes) in &location.blobs {
                if volume.is_some() && !selected.contains(digest) {
                    continue;
                }
                let key = format!("blob:{digest}");
                if retained.contains(digest) {
                    report.retained.push(key);
                } else if leases.contains_key(&key) {
                    report.leased.push(key);
                } else if selected.contains(digest) {
                    let path = root.join(digest_hex(digest)?);
                    verify_blob(&path, digest, *bytes)?;
                    remove_staged_blob(&path)?;
                    removed_bytes += bytes;
                    report.removed.push(key);
                }
            }
        }
        report.removed.sort();
        report.leased.sort();
        report.retained.sort();
        Ok((removed_bytes, report))
    }

    /// Locations are persisted by set_blob_directory before this operation starts.
    /// Lookup prefers the destination: atomic publication switches each digest, and
    /// a crash before removing its old copy only leaves a verified duplicate.
    pub fn migrate_blobs(
        &self,
        inventory: &BlobInventory,
        expected_target: &Path,
    ) -> Result<u64, ArtifactError> {
        let directories = self
            .blob_directories
            .read()
            .expect("blob directories poisoned");
        let target = directories.writable(&self.default_blobs)?;
        let target_volume = self.managed_directory(target)?;
        if target != expected_target
            || !inventory
                .locations
                .iter()
                .any(|l| l.directory == target && l.volume == target_volume)
        {
            return Err(ArtifactError::InvalidCacheDirectory(target.to_owned()));
        }
        let mut moved = 0;
        for location in inventory.locations.iter().filter(|l| l.directory != target) {
            let root = &location.directory;
            if !directories
                .locations(&self.default_blobs)
                .any(|d| d == root)
                || self.managed_directory(root)? != location.volume
            {
                return Err(ArtifactError::InvalidCacheDirectory(root.clone()));
            }
            for (digest, bytes) in &location.blobs {
                let key = format!("blob:{digest}");
                if location.leased.contains(digest)
                    || self
                        .leases
                        .lock()
                        .expect("artifact lease registry poisoned")
                        .contains_key(&key)
                {
                    continue;
                }
                let name = digest_hex(digest)?;
                let source = root.join(name);
                let destination = target.join(name);
                if private_file(&source)? != Some(*bytes) {
                    return Err(ArtifactError::UnverifiedArtifact(digest.clone()));
                }
                let before = fs::symlink_metadata(&source)?.modified()?;
                match fs::symlink_metadata(&destination) {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        let expected = ArtifactRef {
                            digest: digest.clone(),
                            size: *bytes,
                            verified: true,
                            media_type: None,
                        };
                        Self::publish_reader_in(
                            target,
                            &mut File::open(&source)?,
                            None,
                            Some(&expected),
                        )?;
                    }
                    Err(error) => return Err(error.into()),
                    Ok(_) => verify_blob(&source, digest, *bytes)?,
                }
                verify_blob(&destination, digest, *bytes)?;
                if private_file(&source)? != Some(*bytes)
                    || fs::symlink_metadata(&source)?.modified()? != before
                    || self.managed_directory(root)? != location.volume
                {
                    return Err(ArtifactError::UnverifiedArtifact(digest.clone()));
                }
                // A grant issued while copying may still refer to the old path.
                let leases = self
                    .leases
                    .lock()
                    .expect("artifact lease registry poisoned");
                if leases.contains_key(&key) {
                    continue;
                }
                if self.managed_directory(target)? != target_volume
                    || private_file(&destination)? != Some(*bytes)
                {
                    return Err(ArtifactError::UnverifiedArtifact(digest.clone()));
                }
                remove_staged_blob(&source)?;
                moved += bytes;
            }
        }
        Ok(moved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mintcat_runtime_kernel::RuntimePaths;

    fn store(root: &Path) -> ArtifactStore {
        let layout = RuntimePaths::new(root.join("data"))
            .unwrap()
            .initialize(RuntimeEnvironment::Test)
            .unwrap();
        ArtifactStore::from_layout(
            &layout,
            RuntimeEnvironment::Test,
            "test",
            "1",
            TrustStore::default(),
        )
        .unwrap()
    }

    #[test]
    fn desktop_cache_remains_writable_after_cleanup_and_restart() {
        let sandbox = tempfile::tempdir().unwrap();
        let open = || {
            let store = store(sandbox.path());
            store.blob_directories.write().unwrap()
                .enable_desktop_policy(&store.root, &store.default_blobs);
            store
        };
        let store = store(sandbox.path());
        let cache = store.set_blob_directory(Some(sandbox.path())).unwrap();
        let old = store.publish_blob_reader(&mut &b"old"[..], None).unwrap();
        let inventory = store.blob_inventory();
        let volume = &inventory.locations.iter().find(|l| l.directory == cache).unwrap().volume;
        store.collect_selected_blobs(&inventory, &HashSet::from([old.digest.clone()]),
            &HashSet::new(), Some(volume)).unwrap();
        assert!(!cache.join(digest_hex(&old.digest).unwrap()).exists());
        let reopened = open();
        assert_eq!(reopened.worker_root(sandbox.path()).unwrap(), cache);
        let new = reopened.publish_blob_reader(&mut &b"replacement"[..], None).unwrap();
        assert_eq!(reopened.grant_blob(&new).unwrap().path.parent(), Some(cache.as_path()));
    }

    #[test]
    fn selected_cleanup_rechecks_the_volume_leases_and_content() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = store(sandbox.path());
        let blob = store
            .publish_blob_reader(&mut &b"payload"[..], None)
            .unwrap();
        let inventory = store.blob_inventory();
        let selected = HashSet::from([blob.digest.clone()]);
        let volume = &inventory.locations[0].volume;
        let collect = |volume: &str| {
            store.collect_selected_blobs(&inventory, &selected, &HashSet::new(), Some(volume))
        };
        assert_eq!(collect("another volume").unwrap().0, 0);
        let grant = store.grant_blob(&blob).unwrap();
        assert_eq!(collect(volume).unwrap().0, 0);
        let path = grant.path.clone();
        drop(grant);
        assert_eq!(
            store
                .collect_selected_blobs(&inventory, &selected, &selected, Some(volume))
                .unwrap()
                .0,
            0
        );
        remove_staged_blob(&path).unwrap();
        fs::write(&path, b"changed").unwrap();
        assert!(matches!(
            collect(volume),
            Err(ArtifactError::UnverifiedArtifact(_))
        ));
        assert_eq!(fs::read(&path).unwrap(), b"changed");
    }

    #[test]
    fn migration_reuses_a_verified_duplicate_but_preserves_sources_on_conflict_or_lease() {
        let sandbox = tempfile::tempdir().unwrap();
        let cache = sandbox.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let store = store(sandbox.path());
        let blob = store
            .publish_blob_reader(&mut &b"recover"[..], None)
            .unwrap();
        let grant = store.grant_blob(&blob).unwrap();
        let source = grant.path.clone();
        let target = store.set_blob_directory(Some(&cache)).unwrap();
        let path = target.join(digest_hex(&blob.digest).unwrap());
        assert_eq!(
            store
                .migrate_blobs(&store.blob_inventory(), &target)
                .unwrap(),
            0
        );
        drop(grant);
        assert_eq!(store.blob_inventory().migration_size(&target), (7, 7));
        assert!(store
            .migrate_blobs(&store.blob_inventory(), &cache)
            .is_err());
        fs::write(&path, b"corrupt").unwrap();
        assert!(store
            .migrate_blobs(&store.blob_inventory(), &target)
            .is_err());
        assert_eq!(fs::read(&source).unwrap(), b"recover");
        fs::write(&path, b"recover").unwrap();
        assert_eq!(store.blob_inventory().migration_size(&target), (7, 0));
        assert_eq!(
            store
                .migrate_blobs(&store.blob_inventory(), &target)
                .unwrap(),
            7
        );
        assert!(!source.exists());
        assert_eq!(store.grant_blob(&blob).unwrap().path, path);
        assert_eq!(
            store
                .migrate_blobs(&store.blob_inventory(), &target)
                .unwrap(),
            0
        );
    }

    #[test]
    fn migration_copies_only_managed_blobs_and_never_follows_external_links() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = store(sandbox.path());
        let blob = store
            .publish_blob_reader(&mut &b"original"[..], None)
            .unwrap();
        let source = store.grant_blob(&blob).unwrap().path.clone();
        let external = sandbox.path().join("export");
        fs::write(&external, b"external").unwrap();
        let linked = store.default_blobs.join("a".repeat(64));
        fs::hard_link(&external, &linked).unwrap();
        let target = store.set_blob_directory(Some(sandbox.path())).unwrap();
        let inventory = store.blob_inventory();
        assert_eq!(inventory.migration_size(&target), (8, 8));
        assert_eq!(store.migrate_blobs(&inventory, &target).unwrap(), 8);
        assert!(!source.exists());
        assert_eq!(
            fs::read(store.grant_blob(&blob).unwrap().path.clone()).unwrap(),
            b"original"
        );
        assert!(linked.exists());
        assert_eq!(fs::read(&external).unwrap(), b"external");
    }
}
