use std::{collections::BTreeMap, path::{Path, PathBuf}};

use mintcat_sdk::{ArtifactRef, ModRef, ModSummary};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use crate::{store::OwnerStore, LibraryAuthorization, LibraryError, CONTENT_WRITE_PERMISSION, METADATA_WRITE_PERMISSION, READ_PERMISSION};
use crate::library_api::{authorize_profile, bump_content_revision, ensure_content_available, ensure_revision, hash_json, insert_application_event, load_profile, now_ms, record_mutation, replay_mutation};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAddRequest {
    pub profile_id: String,
    pub reference: ModRef,
    pub expected_content_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_dependencies: Option<bool>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAddTarget {
    pub profile_id: String,
    pub game_id: String,
    pub incarnation_id: String,
    pub content_revision: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAddVersion {
    pub version_id: String,
    pub remote_file_id: Option<String>,
    pub file_size: u64,
    #[serde(default)]
    pub display_version: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAddMetadata {
    pub display_name: String,
    pub profile_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo_url: Option<String>,
    pub tags: Vec<String>,
    #[serde(default)]
    pub approval_status: String,
    #[serde(default)]
    pub online_update_at_ms: i64,
    pub versions: Vec<SourceAddVersion>,
    pub selected_version_id: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteModMetadataUpdate {
    pub mod_id: String,
    pub profile_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo_url: Option<String>,
    pub tags: Option<Vec<String>>,
    pub approval_status: Option<String>,
    pub online_update_at_ms: Option<i64>,
    pub online_available: bool,
    pub versions: Vec<SourceAddVersion>,
    pub current_version_id: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAddResult {
    pub operation_id: String,
    pub profile_id: String,
    pub profile_mod_id: String,
    pub mod_id: String,
    pub content_revision: u64,
    pub changed: bool,
    /// Older, journaled job results cannot attest that a row was inserted.
    #[serde(default)]
    pub profile_mod_created: bool,
}

impl OwnerStore {
    pub fn source_add_result(&self, authorization:&LibraryAuthorization, idempotency_key:&str, request:&SourceAddRequest, local:bool)->Result<Option<SourceAddResult>,LibraryError> {
        authorization.require(CONTENT_WRITE_PERMISSION)?;
        let inputs_hash=hash_json(&serde_json::to_value(request)?)?;
        let mut connection=self.connection()?;
        let transaction=connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let result=replay_mutation(&transaction,authorization,if local {"mods.importLocal"} else {"mods.add"},idempotency_key,&inputs_hash)?;
        transaction.commit()?;
        Ok(result)
    }

    pub fn source_add_target(&self, authorization: &LibraryAuthorization, request: &SourceAddRequest) -> Result<SourceAddTarget, LibraryError> {
        authorization.require(CONTENT_WRITE_PERMISSION)?;
        validate_request(request)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let profile = load_profile(&transaction, &request.profile_id)?;
        authorize_profile(authorization, &profile)?;
        ensure_revision(request.expected_content_revision, profile.content_revision)?;
        ensure_content_available(&transaction, &request.profile_id)?;
        Ok(SourceAddTarget { profile_id: profile.profile_id, game_id: profile.game_id, incarnation_id: profile.incarnation_id, content_revision: profile.content_revision })
    }

    pub(crate) fn local_sources(
        &self,
        authorization: &LibraryAuthorization,
        profile_id: &str,
        expected_content_revision: u64,
    ) -> Result<BTreeMap<String, PathBuf>, LibraryError> {
        authorization.require(READ_PERMISSION)?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let profile = load_profile(&transaction, profile_id)?;
        authorize_profile(authorization, &profile)?;
        ensure_revision(expected_content_revision, profile.content_revision)?;
        let sources = {
            let mut statement = transaction.prepare(
                "SELECT s.profile_mod_id, s.path
                 FROM library_local_sources s JOIN library_profile_mods pm USING(profile_mod_id)
                 WHERE pm.profile_id = ?1 AND pm.enabled = 1",
            )?;
            let rows = statement.query_map([profile_id], |row| {
                Ok((row.get(0)?, PathBuf::from(row.get::<_, String>(1)?)))
            })?;
            rows.collect::<Result<_, _>>()?
        };
        transaction.commit()?;
        Ok(sources)
    }

    pub fn commit_source_add(&self, authorization: &LibraryAuthorization, idempotency_key: &str, request: &SourceAddRequest, target: &SourceAddTarget, metadata: &SourceAddMetadata) -> Result<SourceAddResult, LibraryError> {
        if request.reference.source_id == "local" { return Err(LibraryError::InvalidRecord("local addition requires a verified input grant".into())); }
        self.commit_source_add_inner(authorization, idempotency_key, request, target, metadata, None)
    }

    // The native facade authenticates the grant and constructs this ArtifactRef
    // from verified bytes, never from the caller's metadata.
    pub fn commit_local_source_add(&self, authorization: &LibraryAuthorization, idempotency_key: &str, request: &SourceAddRequest, target: &SourceAddTarget, metadata: &SourceAddMetadata, artifact: &ArtifactRef, source_path: &Path, owner_generation: &str) -> Result<SourceAddResult, LibraryError> {
        if !artifact.verified || owner_generation.trim().is_empty() || request.reference.source_id != "local" || request.reference.remote_mod_id != artifact.digest {
            return Err(LibraryError::InvalidRecord("local source identity must equal its verified snapshot digest".into()));
        }
        let path = source_path.to_str().filter(|_| source_path.is_absolute())
            .ok_or_else(|| LibraryError::InvalidRecord("local import requires an absolute UTF-8 source path".into()))?;
        self.commit_source_add_inner(authorization, idempotency_key, request, target, metadata, Some((artifact, path, owner_generation)))
    }

    fn commit_source_add_inner(&self, authorization: &LibraryAuthorization, idempotency_key: &str, request: &SourceAddRequest, target: &SourceAddTarget, metadata: &SourceAddMetadata, local: Option<(&ArtifactRef, &str, &str)>) -> Result<SourceAddResult, LibraryError> {
        authorization.require(CONTENT_WRITE_PERMISSION)?;
        validate_request(request)?;
        if metadata.display_name.trim().is_empty() || metadata.display_name.len() > 512 {
            return Err(LibraryError::InvalidRecord("source display name is invalid".into()));
        }
        let artifact = local.map(|(artifact, _, _)| artifact);
        let scope = if artifact.is_some() { "mods.importLocal" } else { "mods.add" };
        let inputs_hash = hash_json(&serde_json::to_value(request)?)?;
        let now = now_ms()?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(result) = replay_mutation(&transaction, authorization, scope, idempotency_key, &inputs_hash)? {
            transaction.commit()?;
            return Ok(result);
        }
        let profile = load_profile(&transaction, &request.profile_id)?;
        authorize_profile(authorization, &profile)?;
        if target.profile_id != profile.profile_id || target.game_id != profile.game_id || target.incarnation_id != profile.incarnation_id {
            return Err(LibraryError::InvalidRecord("source addition target incarnation or game changed".into()));
        }
        ensure_revision(request.expected_content_revision, profile.content_revision)?;
        ensure_revision(target.content_revision, profile.content_revision)?;
        ensure_content_available(&transaction, &request.profile_id)?;
        let reference = &request.reference;
        if let Some(group_id) = request.group_id.as_deref() {
            let group_exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM library_groups WHERE group_id = ?1 AND profile_id = ?2)",
                params![group_id, profile.profile_id],
                |row| row.get(0),
            )?;
            if !group_exists {
                return Err(LibraryError::NotFound(group_id.to_owned()));
            }
        }
        let existing = transaction.query_row("SELECT mod_id, game_id FROM library_mods WHERE source_id=?1 AND remote_game_key=?2 AND remote_mod_id=?3", params![reference.source_id, reference.remote_game_key, reference.remote_mod_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))).optional()?;
        let approval_status = metadata.approval_status.trim();
        let logo_url = metadata.logo_url.as_deref().map(str::trim)
            .filter(|url| artifact.is_none() && !url.is_empty());
        let mod_id = if let Some((id, game_id)) = existing {
            if game_id != profile.game_id { return Err(LibraryError::InvalidRecord("source identity belongs to another game".into())); }
            if artifact.is_none() {
                transaction.execute(
                    "UPDATE library_mods
                     SET url = CASE WHEN ?2 <> '' THEN ?2 ELSE url END,
                         logo_url = COALESCE(?7, logo_url),
                         tags_json = ?3,
                         approval_status = ?4,
                         online_update_at_ms = CASE WHEN ?5 > 0 THEN ?5 ELSE online_update_at_ms END,
                         online_available = 1,
                         local_missing = 0,
                         updated_at_ms = ?6
                     WHERE mod_id = ?1",
                    params![
                        id,
                        metadata.profile_url.as_deref().unwrap_or(""),
                        serde_json::to_string(&metadata.tags)?,
                        approval_status,
                        metadata.online_update_at_ms.max(0),
                        now,
                        logo_url
                    ],
                )?;
            }
            id
        } else {
            let id = Uuid::new_v4().to_string();
            transaction.execute(
                "INSERT INTO library_mods(
                    mod_id,game_id,source_id,remote_game_key,remote_mod_id,name_id,display_name,
                    original_name,url,tags_json,approval_status,last_update_at_ms,online_update_at_ms,
                    online_available,local_missing,created_at_ms,updated_at_ms,revision,incarnation_id,logo_url
                 ) VALUES(?1,?2,?3,?4,?5,?5,?6,?6,?7,?8,?9,0,?10,?11,0,?12,?12,1,?13,?14)",
                params![
                    id, profile.game_id, reference.source_id, reference.remote_game_key,
                    reference.remote_mod_id, metadata.display_name.trim(),
                    metadata.profile_url.as_deref().unwrap_or(""), serde_json::to_string(&metadata.tags)?,
                    approval_status, metadata.online_update_at_ms.max(0), artifact.is_none(), now,
                    Uuid::new_v4().to_string(), logo_url
                ],
            )?;
            id
        };
        let mut version_ids = std::collections::HashSet::new();
        for version in &metadata.versions {
            if version.version_id.trim().is_empty() || !version_ids.insert(&version.version_id) { return Err(LibraryError::InvalidRecord("source returned invalid or duplicate versions".into())); }
        }
        if metadata.selected_version_id.as_ref().is_some_and(|id| !version_ids.contains(id)) { return Err(LibraryError::InvalidRecord("selected source version is absent".into())); }
        let current_version_id = metadata
            .selected_version_id
            .as_deref()
            .or_else(|| metadata.versions.last().map(|version| version.version_id.as_str()));
        if current_version_id.is_some() {
            transaction.execute(
                "UPDATE library_mod_versions SET current = 0 WHERE mod_id = ?1 AND current = 1",
                params![mod_id],
            )?;
        }
        for version in &metadata.versions {
            let is_current = current_version_id.is_some_and(|current| current == version.version_id);
            transaction.execute(
                "INSERT INTO library_mod_versions(mod_id,version_id,remote_file_id,file_size,availability,current,created_at_ms,updated_at_ms,display_version)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8)
                 ON CONFLICT(mod_id,version_id) DO UPDATE SET
                   remote_file_id = COALESCE(excluded.remote_file_id, library_mod_versions.remote_file_id),
                   file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE library_mod_versions.file_size END,
                   current = excluded.current,
                   updated_at_ms = excluded.updated_at_ms,
                   display_version = CASE WHEN excluded.display_version <> '' THEN excluded.display_version ELSE library_mod_versions.display_version END",
                params![
                    mod_id,
                    version.version_id,
                    version.remote_file_id,
                    version.file_size,
                    if version.remote_file_id.is_some() { "remote" } else { "metadata-only" },
                    is_current,
                    now,
                    version.display_version.trim()
                ],
            )?;
        }
        let existing_profile_mod = transaction.query_row("SELECT profile_mod_id FROM library_profile_mods WHERE profile_id=?1 AND mod_id=?2",params![profile.profile_id,mod_id],|row|row.get::<_,String>(0)).optional()?;
        let new_profile_mod = existing_profile_mod.is_none();
        let profile_mod_id = existing_profile_mod.unwrap_or_else(|| Uuid::new_v4().to_string());
        let binding_changed = if let Some(artifact) = artifact {
            !transaction.query_row("SELECT EXISTS(SELECT 1 FROM library_profile_content_bindings b JOIN library_profile_mods p ON p.profile_mod_id=b.profile_mod_id WHERE b.profile_mod_id=?1 AND b.artifact_digest=?2 AND b.version_id IS ?3 AND p.used_version IS ?3)",params![profile_mod_id,artifact.digest,metadata.selected_version_id],|row|row.get::<_,bool>(0))?
        } else { false };
        if new_profile_mod {
            transaction.execute("INSERT INTO library_profile_mods(profile_mod_id,profile_id,mod_id,group_id,incarnation_id,sort_order,enabled,created_at_ms,updated_at_ms,version_selection_kind,selected_version_id) VALUES(?1,?2,?3,?4,?5,(SELECT COALESCE(MAX(sort_order)+1,0) FROM library_profile_mods WHERE profile_id=?2 AND group_id IS ?4),1,?6,?6,?7,?8)",params![profile_mod_id,profile.profile_id,mod_id,request.group_id,Uuid::new_v4().to_string(),now,if reference.version_id.is_some() {"pinned"} else {"auto"}, metadata.selected_version_id])?;
        }
        let source_changed = if let Some((_, path, _)) = local {
            transaction.execute(
                "INSERT INTO library_local_sources(profile_mod_id, path) VALUES(?1, ?2)
                 ON CONFLICT(profile_mod_id) DO UPDATE SET path=excluded.path WHERE path <> excluded.path",
                params![profile_mod_id, path],
            )? != 0
        } else { false };
        let changed = new_profile_mod || binding_changed || source_changed;
        let operation_id = Uuid::new_v4().to_string();
        if let Some((artifact, _, generation)) = local {
            let version = metadata.selected_version_id.as_ref().ok_or_else(|| LibraryError::InvalidRecord("local snapshot must select a version".into()))?;
            if artifact.digest != reference.remote_mod_id || artifact.size != metadata.versions.iter().find(|v| &v.version_id == version).map(|v|v.file_size).unwrap_or(u64::MAX) { return Err(LibraryError::InvalidRecord("local snapshot content metadata mismatch".into())); }
            if binding_changed {
            // Immediate transaction holds the content fence throughout add+bind.
            transaction.execute("UPDATE library_profiles SET lease_epoch=lease_epoch+1 WHERE profile_id=?1",params![profile.profile_id])?;
            let epoch: u64 = transaction.query_row("SELECT lease_epoch FROM library_profiles WHERE profile_id=?1",params![profile.profile_id],|row|row.get(0))?;
            transaction.execute("INSERT INTO library_download_operations(operation_id,owner_scope,idempotency_scope,idempotency_key,inputs_hash,profile_id,mode,expected_content_revision,target_incarnation_id,owner_generation,fence_epoch,state,created_at_ms,updated_at_ms,completed_at_ms) VALUES(?1,?2,?3,?4,?5,?6,'prepare-and-apply',?7,?8,?11,?9,'succeeded',?10,?10,?10)",params![operation_id,authorization.owner_scope(),scope,idempotency_key,inputs_hash,profile.profile_id,profile.content_revision,profile.incarnation_id,epoch,now,generation])?;
            transaction.execute("INSERT INTO library_operation_leases(resource_key,operation_id,fence_epoch,owner_generation,state,acquired_at_ms,heartbeat_at_ms,released_at_ms) VALUES(?1,?2,?3,?5,'released',?4,?4,?4) ON CONFLICT(resource_key) DO UPDATE SET operation_id=excluded.operation_id,fence_epoch=excluded.fence_epoch,owner_generation=excluded.owner_generation,state='released',acquired_at_ms=excluded.acquired_at_ms,heartbeat_at_ms=excluded.heartbeat_at_ms,released_at_ms=excluded.released_at_ms",params![format!("profile-content:{}",profile.profile_id),operation_id,epoch,now,generation])?;
            transaction.execute("INSERT INTO library_content_refs(digest,size,verified,grant_id,created_at_ms) VALUES(?1,?2,1,?1,?3) ON CONFLICT(digest) DO NOTHING",params![artifact.digest,artifact.size,now])?;
            transaction.execute("INSERT INTO library_profile_content_bindings(profile_mod_id,version_id,artifact_digest,operation_id,updated_at_ms) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(profile_mod_id) DO UPDATE SET version_id=excluded.version_id,artifact_digest=excluded.artifact_digest,operation_id=excluded.operation_id,updated_at_ms=excluded.updated_at_ms",params![profile_mod_id,version,artifact.digest,operation_id,now])?;
            transaction.execute("UPDATE library_profile_mods SET used_version=?2,version_selection_kind='pinned',selected_version_id=?2,updated_at_ms=?3 WHERE profile_mod_id=?1",params![profile_mod_id,version,now])?;
            }
        }
        let content_revision = if changed { bump_content_revision(&transaction,&profile.profile_id,now)? } else { profile.content_revision };
        let result = SourceAddResult { operation_id: operation_id.clone(), profile_id:profile.profile_id, profile_mod_id, mod_id, content_revision, changed, profile_mod_created: new_profile_mod };
        record_mutation(&transaction,authorization,scope,idempotency_key,&inputs_hash,&operation_id,&result,now)?;
        if changed { insert_application_event(&transaction,"mod.added",&serde_json::to_value(&result)?,now)?; }
        transaction.commit()?;
        Ok(result)
    }

    pub fn fill_mod_logo(
        &self,
        authorization: &LibraryAuthorization,
        summary: &ModSummary,
        logo_url: &str,
    ) -> Result<(), LibraryError> {
        authorization.require(METADATA_WRITE_PERMISSION)?;
        let logo_url = logo_url.trim();
        if logo_url.is_empty() || summary.r#mod.source_id == "local" {
            return Err(LibraryError::InvalidRecord("expected a remote mod logo".into()));
        }
        // The remote lookup ran outside the writer lock. Recheck the exact
        // membership and source, not merely another profile sharing the mod.
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (owned, missing): (bool, bool) = transaction.query_row(
            "SELECT p.owner_scope = ?1, NULLIF(TRIM(m.logo_url), '') IS NULL
             FROM library_profile_mods pm
             JOIN library_profiles p ON p.profile_id = pm.profile_id
             JOIN library_mods m ON m.mod_id = pm.mod_id
             WHERE p.deleted_at_ms IS NULL AND pm.profile_mod_id = ?2 AND pm.incarnation_id = ?3
               AND m.mod_id = ?4 AND m.source_id = ?5 AND m.remote_game_key = ?6 AND m.remote_mod_id = ?7",
            params![
                authorization.owner_scope(), summary.profile_mod_id, summary.incarnation_id,
                summary.mod_id, summary.r#mod.source_id, summary.r#mod.remote_game_key,
                summary.r#mod.remote_mod_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?.ok_or_else(|| LibraryError::NotFound(summary.profile_mod_id.clone()))?;
        if !owned {
            return Err(LibraryError::PermissionDenied(summary.profile_mod_id.clone()));
        }
        if missing {
            transaction.execute(
                "UPDATE library_mods SET logo_url = ?2 WHERE mod_id = ?1",
                params![summary.mod_id, logo_url],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn sync_remote_mod_metadata(
        &self,
        authorization: &LibraryAuthorization,
        update: &RemoteModMetadataUpdate,
    ) -> Result<(), LibraryError> {
        authorization.require(METADATA_WRITE_PERMISSION)?;
        let now = now_ms()?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing_source: Option<String> = transaction
            .query_row(
                "SELECT source_id FROM library_mods WHERE mod_id = ?1",
                params![update.mod_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(source_id) = existing_source else {
            return Err(LibraryError::NotFound(update.mod_id.clone()));
        };
        if source_id == "local" {
            return Err(LibraryError::InvalidRecord(
                "cannot sync remote metadata for a local mod".into(),
            ));
        }
        let owned: bool = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM library_profile_mods pm
               JOIN library_profiles p ON p.profile_id = pm.profile_id
               WHERE pm.mod_id = ?1 AND p.owner_scope = ?2 AND p.deleted_at_ms IS NULL
             )",
            params![update.mod_id, authorization.owner_scope()],
            |row| row.get(0),
        )?;
        if !owned {
            return Err(LibraryError::PermissionDenied(update.mod_id.clone()));
        }
        if !update.online_available {
            transaction.execute(
                "UPDATE library_mods SET online_available = 0, updated_at_ms = ?2 WHERE mod_id = ?1",
                params![update.mod_id, now],
            )?;
            transaction.commit()?;
            return Ok(());
        }
        let tags_json = update
            .tags
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let approval_status = update.approval_status.as_deref().map(str::trim);
        transaction.execute(
            "UPDATE library_mods
             SET url = COALESCE(NULLIF(?2, ''), url),
                 logo_url = COALESCE(?7, logo_url),
                 tags_json = COALESCE(?3, tags_json),
                 approval_status = COALESCE(?4, approval_status),
                 online_update_at_ms = CASE WHEN ?5 IS NOT NULL AND ?5 > 0 THEN ?5 ELSE online_update_at_ms END,
                 online_available = 1,
                 local_missing = 0,
                 updated_at_ms = ?6
             WHERE mod_id = ?1",
            params![
                update.mod_id,
                update.profile_url.as_deref(),
                tags_json,
                approval_status,
                update.online_update_at_ms,
                now,
                update.logo_url.as_deref().map(str::trim).filter(|url| !url.is_empty())
            ],
        )?;
        if !update.versions.is_empty() {
            let mut seen = std::collections::HashSet::new();
            for version in &update.versions {
                if version.version_id.trim().is_empty() || !seen.insert(&version.version_id) {
                    return Err(LibraryError::InvalidRecord(
                        "source returned invalid or duplicate versions".into(),
                    ));
                }
            }
            let current_id = update
                .current_version_id
                .as_deref()
                .filter(|id| seen.contains(&(*id).to_owned()))
                .or_else(|| update.versions.last().map(|version| version.version_id.as_str()));
            if current_id.is_some() {
                transaction.execute(
                    "UPDATE library_mod_versions SET current = 0 WHERE mod_id = ?1 AND current = 1",
                    params![update.mod_id],
                )?;
            }
            for version in &update.versions {
                let is_current = current_id.is_some_and(|current| current == version.version_id);
                transaction.execute(
                    "INSERT INTO library_mod_versions(mod_id,version_id,remote_file_id,file_size,availability,current,created_at_ms,updated_at_ms,display_version)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?7,?8)
                     ON CONFLICT(mod_id,version_id) DO UPDATE SET
                       remote_file_id = COALESCE(excluded.remote_file_id, library_mod_versions.remote_file_id),
                       file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE library_mod_versions.file_size END,
                       current = excluded.current,
                       updated_at_ms = excluded.updated_at_ms,
                       display_version = CASE WHEN excluded.display_version <> '' THEN excluded.display_version ELSE library_mod_versions.display_version END",
                    params![
                        update.mod_id,
                        version.version_id,
                        version.remote_file_id,
                        version.file_size,
                        if version.remote_file_id.is_some() { "remote" } else { "metadata-only" },
                        is_current,
                        now,
                        version.display_version.trim()
                    ],
                )?;
            }
        }
        transaction.commit()?;
        Ok(())
    }
}
fn validate_request(request: &SourceAddRequest) -> Result<(), LibraryError> {
    if [&request.profile_id,&request.reference.source_id,&request.reference.remote_game_key,&request.reference.remote_mod_id].iter().any(|field| field.trim().is_empty()) { return Err(LibraryError::InvalidRecord("source addition identity cannot be empty".into())); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};

    fn fixture() -> (tempfile::TempDir, OwnerStore, LibraryAuthorization, SourceAddRequest) {
        let root = tempfile::tempdir().unwrap();
        let layout = RuntimePaths::new(root.path().join("data")).unwrap().initialize(RuntimeEnvironment::Test).unwrap();
        let store = OwnerStore::open(&layout).unwrap();
        store.connection().unwrap().execute_batch(
            "INSERT INTO library_games VALUES('game','game','Game','',1,0,0);
             INSERT INTO library_profiles(profile_id,game_id,owner_scope,name,display_name,active,description,revision,content_revision,incarnation_id,last_used_at_ms,created_at_ms,updated_at_ms)
             VALUES('profile','game','owner','default','Default',1,'',1,0,'incarnation',0,0,0);"
        ).unwrap();
        let auth = LibraryAuthorization::new("owner", [CONTENT_WRITE_PERMISSION]);
        let request = SourceAddRequest { profile_id:"profile".into(), reference:ModRef {source_id:"modio".into(),remote_game_key:"signed-key".into(),remote_mod_id:"42".into(),version_id:None,remote_file_id:None},expected_content_revision:0, group_id: None, include_dependencies: None };
        (root, store, auth, request)
    }
    fn metadata() -> SourceAddMetadata {
        SourceAddMetadata { display_name:"Remote mod".into(),profile_url:Some("https://mod.io/g/drg/m/remote-mod".into()),logo_url:None,tags:vec!["QoL".into()],approval_status:"Verified".into(),online_update_at_ms:1_700_000_000_000,versions:vec![SourceAddVersion {version_id:"v1".into(),remote_file_id:Some("file1".into()),file_size:42,display_version:"1.0.0".into()}],selected_version_id:Some("v1".into()) }
    }

    #[test]
    fn add_and_sync_replace_logos_only_with_nonempty_values() {
        let (_root, store, auth, mut request) = fixture();
        let first = "https://example.org/first.jpg";
        let second = "https://example.org/second.jpg";
        let mut data = metadata();
        data.logo_url = Some(first.into());
        let target = store.source_add_target(&auth, &request).unwrap();
        let added = store.commit_source_add(&auth, "add", &request, &target, &data).unwrap();
        let logo = || store.snapshot().unwrap().mods.remove(0).logo_url;
        assert_eq!(logo().as_deref(), Some(first));

        request.expected_content_revision = added.content_revision;
        let target = store.source_add_target(&auth, &request).unwrap();
        data.logo_url = Some(second.into());
        store.commit_source_add(&auth, "replace", &request, &target, &data).unwrap();
        data.logo_url = None;
        store.commit_source_add(&auth, "missing", &request, &target, &data).unwrap();
        assert_eq!(logo().as_deref(), Some(second));

        let writer = LibraryAuthorization::new("owner", [METADATA_WRITE_PERMISSION]);
        let mut update = RemoteModMetadataUpdate {
            mod_id: added.mod_id, profile_url: None, logo_url: Some(first.into()), tags: None,
            approval_status: None, online_update_at_ms: None, online_available: true,
            versions: Vec::new(), current_version_id: None,
        };
        store.sync_remote_mod_metadata(&writer, &update).unwrap();
        update.logo_url = Some("  ".into());
        store.sync_remote_mod_metadata(&writer, &update).unwrap();
        assert_eq!(logo().as_deref(), Some(first));
    }

    #[test]
    fn remote_addition_is_idempotent_and_never_binds_unverified_content() {
        let (_root, store, auth, mut request) = fixture();
        let target = store.source_add_target(&auth,&request).unwrap();
        let result = store.commit_source_add(&auth,"same",&request,&target,&metadata()).unwrap();
        assert!(result.changed);
        assert_eq!(result.content_revision,1);
        let after = store.snapshot().unwrap();
        assert_eq!(store.commit_source_add(&auth,"same",&request,&target,&metadata()).unwrap(),result);
        assert_eq!(store.snapshot().unwrap(),after);
        assert!(after.content_refs.is_empty());
        assert!(after.profile_content_bindings.is_empty());
        assert_eq!(after.mods[0].approval_status, "Verified");
        assert!(!after.mods[0].local_missing);
        assert!(after.mods[0].online_available);
        assert_eq!(after.mods[0].online_update_at_ms, 1_700_000_000_000);
        assert_eq!(after.versions[0].availability,"remote");
        assert_eq!(after.versions[0].artifact_digest,None);
        assert!(after.versions[0].current);
        assert_eq!(after.versions[0].display_version, "1.0.0");
        request.expected_content_revision=1;
        let target = store.source_add_target(&auth,&request).unwrap();
        let duplicate = store.commit_source_add(&auth,"different",&request,&target,&metadata()).unwrap();
        assert!(!duplicate.changed);
        assert_eq!(duplicate.profile_mod_id,result.profile_mod_id);
        assert_eq!(duplicate.content_revision,1);
    }

    #[test]
    fn automatic_download_targets_added_mods_without_overriding_a_pinned_version() {
        use mintcat_sdk::{DownloadMode, ModsUpdateBatchParams};

        let (_root, store, auth, mut request) = fixture();
        request.reference.version_id = Some("v1".into());
        let target = store.source_add_target(&auth, &request).unwrap();
        let pinned = store.commit_source_add(&auth, "pinned", &request, &target, &metadata()).unwrap();

        request.reference.version_id = None;
        request.expected_content_revision = pinned.content_revision;
        let mut newer = metadata();
        newer.versions.push(SourceAddVersion {
            version_id: "v2".into(), remote_file_id: Some("file2".into()), file_size: 12, display_version: "2.0.0".into(),
        });
        newer.selected_version_id = Some("v2".into());
        let target = store.source_add_target(&auth, &request).unwrap();
        store.commit_source_add(&auth, "re-add", &request, &target, &newer).unwrap();

        request.reference.remote_mod_id = "99".into();
        let unrelated = store.source_add_target(&auth, &request).unwrap();
        let revision = store.commit_source_add(&auth, "unrelated", &request, &unrelated, &metadata()).unwrap().content_revision;

        let download = ModsUpdateBatchParams {
            profile_id: request.profile_id,
            expected_content_revision: revision,
            profile_mod_ids: Some(vec![pinned.profile_mod_id.clone()]),
            version_policy: None,
            mode: Some(DownloadMode::PrepareAndApply),
        };
        let lock = format!("sha256:{}", "1".repeat(64));
        let first = store.start_added_mod_download(&auth, "add-job", "generation", &lock, &download).unwrap().unwrap();
        let plan = store.download_execution_plan(&auth, &first.operation.operation_id).unwrap();
        assert_eq!(plan.items.into_iter().map(|item| (item.profile_mod_id, item.resolved_version, item.selection)).collect::<Vec<_>>(),
            vec![(pinned.profile_mod_id, "v1".into(), None)]);
        let replay = store.start_added_mod_download(&auth, "add-job", "next-generation", &lock, &download).unwrap().unwrap();
        assert!(!replay.created);
        assert_eq!(replay.operation.operation_id, first.operation.operation_id);
    }

    #[test]
    fn cleanup_rechecks_disabled_pins_and_protects_shared_local_and_legacy_content() {
        let (_root, store, auth, mut request) = fixture();
        request.reference.version_id = Some("v1".into());
        let target = store.source_add_target(&auth, &request).unwrap();
        let added = store.commit_source_add(&auth, "pinned", &request, &target, &metadata()).unwrap();
        let digest = format!("sha256:{}", "1".repeat(64));
        let candidates = || store.online_cleanup_candidates(&auth).unwrap();
        {
            let db = store.connection().unwrap();
            db.execute("INSERT INTO library_content_refs VALUES (?1, 42, 1, 'remote-grant', 1)", [&digest]).unwrap();
            db.execute("UPDATE library_mod_versions SET current = 0, artifact_digest = ?1", [&digest]).unwrap();
            db.execute("UPDATE library_profile_mods SET enabled = 0", []).unwrap();
        }
        assert!(candidates().is_empty());
        store.connection().unwrap().execute(
            "UPDATE library_profile_mods SET selected_version_id = 'v2'", [],
        ).unwrap();
        let preview = candidates();
        assert!(preview.contains(&digest));
        store.connection().unwrap().execute(
            "UPDATE library_profile_mods SET used_version = 'v1'", [],
        ).unwrap();
        assert!(store.invalidate_online_artifacts(&auth, &preview).unwrap().is_empty());
        {
            let db = store.connection().unwrap();
            db.execute("UPDATE library_profile_mods SET used_version = NULL", []).unwrap();
            db.execute(
                "INSERT INTO library_mod_versions(
                    mod_id, version_id, artifact_digest, file_size, availability, current, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'legacy', ?2, 42, 'legacy-unverified', 0, 0, 0)",
                params![added.mod_id, digest],
            ).unwrap();
        }
        assert!(candidates().is_empty());
        {
            let db = store.connection().unwrap();
            db.execute("DELETE FROM library_mod_versions WHERE version_id = 'legacy'", []).unwrap();
            db.execute(
                "INSERT INTO library_mods(
                    mod_id, game_id, source_id, remote_game_key, remote_mod_id, name_id, display_name,
                    original_name, url, tags_json, approval_status, last_update_at_ms, online_update_at_ms,
                    online_available, local_missing, created_at_ms, updated_at_ms
                 ) VALUES ('local', 'game', 'local', 'game', ?1, 'local', 'Local', 'Local', '', '[]', '', 0, 0, 0, 1, 0, 0)",
                [&digest],
            ).unwrap();
        }
        assert!(store.invalidate_online_artifacts(&auth, &preview).unwrap().is_empty());
        assert!(store.retained_artifact_digests(&auth).unwrap().contains(&digest));
    }

    #[test]
    fn stale_incarnation_wrong_game_and_active_guard_roll_back_every_source_row() {
        let (_root, store, auth, request) = fixture();
        let target = store.source_add_target(&auth,&request).unwrap();
        let before = store.snapshot().unwrap();
        for field in ["incarnation","game","revision"] {
            let mut invalid = target.clone();
            match field { "incarnation"=>invalid.incarnation_id="recreated".into(), "game"=>invalid.game_id="other".into(), _=>invalid.content_revision=99 }
            assert!(store.commit_source_add(&auth,field,&request,&invalid,&metadata()).is_err());
            assert_eq!(store.snapshot().unwrap(),before);
        }
        store.connection().unwrap().execute(
            "INSERT INTO library_profile_content_guards(resource_key,guard_id,profile_id,owner_scope,owner_generation,fence_epoch,expected_content_revision,target_incarnation_id,state,acquired_at_ms,heartbeat_at_ms) VALUES('profile-content:profile','guard','profile','owner','generation',1,0,'incarnation','active',0,0)",[]
        ).unwrap();
        let guarded = store.snapshot().unwrap();
        assert!(matches!(store.commit_source_add(&auth,"guarded",&request,&target,&metadata()),Err(LibraryError::ResourceBusy {..})));
        assert_eq!(store.snapshot().unwrap(),guarded);
    }

    #[test]
    fn local_snapshot_requires_verified_identity_and_commits_one_released_fence() {
        let (root, store, auth, mut request) = fixture();
        let path = root.path().canonicalize().unwrap().join("Local directory");
        let target = store.source_add_target(&auth,&request).unwrap();
        let digest = format!("sha256:{}", "a".repeat(64));
        request.reference.source_id="local".into();
        request.reference.remote_mod_id=digest.clone();
        let metadata=SourceAddMetadata {display_name:"Local directory".into(),profile_url:None,logo_url:Some("https://example.org/ignored.jpg".into()),tags:vec![],approval_status:String::new(),online_update_at_ms:0,versions:vec![SourceAddVersion {version_id:digest.clone(),remote_file_id:None,file_size:42,display_version:String::new()}],selected_version_id:Some(digest.clone())};
        let mut artifact = ArtifactRef {digest:digest.clone(),size:42,verified:false,media_type:None};
        let before=store.snapshot().unwrap();
        assert!(store.commit_local_source_add(&auth,"local",&request,&target,&metadata,&artifact,&path,"generation").is_err());
        assert_eq!(store.snapshot().unwrap(),before);
        artifact.verified=true;
        let added=store.commit_local_source_add(&auth,"local",&request,&target,&metadata,&artifact,&path,"generation").unwrap();
        assert!(added.profile_mod_created);
        let snapshot=store.snapshot().unwrap();
        assert!(snapshot.mods[0].logo_url.is_none());
        assert_eq!(snapshot.profile_content_bindings[0].artifact_digest,digest);
        assert_eq!(snapshot.profile_content_bindings[0].profile_mod_id,added.profile_mod_id);
        assert_eq!(snapshot.profile_mods[0].used_version.as_deref(),Some(digest.as_str()));
        assert_eq!(snapshot.profile_mods[0].selected_version_id.as_deref(),Some(digest.as_str()));
        assert_eq!(snapshot.profile_mods[0].version_selection_kind,"pinned");
        assert_eq!(snapshot.operation_leases[0].state,"released");
        assert_eq!(snapshot.operation_leases[0].owner_generation,"generation");
        assert_eq!(snapshot.operation_leases[0].fence_epoch,1);
        assert_eq!(snapshot.download_operations[0].state,"succeeded");
        assert_eq!(store.commit_local_source_add(&auth,"local",&request,&target,&metadata,&artifact,&path,"generation").unwrap(),added);
        assert_eq!(store.snapshot().unwrap(),snapshot);
        request.expected_content_revision=added.content_revision;
        let target=store.source_add_target(&auth,&request).unwrap();
        let duplicate=store.commit_local_source_add(&auth,"new-request",&request,&target,&metadata,&artifact,&path,"generation").unwrap();
        assert!(!duplicate.changed);
        assert!(!duplicate.profile_mod_created);
        assert_eq!(duplicate.content_revision,added.content_revision);
        let after=store.snapshot().unwrap();
        assert_eq!(after.operation_leases,snapshot.operation_leases);
        assert_eq!(after.download_operations,snapshot.download_operations);
        assert_eq!(after.profile_content_bindings,snapshot.profile_content_bindings);
    }
}
