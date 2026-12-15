use super::*;
use mintcat_runtime_artifacts::digest_reader;
use rusqlite::Connection;

// A resumed attempt takes ownership of the *same* part. Old attempts retain
// their event history, but no longer name a file which the new attempt owns.
pub(super) const MIGRATION: &str = r#"
CREATE TABLE transfer_attempts_new (
  attempt_id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES transfers(transfer_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  state TEXT NOT NULL,
  part_path TEXT UNIQUE,
  downloaded_bytes INTEGER NOT NULL,
  validator_kind TEXT,
  validator_value TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  pending_digest TEXT,
  UNIQUE(transfer_id, ordinal)
);
INSERT INTO transfer_attempts_new
  SELECT attempt_id, transfer_id, ordinal, state, part_path, downloaded_bytes,
         validator_kind, validator_value, created_at_ms, updated_at_ms, NULL
  FROM transfer_attempts;
DROP TABLE transfer_attempts;
ALTER TABLE transfer_attempts_new RENAME TO transfer_attempts;
CREATE INDEX transfer_attempts_transfer ON transfer_attempts(transfer_id, ordinal DESC);
"#;

#[derive(Debug)]
pub struct TransferPart {
    pub path: PathBuf,
    pub bytes: u64,
    pub reclaimable: bool,
}

pub fn retained_artifact_digests_in(
    connection: &Connection,
) -> Result<HashSet<String>, TransferError> {
    let mut statement = connection.prepare(
        "SELECT digest FROM transfer_artifact_references
         UNION SELECT pending_digest FROM transfer_attempts WHERE pending_digest IS NOT NULL
         UNION SELECT json_extract(t.artifact_json, '$.digest') FROM transfers t
           WHERE t.artifact_json IS NOT NULL AND EXISTS (
             SELECT 1 FROM transfer_consumers c WHERE c.transfer_id = t.transfer_id AND c.state = 'active')",
    )?;
    let digests = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(digests)
}

/// Invalidate the reusable completion index in the same write transaction as
/// the final reference check. Old progress and success events remain history.
pub fn invalidate_transfer_artifacts(
    transaction: &Transaction<'_>,
    digests: &HashSet<String>,
) -> Result<(), TransferError> {
    if digests.is_empty() {
        return Ok(());
    }
    if !retained_artifact_digests_in(transaction)?.is_disjoint(digests) {
        return Err(TransferError::AlreadyRunning);
    }
    let mut statement = transaction.prepare(
        "SELECT transfer_id, json_extract(artifact_json, '$.digest') FROM transfers
         WHERE state = 'succeeded' AND active_attempt_id IS NULL AND artifact_json IS NOT NULL",
    )?;
    let mut rows = statement.query([])?;
    let mut released = Vec::new();
    while let Some(row) = rows.next()? {
        if digests.contains(&row.get::<_, String>(1)?) {
            released.push(row.get::<_, String>(0)?);
        }
    }
    drop(rows);
    drop(statement);
    for transfer_id in released {
        transaction.execute(
            "UPDATE transfers SET artifact_json = NULL, state = 'queued' WHERE transfer_id = ?1",
            [&transfer_id],
        )?;
        append_event(
            transaction,
            &transfer_id,
            None,
            "artifact-released",
            TransferState::Queued,
            0,
            None,
        )?;
    }
    Ok(())
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

impl TransferManager {
    /// A stale or altered database row must not give cleanup permission to
    /// remove an arbitrary file. Never enumerate the contents of these roots.
    pub(super) fn part_bytes(&self, path: &Path) -> Result<Option<u64>, TransferError> {
        let Some(directory) = path.parent() else {
            return Ok(None);
        };
        let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
            return Ok(None);
        };
        if path.extension().and_then(|s| s.to_str()) != Some("part")
            || name.len() != 36
            || Uuid::parse_str(name).is_err()
        {
            return Ok(None);
        }
        if !self.artifacts.is_blob_directory(directory)? {
            let Ok(legacy) = fs::symlink_metadata(&self.legacy_staging) else {
                return Ok(None);
            };
            if !legacy.is_dir()
                || is_link(&legacy)
                || self.legacy_staging.canonicalize()? != directory
            {
                return Ok(None);
            }
        }
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        Ok(mintcat_runtime_kernel::is_private_file(path, &metadata)?.then_some(metadata.len()))
    }

    pub(super) fn latest_checkpoint(
        &self,
        connection: &Connection,
        transfer_id: &str,
    ) -> Result<Option<ResumeCheckpoint>, TransferError> {
        let mut statement = connection.prepare(
            "SELECT attempt_id, part_path, downloaded_bytes, state, validator_kind, validator_value
             FROM transfer_attempts WHERE transfer_id = ?1 AND part_path IS NOT NULL
               AND state IN ('ready', 'interrupted') AND ordinal > (
                   SELECT COALESCE(MAX(ordinal), 0) FROM transfer_attempts
                   WHERE transfer_id = ?1 AND state = 'succeeded')
             ORDER BY ordinal DESC",
        )?;
        let mut rows = statement.query([transfer_id])?;
        while let Some(row) = rows.next()? {
            let part_path = PathBuf::from(row.get::<_, String>(1)?);
            let Some(bytes) = self.part_bytes(&part_path)? else {
                continue;
            };
            let downloaded_bytes: u64 = row.get(2)?;
            if downloaded_bytes > self.config.max_bytes || downloaded_bytes > bytes {
                continue;
            }
            let validator = if row.get::<_, String>(3)? == "ready" {
                if bytes != downloaded_bytes {
                    continue;
                }
                None
            } else {
                let (Some(kind), Some(value)) = (
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ) else {
                    continue;
                };
                if downloaded_bytes == 0
                    || value.trim().is_empty()
                    || !matches!(kind.as_str(), "etag" | "last-modified")
                    || (kind == "etag" && value.trim_start().starts_with("W/"))
                {
                    continue;
                }
                Some(ResponseValidator { kind, value })
            };
            return Ok(Some(ResumeCheckpoint {
                attempt_id: row.get(0)?,
                part_path,
                downloaded_bytes,
                validator,
            }));
        }
        Ok(None)
    }

    pub(super) fn adopt_checkpoint(
        &self,
        transfer_id: &str,
        attempt: &mut ClaimedAttempt,
    ) -> Result<(), TransferError> {
        let checkpoint = attempt
            .checkpoint
            .take()
            .ok_or(TransferError::InvalidResume)?;
        let mut connection = self.database.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let path = checkpoint.part_path.to_string_lossy();
        if transaction.execute(
            "UPDATE transfer_attempts SET part_path = NULL, state = 'superseded'
             WHERE transfer_id = ?1 AND attempt_id = ?2 AND part_path = ?3 AND state IN ('ready', 'interrupted')",
            params![transfer_id, checkpoint.attempt_id, path],
        )? != 1 || transaction.execute(
            "UPDATE transfer_attempts SET part_path = ?3, downloaded_bytes = ?4, validator_kind = ?5, validator_value = ?6
             WHERE transfer_id = ?1 AND attempt_id = ?2 AND state = 'running'",
            params![transfer_id, attempt.attempt_id, path, checkpoint.downloaded_bytes,
                    checkpoint.validator.as_ref().map(|v| &v.kind), checkpoint.validator.as_ref().map(|v| &v.value)],
        )? != 1 {
            return Err(TransferError::InvalidResume);
        }
        if checkpoint.validator.is_none() {
            // Preserve the fact that no HTTP request is needed, even if shutdown
            // happens before the verifying event is emitted.
            transaction.execute(
                "UPDATE transfers SET state = 'verifying' WHERE transfer_id = ?1 AND active_attempt_id = ?2",
                params![transfer_id, attempt.attempt_id],
            )?;
        }
        transaction.commit()?;
        attempt.part_path = checkpoint.part_path;
        attempt.opened = true;
        Ok(())
    }

    pub fn part_usage(&self) -> Result<Vec<TransferPart>, TransferError> {
        let connection = self.database.connection()?;
        self.inspect_parts(&connection, None)
    }

    pub fn cleanup_parts(&self, paths: &HashSet<PathBuf>) -> Result<u64, TransferError> {
        self.cleanup_selected(None, Some(paths))
    }

    pub(super) fn remove_reclaimable_parts(&self, transfer_id: &str) {
        // A successful transfer stays successful if a scanner temporarily locks a part.
        let _ = self.cleanup_selected(Some(transfer_id), None);
    }

    fn inspect_parts(
        &self,
        connection: &Connection,
        only_transfer: Option<&str>,
    ) -> Result<Vec<TransferPart>, TransferError> {
        let mut statement = connection.prepare(
            "SELECT a.transfer_id, a.attempt_id, a.part_path, a.state, t.state,
                    t.active_attempt_id IS NOT NULL OR EXISTS (
                        SELECT 1 FROM transfer_consumers c WHERE c.transfer_id = t.transfer_id AND c.state = 'active')
             FROM transfer_attempts a JOIN transfers t USING(transfer_id)
             WHERE a.part_path IS NOT NULL AND a.transfer_id IN (
                 SELECT ?1 WHERE ?1 IS NOT NULL
                 UNION ALL SELECT transfer_id FROM transfers WHERE ?1 IS NULL)
             ORDER BY a.transfer_id, a.ordinal DESC",
        )?;
        let mut rows = statement.query([only_transfer])?;
        let mut parts = Vec::new();
        let mut last_transfer = String::new();
        let mut protected = None;
        while let Some(row) = rows.next()? {
            let path = PathBuf::from(row.get::<_, String>(2)?);
            let Some(bytes) = self.part_bytes(&path)? else {
                continue;
            };
            let state: String = row.get(3)?;
            let transfer_state = parse_state(&row.get::<_, String>(4)?)?;
            let reclaimable = if state == "running" {
                false
            } else if state == "superseded" || transfer_state == TransferState::Succeeded {
                true
            } else if row.get::<_, bool>(5)? {
                false
            } else if transfer_state == TransferState::Cancelled {
                true
            } else if matches!(
                transfer_state,
                TransferState::Queued | TransferState::Failed
            ) {
                let transfer_id: String = row.get(0)?;
                if last_transfer != transfer_id {
                    protected = self
                        .latest_checkpoint(connection, &transfer_id)?
                        .map(|cp| cp.attempt_id);
                    last_transfer = transfer_id;
                }
                matches!(
                    state.as_str(),
                    "failed" | "interrupted" | "ready" | "succeeded"
                ) && protected.as_ref() != Some(&row.get::<_, String>(1)?)
            } else {
                false
            };
            parts.push(TransferPart {
                path,
                bytes,
                reclaimable,
            });
        }
        Ok(parts)
    }

    fn cleanup_selected(
        &self,
        only_transfer: Option<&str>,
        paths: Option<&HashSet<PathBuf>>,
    ) -> Result<u64, TransferError> {
        let mut connection = self.database.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut released = 0u64;
        for part in self.inspect_parts(&transaction, only_transfer)? {
            if !part.reclaimable
                || paths.is_some_and(|selected| !selected.contains(&part.path))
                || self.part_bytes(&part.path)? != Some(part.bytes)
            {
                continue;
            }
            if fs::remove_file(&part.path).is_ok() {
                transaction.execute(
                    "UPDATE transfer_attempts SET part_path = NULL WHERE part_path = ?1",
                    [part.path.to_string_lossy()],
                )?;
                released = released.saturating_add(part.bytes);
            }
        }
        transaction.commit()?;
        Ok(released)
    }

    pub(super) fn recover_publications(&self) -> Result<(), TransferError> {
        let pending = {
            let connection = self.database.connection()?;
            let mut statement = connection.prepare(
                "SELECT t.transfer_id, a.attempt_id, a.pending_digest, a.downloaded_bytes, t.identity_json
                 FROM transfers t JOIN transfer_attempts a ON a.attempt_id = t.active_attempt_id
                   AND a.transfer_id = t.transfer_id
                 WHERE t.state = 'publishing' AND a.state = 'running' AND a.pending_digest IS NOT NULL",
            )?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u64>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (transfer_id, attempt_id, digest, size, identity) in pending {
            let identity: TransferIdentity = serde_json::from_str(&identity)?;
            if (identity.expected_size != 0 && identity.expected_size != size)
                || identity
                    .validation
                    .expected_sha256
                    .as_ref()
                    .is_some_and(|expected| expected != &digest)
            {
                continue;
            }
            let artifact = ArtifactRef {
                digest,
                size,
                verified: true,
                media_type: identity.validation.media_type,
            };
            // No network or new writes on startup. A missing/inaccessible volume leaves
            // the source eligible for the regular explicit resume path instead.
            let Ok(grant) = self.artifacts.grant_blob(&artifact) else {
                continue;
            };
            let Ok((actual, bytes)) = grant
                .open_read()
                .and_then(|mut file| digest_reader(&mut file))
            else {
                continue;
            };
            if actual == artifact.digest && bytes == size {
                self.mark_success(&transfer_id, &attempt_id, &artifact, size)?;
                self.remove_reclaimable_parts(&transfer_id);
            }
        }
        Ok(())
    }
}
