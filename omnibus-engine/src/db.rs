// Runtime-selected database backend (PostgreSQL or SQLite) via sqlx's Any driver.
//
// The ENTIRE engine runs on this pool: `Db` carries the resolved dialect so the handful of SQL
// constructs that differ between backends (NOW(), IN-lists, bool/datetime handling) are emitted
// per-dialect through the helpers below. DATABASE_URL picks the backend at startup —
// postgres://... or a Prisma-style file:/sqlite: path.
//
// Dialect ground rules for queries running on this pool (enforced by convention, verified by the
// dual-backend spike tests in scanner.rs):
//   - Placeholders are `$1..$N`, in order, none reused — valid in BOTH Postgres and SQLite, and
//     the Any driver binds positionally.
//   - No `= ANY($1)` array binds (Postgres-only; the Any driver cannot bind Vec<T>). Use
//     `IN (...)` with `in_placeholders()` instead.
//   - No bare NOW() — use `now_expr()`. Prisma's SQLite connector stores DateTime columns as
//     INTEGER epoch-milliseconds, so the SQLite arm emits exactly that.

use sqlx::any::AnyPoolOptions;
use sqlx::AnyPool;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dialect {
    Postgres,
    Sqlite,
}

#[derive(Clone)]
pub struct Db {
    pub pool: AnyPool,
    pub dialect: Dialect,
}

impl Db {
    /// Normalize a Prisma-style DATABASE_URL into what sqlx's Any driver expects and detect the
    /// dialect. Prisma SQLite URLs look like `file:/config/omnibus.db`; sqlx wants `sqlite:<path>`.
    pub fn normalize_url(url: &str) -> (String, Dialect) {
        let trimmed = url.trim();
        if let Some(path) = trimmed.strip_prefix("file:") {
            (format!("sqlite:{}", path), Dialect::Sqlite)
        } else if trimmed.starts_with("sqlite:") {
            (trimmed.to_string(), Dialect::Sqlite)
        } else {
            (trimmed.to_string(), Dialect::Postgres)
        }
    }

    pub async fn connect(url: &str, max_connections: u32) -> anyhow::Result<Self> {
        sqlx::any::install_default_drivers();
        let (url, dialect) = Self::normalize_url(url);
        let mut options = AnyPoolOptions::new().max_connections(max_connections);
        if dialect == Dialect::Sqlite {
            // The engine shares the SQLite file with the Node app — two writer processes. WAL lets
            // readers proceed alongside a writer (and is sticky per database file); busy_timeout is
            // per-connection, so it must be set on every pooled connection, and makes lock
            // contention wait instead of failing immediately with SQLITE_BUSY.
            // synchronous=NORMAL (also per-connection) skips the per-commit fsync that FULL forces —
            // in WAL mode a power cut can lose the last commit(s) but never corrupts the file. A
            // library scan commits thousands of times; at FULL each one is a physical disk flush,
            // which is most of why a big scan starved the Node app's writes (issue #183).
            options = options.after_connect(|conn, _meta| {
                Box::pin(async move {
                    sqlx::query("PRAGMA journal_mode = WAL;").execute(&mut *conn).await?;
                    sqlx::query("PRAGMA synchronous = NORMAL;").execute(&mut *conn).await?;
                    sqlx::query("PRAGMA busy_timeout = 10000;").execute(&mut *conn).await?;
                    Ok(())
                })
            });
        }
        let pool = options.connect(&url).await?;
        Ok(Self { pool, dialect })
    }

    /// SQL expression for "now" matching what Prisma stores natively on each backend: Postgres
    /// timestamps take NOW(); Prisma's SQLite connector stores DateTime as INTEGER epoch-ms.
    pub fn now_expr(&self) -> &'static str {
        match self.dialect {
            Dialect::Postgres => "NOW()",
            Dialect::Sqlite => "CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)",
        }
    }

    /// `$start, $start+1, ..` placeholder list for a portable `IN (...)` — replaces Postgres's
    /// `= ANY($1)` array bind, which neither SQLite nor the Any driver supports.
    /// NOTE: `IN ()` is invalid SQL on both backends — callers must guard the empty-list case
    /// (Postgres's `= ANY('{}')` used to return zero rows; keep that behavior explicitly).
    pub fn in_placeholders(start: usize, n: usize) -> String {
        (0..n).map(|i| format!("${}", start + i)).collect::<Vec<_>>().join(", ")
    }

    /// "now" for Prisma DateTime columns that Node reads as naive UTC (e.g. lastMetadataSync).
    /// Postgres needs the explicit AT TIME ZONE conversion (NOW() is timestamptz; the column is
    /// timestamp); on SQLite it's the same epoch-ms integer as `now_expr`.
    pub fn now_utc_ts_expr(&self) -> &'static str {
        match self.dialect {
            Dialect::Postgres => "(NOW() AT TIME ZONE 'UTC')",
            Dialect::Sqlite => "CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)",
        }
    }

    /// Expression reading a Prisma DateTime column as an ISO-8601 `YYYY-MM-DDTHH:MM:SSZ` string
    /// (UTC), NULL-preserving. `col` is a ready-to-embed (quoted) column reference. Needed because
    /// DATETIME-declared SQLite columns have no Any-driver mapping and store epoch-ms.
    pub fn iso_utc_expr(&self, col: &str) -> String {
        match self.dialect {
            Dialect::Postgres => format!(r#"to_char({col}, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')"#),
            Dialect::Sqlite => format!("strftime('%Y-%m-%dT%H:%M:%SZ', {col} / 1000.0, 'unixepoch')"),
        }
    }

    /// SQL predicate: DateTime `col` is older than `seconds` ago — replaces Postgres's
    /// `col < NOW() - INTERVAL '...'` (stale-lock takeovers).
    pub fn older_than(&self, col: &str, seconds: u64) -> String {
        match self.dialect {
            Dialect::Postgres => format!("{col} < NOW() - INTERVAL '{seconds} seconds'"),
            Dialect::Sqlite => format!(
                "{col} < CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) - {}",
                seconds * 1000
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_prisma_sqlite_urls() {
        assert_eq!(
            Db::normalize_url("file:/config/omnibus.db"),
            ("sqlite:/config/omnibus.db".to_string(), Dialect::Sqlite)
        );
        assert_eq!(
            Db::normalize_url("file:C:/data/omnibus.db"),
            ("sqlite:C:/data/omnibus.db".to_string(), Dialect::Sqlite)
        );
        let (url, d) = Db::normalize_url("postgresql://omnibus:pw@db:5432/omnibus?schema=public");
        assert_eq!(d, Dialect::Postgres);
        assert!(url.starts_with("postgresql://"));
    }

    #[test]
    fn in_placeholders_shape() {
        assert_eq!(Db::in_placeholders(1, 3), "$1, $2, $3");
        assert_eq!(Db::in_placeholders(4, 1), "$4");
    }

    /// RUSTSEC-2026-0459 / CVE-2026-119375: SQLite before 3.54.0 can return uninitialized page-cache
    /// memory when a database is opened next to a crafted `-wal` with a different page size. The
    /// engine opens omnibus.db through sqlx's bundled SQLite, so the bundled copy must be the patched
    /// one (libsqlite3-sys 0.39+, which sqlx 0.9 allows).
    #[tokio::test]
    async fn bundled_sqlite_is_patched_for_cve_2026_119375() {
        let db = Db::connect("sqlite::memory:", 1).await.unwrap();
        let version: String = sqlx::query_scalar("SELECT sqlite_version()").fetch_one(&db.pool).await.unwrap();
        let parts: Vec<u32> = version.split('.').map(|p| p.parse().unwrap()).collect();
        assert!(parts.as_slice() >= &[3, 54, 0][..], "bundled SQLite {version} predates 3.54.0");
    }
}
