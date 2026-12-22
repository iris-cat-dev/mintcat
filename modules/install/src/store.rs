use mintcat_runtime_file_transactions::InstallReceipt;
use mintcat_runtime_kernel::KernelDatabase;
use rusqlite::{params, OptionalExtension, TransactionBehavior};

use crate::{ImmutableInstallPlan, InstallError};

const MIGRATION_OWNER: &str = "modules.install";
const MIGRATION: &str = r#"
CREATE TABLE install_plans (
  plan_id TEXT PRIMARY KEY,
  plan_hash TEXT NOT NULL UNIQUE,
  installation_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  state TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  receipt_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX install_plans_installation
  ON install_plans(installation_id, created_at_ms DESC);
CREATE INDEX install_plans_receipt
  ON install_plans(receipt_id);
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StoredPlanState {
    Prepared,
    Applying,
    Applied,
}

impl StoredPlanState {
    fn parse(value: &str) -> Result<Self, InstallError> {
        match value {
            "prepared" => Ok(Self::Prepared),
            "applying" => Ok(Self::Applying),
            "applied" => Ok(Self::Applied),
            other => Err(InstallError::InvalidRequest(format!(
                "unknown persisted install plan state {other}"
            ))),
        }
    }
}

pub(crate) struct StoredPlan {
    pub plan: ImmutableInstallPlan,
    pub state: StoredPlanState,
    pub receipt_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct InstallPlanStore {
    database: KernelDatabase,
}

impl InstallPlanStore {
    pub fn open(database: KernelDatabase) -> Result<Self, InstallError> {
        database.apply_migration(MIGRATION_OWNER, 1, MIGRATION)?;
        Ok(Self { database })
    }

    pub fn insert(&self, plan: &ImmutableInstallPlan) -> Result<(), InstallError> {
        let connection = self.database.connection()?;
        connection.execute(
            "INSERT INTO install_plans(
               plan_id, plan_hash, installation_id, profile_id, game_id, state,
               plan_json, receipt_id, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'prepared', ?6, NULL, ?7, ?7)",
            params![
                plan.plan_id,
                plan.plan_hash,
                plan.profile.installation_id,
                plan.profile.profile_id,
                plan.profile.game_id,
                serde_json::to_string(plan)?,
                plan.created_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn get(&self, plan_id: &str) -> Result<StoredPlan, InstallError> {
        let connection = self.database.connection()?;
        let row = connection
            .query_row(
                "SELECT state, plan_json, receipt_id FROM install_plans WHERE plan_id = ?1",
                [plan_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| InstallError::PlanNotFound(plan_id.to_owned()))?;
        Ok(StoredPlan {
            state: StoredPlanState::parse(&row.0)?,
            plan: serde_json::from_str(&row.1)?,
            receipt_id: row.2,
        })
    }

    pub fn begin_apply(&self, plan_id: &str, now_ms: i64) -> Result<StoredPlan, InstallError> {
        let mut connection = self.database.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = transaction
            .query_row(
                "SELECT state, plan_json, receipt_id FROM install_plans WHERE plan_id = ?1",
                [plan_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| InstallError::PlanNotFound(plan_id.to_owned()))?;
        let state = StoredPlanState::parse(&row.0)?;
        if state == StoredPlanState::Prepared {
            transaction.execute(
                "UPDATE install_plans SET state = 'applying', updated_at_ms = ?2
                 WHERE plan_id = ?1 AND state = 'prepared'",
                params![plan_id, now_ms],
            )?;
        }
        transaction.commit()?;
        Ok(StoredPlan {
            state,
            plan: serde_json::from_str(&row.1)?,
            receipt_id: row.2,
        })
    }

    pub fn mark_prepared(&self, plan_id: &str, now_ms: i64) -> Result<(), InstallError> {
        let connection = self.database.connection()?;
        connection.execute(
            "UPDATE install_plans SET state = 'prepared', updated_at_ms = ?2
             WHERE plan_id = ?1 AND state = 'applying'",
            params![plan_id, now_ms],
        )?;
        Ok(())
    }

    pub fn mark_applied(
        &self,
        plan_id: &str,
        receipt_id: &str,
        now_ms: i64,
    ) -> Result<(), InstallError> {
        let connection = self.database.connection()?;
        let changed = connection.execute(
            "UPDATE install_plans SET state = 'applied', receipt_id = ?2, updated_at_ms = ?3
             WHERE plan_id = ?1 AND state IN ('prepared', 'applying', 'applied')",
            params![plan_id, receipt_id, now_ms],
        )?;
        if changed != 1 {
            return Err(InstallError::PlanNotFound(plan_id.to_owned()));
        }
        Ok(())
    }

    /// Avoid decoding the whole receipt chain and build plan on each library poll.
    pub fn active_receipt_id(&self, installation_id: &str) -> Result<Option<String>, InstallError> {
        let connection = self.database.connection()?;
        Ok(connection.query_row(
            "SELECT receipt_id FROM install_receipts
             WHERE installation_id = ?1 AND state = 'active'
             ORDER BY created_at_ms DESC, rowid DESC LIMIT 1",
            [installation_id],
            |row| row.get(0),
        ).optional()?)
    }

    pub fn plan_for_receipt(
        &self,
        receipt_id: &str,
    ) -> Result<Option<ImmutableInstallPlan>, InstallError> {
        let connection = self.database.connection()?;
        let raw = connection
            .query_row(
                "SELECT plan_json FROM install_plans WHERE receipt_id = ?1",
                [receipt_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        raw.map(|raw| serde_json::from_str(&raw).map_err(InstallError::from))
            .transpose()
    }

    pub(crate) fn active_takeovers(
        &self, installation_id: &str, owner_scope: &str, approval: &str,
    ) -> Result<Vec<(InstallReceipt, ImmutableInstallPlan)>, InstallError> {
        let connection = self.database.connection()?;
        let mut statement = connection.prepare(
            "SELECT i.receipt_json, p.plan_json FROM install_receipts i
             JOIN install_plans p ON p.plan_hash = json_extract(i.receipt_json, '$.planHash')
               AND p.installation_id = i.installation_id AND p.state IN ('applying', 'applied')
             WHERE i.installation_id = ?1 AND i.owner_scope = ?2 AND i.state = 'active'
               AND EXISTS (SELECT 1 FROM json_each(p.plan_json, '$.requiredApprovals') WHERE value = ?3)",
        )?;
        let rows = statement.query_map(params![installation_id, owner_scope, approval], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (receipt, plan) = row?;
            Ok((serde_json::from_str(&receipt)?, serde_json::from_str(&plan)?))
        }).collect()
    }

    pub fn plans(&self) -> Result<Vec<StoredPlan>, InstallError> {
        let connection = self.database.connection()?;
        let mut statement = connection.prepare("SELECT plan_id FROM install_plans ORDER BY created_at_ms, plan_id")?;
        let ids = statement.query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        drop(connection);
        ids.iter().map(|id| self.get(id)).collect()
    }

    pub fn unresolved_profiles(&self) -> Result<std::collections::BTreeSet<String>, InstallError> {
        let connection = self.database.connection()?;
        let mut statement = connection.prepare(
            "SELECT DISTINCT p.profile_id FROM install_plans p JOIN file_transactions t
             ON json_extract(t.journal_json, '$.planHash') = p.plan_hash
             WHERE t.kind = 'install' AND t.state IN ('prepared', 'applying', 'recovery-required')",
        )?;
        let profiles = statement.query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<std::collections::BTreeSet<_>, _>>()?;
        Ok(profiles)
    }

    pub fn has_unresolved_plan(&self, plan_hash: &str) -> Result<bool, InstallError> {
        Ok(self.database.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM file_transactions
             WHERE kind = 'install' AND json_extract(journal_json, '$.planHash') = ?1
             AND state IN ('prepared', 'applying', 'recovery-required'))",
            [plan_hash],
            |row| row.get(0),
        )?)
    }

    pub fn active_receipt_plans(&self) -> Result<Vec<ImmutableInstallPlan>, InstallError> {
        let connection = self.database.connection()?;
        let mut statement = connection.prepare(
            "SELECT p.plan_json FROM install_plans p JOIN install_receipts r
             ON r.receipt_id = p.receipt_id WHERE r.state = 'active'
             ORDER BY r.created_at_ms, r.receipt_id",
        )?;
        let plans = statement.query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        plans.iter().map(|plan| serde_json::from_str(plan).map_err(InstallError::from)).collect()
    }

    pub fn connection(&self) -> Result<std::sync::MutexGuard<'_, rusqlite::Connection>, InstallError> {
        Ok(self.database.connection()?)
    }

    pub fn visit_retained_plans(
        connection: &rusqlite::Connection,
        now_ms: i64,
        mut visit: impl FnMut(ImmutableInstallPlan, bool) -> Result<(), InstallError>,
    ) -> Result<(), InstallError> {
        let mut statement = connection.prepare(RETAINED_PLANS)?;
        let mut rows = statement.query([now_ms])?;
        while let Some(row) = rows.next()? {
            let raw = row.get_ref(0)?.as_str().map_err(|_| {
                InstallError::InvalidRequest("stored install plan is not UTF-8 text".into())
            })?;
            let plan = serde_json::from_str(raw)?;
            visit(plan, row.get(1)?)?;
        }
        Ok(())
    }

    pub fn retain_pack_outputs(
        connection: &rusqlite::Connection,
        retained: &mut std::collections::BTreeSet<String>,
    ) -> Result<(), InstallError> {
        // Standalone install service users need not have opened the job store.
        if !connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'jobs')",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(());
        }
        let mut statement = connection.prepare(
            "SELECT result_json FROM jobs WHERE command = 'mods.pack' AND state = 'succeeded'",
        )?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let raw = row.get_ref(0)?.as_str().map_err(|_| {
                InstallError::InvalidRequest("stored pack result is not UTF-8 text".into())
            })?;
            let pack: crate::PackResult = serde_json::from_str(raw)?;
            retained.extend(pack.outputs.into_iter().map(|output| output.artifact.digest));
            retained.extend(pack.companion_manifests.into_iter()
                .flat_map(|manifest| manifest.files).map(|file| file.artifact.digest));
        }
        Ok(())
    }
}

// Only committed receipts without an unresolved transaction can rely exclusively on
// their journal for uninstall. The signed adapter closure is still needed at startup.
const RETAINED_PLANS: &str = "
    WITH unresolved AS (
        SELECT DISTINCT installation_id FROM file_transactions
        WHERE state IN ('prepared', 'applying', 'recovery-required')
    )
    SELECT p.plan_json, p.state = 'applied' AND u.installation_id IS NULL AS history_only
    FROM install_plans p
    LEFT JOIN unresolved u USING (installation_id)
    WHERE p.state = 'applying'
       OR (p.state = 'prepared' AND json_extract(p.plan_json, '$.expiresAtMs') >= ?1)
       OR u.installation_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM install_receipts r
                  WHERE r.receipt_id = p.receipt_id AND r.state = 'active')";

#[cfg(test)]
mod tests {
    use super::*;
    use mintcat_runtime_file_transactions::FileTransactionManager;
    use mintcat_runtime_kernel::{RuntimeEnvironment, RuntimePaths};

    #[test]
    fn only_completed_receipts_without_recovery_can_release_their_builds() {
        let sandbox = tempfile::tempdir().unwrap();
        let layout = RuntimePaths::new(sandbox.path().join("runtime")).unwrap()
            .initialize(RuntimeEnvironment::Test).unwrap();
        let database = KernelDatabase::open(&layout).unwrap();
        FileTransactionManager::open(database.clone(), sandbox.path().join("transactions")).unwrap();
        let plans = InstallPlanStore::open(database).unwrap();
        let db = plans.connection().unwrap();
        db.execute_batch(
            "INSERT INTO install_plans
             VALUES ('p', 'hash', 'game', 'profile', 'id', 'prepared', '{\"expiresAtMs\":42}', NULL, 1, 1);"
        ).unwrap();
        let history_only = |now: i64| db.query_row(RETAINED_PLANS, [now], |row| row.get::<_, bool>(1))
            .optional().unwrap();
        assert_eq!(history_only(42), Some(false));
        assert_eq!(history_only(43), None);
        db.execute("UPDATE install_plans SET state = 'applying'", []).unwrap();
        assert_eq!(history_only(43), Some(false));
        db.execute_batch(
            "UPDATE install_plans SET state = 'applied', receipt_id = 'receipt';
             INSERT INTO install_receipts VALUES ('receipt', 'game', 'owner', 'root', 'active', '{}', 1, 1);"
        ).unwrap();
        assert_eq!(history_only(43), Some(true));
        db.execute_batch(
            "INSERT INTO file_transactions VALUES (
                'tx', 'game', 'owner', 'root', 'path', 'uninstall', 'recovery-required', '{}', NULL, 1, 1, 1
             );"
        ).unwrap();
        assert_eq!(history_only(43), Some(false));
        db.execute_batch(
            "UPDATE file_transactions SET state = 'committed';
             UPDATE install_receipts SET state = 'uninstalled';"
        ).unwrap();
        assert_eq!(history_only(43), None);
    }
}
