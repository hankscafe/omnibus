// The one manga classifier (v1.4.12-beta.044): twin of src/lib/manga-classify.ts, both held to
// tests/fixtures/manga_verdict_parity.json. Discover's New Releases and Popular (discover.rs) and For You
// (recommendations.rs) ask it about every item; the web app asks it again at read time, so an admin's mark
// applies before the next sync.
//
// Tiers, first that speaks wins: the admin's word (either way); a library series flagged manga; a manga
// publisher; a manga concept / genre (accents ignored); a Western publisher (a comic); a kept verdict from
// AniList / MangaUpdates / ComicInfo; else unknown - shown until decided.
//
// The sync also KEEPS what it judged (MangaVerdict, beta.042's rules: never over ADMIN, a decided verdict
// never back to UNKNOWN), so beta.046's fill job can ask about the unknowns. Every read and write here
// tolerates a database without the tables (the engine's test fixtures, an old schema): no facts, no write.
use std::collections::HashMap;
use sqlx::Row;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

pub(crate) const MANGA_CONCEPTS: &[&str] = &["manga", "shonen", "seinen", "shojo", "josei", "manhwa", "manhua", "webtoon", "tankobon", "doujinshi"];

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct MangaFacts {
    /// Some("MANGA") / Some("COMIC"): an admin's word for the volume.
    pub admin: Option<String>,
    /// A library series with this provider id is flagged manga (not by an admin).
    pub library_manga: bool,
    pub publisher: String,
    pub concepts: Vec<String>,
    /// A kept verdict (verdict, source) - only MANGA / COMIC count.
    pub stored: Option<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Classified {
    pub verdict: &'static str,
    pub source: String,
}

fn fold(s: &str) -> String {
    s.nfkd().filter(|c| !is_combining_mark(*c)).collect::<String>().trim().to_lowercase()
}

pub(crate) fn classify(f: &MangaFacts, manga_pubs: &[String], western_pubs: &[String]) -> Classified {
    match f.admin.as_deref() {
        Some("MANGA") => return Classified { verdict: "MANGA", source: "ADMIN".into() },
        Some("COMIC") => return Classified { verdict: "COMIC", source: "ADMIN".into() },
        _ => {}
    }
    if f.library_manga {
        return Classified { verdict: "MANGA", source: "SERIES".into() };
    }
    let publisher = fold(&f.publisher);
    if !publisher.is_empty() && manga_pubs.iter().any(|p| !p.is_empty() && publisher.contains(p.as_str())) {
        return Classified { verdict: "MANGA", source: "PUBLISHER".into() };
    }
    if f.concepts.iter().any(|c| MANGA_CONCEPTS.contains(&fold(c).as_str())) {
        return Classified { verdict: "MANGA", source: "CONCEPT".into() };
    }
    if !publisher.is_empty() && western_pubs.iter().any(|p| !p.is_empty() && publisher.contains(p.as_str())) {
        return Classified { verdict: "COMIC", source: "WESTERN".into() };
    }
    if let Some((verdict, source)) = &f.stored {
        match verdict.as_str() {
            "MANGA" => return Classified { verdict: "MANGA", source: source.clone() },
            "COMIC" => return Classified { verdict: "COMIC", source: source.clone() },
            _ => {}
        }
    }
    Classified { verdict: "UNKNOWN", source: "NONE".into() }
}

/// What the library and the kept verdicts say about a page of provider volume ids.
#[derive(Debug, Default)]
pub(crate) struct KnownVolumes {
    /// volume id → (isManga, isMangaSource)
    series: HashMap<String, (bool, Option<String>)>,
    /// volume id → (verdict, source)
    verdicts: HashMap<String, (String, String)>,
}

impl KnownVolumes {
    /// One query each for the Series rows and the kept verdicts of these ids. A missing table reads as nothing.
    pub(crate) async fn load(pool: &sqlx::AnyPool, source: &str, ids: &[String]) -> Self {
        let mut known = KnownVolumes::default();
        if ids.is_empty() {
            return known;
        }
        for chunk in ids.chunks(200) {
            let marks = crate::db::Db::in_placeholders(2, chunk.len());
            let series_sql = format!(r#"SELECT "metadataId", CAST("isManga" AS INTEGER) AS "isManga", "isMangaSource" FROM "Series" WHERE "metadataSource" = $1 AND "metadataId" IN ({marks})"#);
            // Only placeholders are formatted in (in_placeholders); every value is bound.
            let mut q = sqlx::query(sqlx::AssertSqlSafe(series_sql)).bind(source);
            for id in chunk { q = q.bind(id); }
            if let Ok(rows) = q.fetch_all(pool).await {
                for r in rows {
                    let id: String = r.try_get("metadataId").unwrap_or_default();
                    let manga = r.try_get::<i64, _>("isManga").is_ok_and(|v| v != 0);
                    let by: Option<String> = r.try_get("isMangaSource").ok().flatten();
                    // Two rows can't share (source, id); a manga flag wins if a fixture ever had both.
                    let entry = known.series.entry(id).or_insert((false, None));
                    if manga || entry.1.is_none() { *entry = (manga || entry.0, by.or(entry.1.clone())); }
                }
            }
            let verdict_sql = format!(r#"SELECT "volumeId", verdict, source FROM "MangaVerdict" WHERE "metadataSource" = $1 AND "volumeId" IN ({marks})"#);
            let mut q = sqlx::query(sqlx::AssertSqlSafe(verdict_sql)).bind(source);
            for id in chunk { q = q.bind(id); }
            if let Ok(rows) = q.fetch_all(pool).await {
                for r in rows {
                    let id: String = r.try_get("volumeId").unwrap_or_default();
                    let verdict: String = r.try_get("verdict").unwrap_or_default();
                    let by: String = r.try_get("source").unwrap_or_default();
                    known.verdicts.insert(id, (verdict, by));
                }
            }
        }
        known
    }

    /// The facts for one volume, with the publisher and concepts the provider gave.
    pub(crate) fn facts(&self, volume_id: &str, publisher: &str, concepts: Vec<String>) -> MangaFacts {
        let series = self.series.get(volume_id);
        let verdict = self.verdicts.get(volume_id);
        let admin = verdict.filter(|(_, by)| by == "ADMIN").map(|(v, _)| v.clone())
            .or_else(|| series.filter(|(_, by)| by.as_deref() == Some("ADMIN")).map(|(m, _)| if *m { "MANGA".to_string() } else { "COMIC".to_string() }));
        MangaFacts {
            admin,
            library_manga: series.is_some_and(|(m, _)| *m),
            publisher: publisher.to_string(),
            concepts,
            stored: verdict.filter(|(_, by)| by != "ADMIN").cloned(),
        }
    }
}

/// Keeps what the sync judged for a volume, under beta.042's rules (src/lib/manga-verdict.ts): never over an
/// ADMIN row, and UNKNOWN never over a decided one. Only verdicts the sync itself decided (publisher,
/// concept, Western) or an UNKNOWN for the fill job - never ADMIN / SERIES / a kept verdict echoed back.
pub(crate) async fn keep_verdict(db: &crate::db::Db, source: &str, volume_id: &str, classified: &Classified, evidence: &str) {
    let kept_by = match classified.source.as_str() {
        "PUBLISHER" | "CONCEPT" | "WESTERN" => classified.source.as_str(),
        "NONE" => "DISCOVER",
        // beta.071: a scan's title AniList didn't answer for, or wasn't asked about.
        "ANILIST" if classified.verdict == "UNKNOWN" => "ANILIST",
        _ => return,
    };
    if volume_id.is_empty() || volume_id == "0" {
        return;
    }
    let evidence: String = evidence.chars().take(200).collect();
    let guard = if classified.verdict == "UNKNOWN" { r#" AND source <> 'ADMIN' AND verdict = 'UNKNOWN'"# } else { r#" AND source <> 'ADMIN'"# };
    let now = db.now_utc_ts_expr();
    let update = format!(r#"UPDATE "MangaVerdict" SET verdict = $3, source = $4, evidence = $5, "checkedAt" = {now} WHERE "metadataSource" = $1 AND "volumeId" = $2{guard}"#);
    // Only the dialect's "now" and a fixed guard are formatted in; every value is bound.
    let updated = sqlx::query(sqlx::AssertSqlSafe(update))
        .bind(source).bind(volume_id).bind(classified.verdict).bind(kept_by).bind(&evidence)
        .execute(&db.pool).await;
    match updated {
        Ok(r) if r.rows_affected() > 0 => {}
        Ok(_) => {
            // No row it may replace: insert, and let a row that exists (ADMIN, or decided) stand.
            let insert = format!(r#"INSERT INTO "MangaVerdict" (id, "metadataSource", "volumeId", verdict, source, evidence, "checkedAt") VALUES ($1, $2, $3, $4, $5, $6, {now}) ON CONFLICT ("metadataSource", "volumeId") DO NOTHING"#);
            let _ = sqlx::query(sqlx::AssertSqlSafe(insert))
                .bind(uuid::Uuid::new_v4().to_string()).bind(source).bind(volume_id).bind(classified.verdict).bind(kept_by).bind(&evidence)
                .execute(&db.pool).await;
        }
        Err(_) => {} // no table yet: nothing kept
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[derive(serde::Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Facts {
        admin: Option<String>,
        #[serde(default)]
        library_manga: bool,
        #[serde(default)]
        publisher: String,
        #[serde(default)]
        concepts: Vec<String>,
        stored: Option<Stored>,
        manga_publishers: Option<Vec<String>>,
        western_publishers: Option<Vec<String>>,
    }
    #[derive(serde::Deserialize)]
    struct Stored { verdict: String, source: String }
    #[derive(serde::Deserialize)]
    struct Case { why: String, facts: Facts, verdict: String, source: String, shown: [bool; 3] }
    #[derive(serde::Deserialize)]
    struct Table { cases: Vec<Case> }

    fn defaults(list: &[&str]) -> Vec<String> { list.iter().map(|s| s.to_string()).collect() }

    // The web app's twin (src/lib/manga-classify.ts) passes the same table (__tests__/lib/manga-classify.test.ts).
    #[test]
    fn the_shared_classifier_table_holds() {
        let t: Table = serde_json::from_str(include_str!("../tests/fixtures/manga_verdict_parity.json")).expect("manga_verdict_parity.json parses");
        assert!(t.cases.len() >= 15);
        let manga_defaults = defaults(crate::manga_detector::DEFAULT_MANGA_PUBLISHERS);
        for c in &t.cases {
            let f = MangaFacts {
                admin: c.facts.admin.clone(),
                library_manga: c.facts.library_manga,
                publisher: c.facts.publisher.clone(),
                concepts: c.facts.concepts.clone(),
                stored: c.facts.stored.as_ref().map(|s| (s.verdict.clone(), s.source.clone())),
            };
            let manga = c.facts.manga_publishers.clone().unwrap_or_else(|| manga_defaults.clone());
            let western = c.facts.western_publishers.clone().unwrap_or_else(|| defaults(crate::manga_detector::DEFAULT_WESTERN_PUBLISHERS));
            let got = classify(&f, &manga, &western);
            assert_eq!((got.verdict, got.source.as_str()), (c.verdict.as_str(), c.source.as_str()), "{}", c.why);
            let allowed = ["viz media".to_string()];
            let shows = |mode: &str| {
                let cfg_allows = |is_manga: bool| -> bool {
                    if !is_manga { return true; }
                    match mode { "HIDE_ALL" => false, "ALLOWED_ONLY" => allowed.iter().any(|a| f.publisher.to_lowercase().contains(a.as_str())), _ => true }
                };
                cfg_allows(got.verdict == "MANGA")
            };
            assert_eq!([shows("HIDE_ALL"), shows("ALLOWED_ONLY"), shows("SHOW_ALL")], c.shown, "{} (shown per mode)", c.why);
        }
    }

    /// A scratch database with the Series and MangaVerdict columns these read and write, in Prisma's
    /// SQLite types (BOOLEAN, DATETIME stored as epoch-ms).
    pub(crate) async fn scratch_with_verdicts() -> crate::db::Db {
        let dir = std::env::temp_dir().join(format!("omnibus_verdict_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("verdict.db");
        std::fs::File::create(&file).unwrap();
        let db = crate::db::Db::connect(&format!("file:{}", file.to_string_lossy().replace('\\', "/")), 2).await.unwrap();
        sqlx::query(r#"CREATE TABLE "Series" (id TEXT PRIMARY KEY, "metadataSource" TEXT NOT NULL, "metadataId" TEXT, "isManga" BOOLEAN NOT NULL DEFAULT false, "isMangaSource" TEXT)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE TABLE "MangaVerdict" (id TEXT PRIMARY KEY, "metadataSource" TEXT NOT NULL, "volumeId" TEXT NOT NULL, verdict TEXT NOT NULL, source TEXT NOT NULL, "mangaType" TEXT, evidence TEXT, "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)"#).execute(&db.pool).await.unwrap();
        sqlx::query(r#"CREATE UNIQUE INDEX "MangaVerdict_metadataSource_volumeId_key" ON "MangaVerdict"("metadataSource", "volumeId")"#).execute(&db.pool).await.unwrap();
        db
    }

    pub(crate) async fn verdict_row(db: &crate::db::Db, source: &str, id: &str) -> Option<(String, String, String)> {
        sqlx::query(r#"SELECT verdict, source, COALESCE(evidence, '') AS evidence FROM "MangaVerdict" WHERE "metadataSource" = $1 AND "volumeId" = $2"#)
            .bind(source).bind(id).fetch_optional(&db.pool).await.unwrap()
            .map(|r| (r.get("verdict"), r.get("source"), r.get("evidence")))
    }

    #[tokio::test]
    async fn the_library_and_kept_verdicts_become_facts() {
        let db = scratch_with_verdicts().await;
        for (id, vid, manga, by) in [("s1", "10", 1, None), ("s2", "20", 0, Some("ADMIN")), ("s3", "30", 1, Some("ADMIN")), ("s4", "40", 0, None)] {
            sqlx::query(r#"INSERT INTO "Series" (id, "metadataSource", "metadataId", "isManga", "isMangaSource") VALUES ($1, 'COMICVINE', $2, $3, $4)"#)
                .bind(id).bind(vid).bind(manga).bind(by).execute(&db.pool).await.unwrap();
        }
        for (vid, verdict, by) in [("50", "MANGA", "ADMIN"), ("60", "MANGA", "ANILIST"), ("70", "UNKNOWN", "DISCOVER")] {
            sqlx::query(r#"INSERT INTO "MangaVerdict" (id, "metadataSource", "volumeId", verdict, source) VALUES ($1, 'COMICVINE', $2, $3, $4)"#)
                .bind(uuid::Uuid::new_v4().to_string()).bind(vid).bind(verdict).bind(by).execute(&db.pool).await.unwrap();
        }
        let ids: Vec<String> = ["10", "20", "30", "40", "50", "60", "70", "80"].iter().map(|s| s.to_string()).collect();
        let known = KnownVolumes::load(&db.pool, "COMICVINE", &ids).await;

        assert!(known.facts("10", "", vec![]).library_manga);
        assert_eq!(known.facts("20", "", vec![]).admin.as_deref(), Some("COMIC"), "an admin's comic flag is the admin's word");
        assert_eq!(known.facts("30", "", vec![]).admin.as_deref(), Some("MANGA"));
        assert_eq!(known.facts("40", "", vec![]), MangaFacts::default(), "a comic flag that isn't the admin's says nothing");
        assert_eq!(known.facts("50", "", vec![]).admin.as_deref(), Some("MANGA"));
        assert_eq!(known.facts("60", "", vec![]).stored, Some(("MANGA".into(), "ANILIST".into())));
        assert_eq!(known.facts("80", "Marvel", vec![]).publisher, "Marvel");
        // Another provider's ids never leak in.
        assert_eq!(KnownVolumes::load(&db.pool, "METRON", &ids).await.facts("10", "", vec![]), MangaFacts::default());
    }

    #[tokio::test]
    async fn a_database_without_the_tables_knows_nothing_and_keeps_nothing() {
        let db = crate::service_pause::tests::scratch_with_settings().await;
        let known = KnownVolumes::load(&db.pool, "COMICVINE", &["10".to_string()]).await;
        assert_eq!(known.facts("10", "", vec![]), MangaFacts::default());
        keep_verdict(&db, "COMICVINE", "10", &Classified { verdict: "MANGA", source: "PUBLISHER".into() }, "x").await;
    }

    #[tokio::test]
    async fn a_kept_verdict_follows_the_rules() {
        let db = scratch_with_verdicts().await;
        let manga = Classified { verdict: "MANGA", source: "PUBLISHER".into() };
        let comic = Classified { verdict: "COMIC", source: "WESTERN".into() };
        let unknown = Classified { verdict: "UNKNOWN", source: "NONE".into() };

        keep_verdict(&db, "COMICVINE", "10", &unknown, "nothing on Discover said manga").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "10").await, Some(("UNKNOWN".into(), "DISCOVER".into(), "nothing on Discover said manga".into())));
        keep_verdict(&db, "COMICVINE", "10", &manga, "publisher \"VIZ Media\" (Discover)").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "10").await.unwrap().0, "MANGA", "a decided verdict replaces an UNKNOWN");
        keep_verdict(&db, "COMICVINE", "10", &unknown, "x").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "10").await.unwrap().0, "MANGA", "an UNKNOWN never replaces a decided verdict");

        sqlx::query(r#"INSERT INTO "MangaVerdict" (id, "metadataSource", "volumeId", verdict, source) VALUES ('a', 'COMICVINE', '20', 'MANGA', 'ADMIN')"#).execute(&db.pool).await.unwrap();
        keep_verdict(&db, "COMICVINE", "20", &comic, "x").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "20").await.unwrap().1, "ADMIN", "an ADMIN row is never replaced");

        // Only the sync's own decisions are kept: never ADMIN, SERIES or a kept verdict echoed back, never id "0".
        keep_verdict(&db, "COMICVINE", "30", &Classified { verdict: "MANGA", source: "SERIES".into() }, "x").await;
        keep_verdict(&db, "COMICVINE", "31", &Classified { verdict: "MANGA", source: "ANILIST".into() }, "x").await;
        // beta.071: a scan's undecided title is kept as AniList's, so the fill job asks about it whatever Discover hides.
        keep_verdict(&db, "COMICVINE", "32", &Classified { verdict: "UNKNOWN", source: "ANILIST".into() }, "not asked").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "32").await, Some(("UNKNOWN".into(), "ANILIST".into(), "not asked".into())));
        keep_verdict(&db, "COMICVINE", "0", &manga, "x").await;
        assert_eq!(verdict_row(&db, "COMICVINE", "30").await, None);
        assert_eq!(verdict_row(&db, "COMICVINE", "31").await, None);
        assert_eq!(verdict_row(&db, "COMICVINE", "0").await, None);
        // The web app reads checkedAt through Prisma: it is stored as epoch-ms on SQLite.
        let at: i64 = sqlx::query_scalar(r#"SELECT CAST("checkedAt" AS INTEGER) FROM "MangaVerdict" WHERE "volumeId" = '10'"#).fetch_one(&db.pool).await.unwrap();
        assert!(at > 1_700_000_000_000, "checkedAt {at} is epoch milliseconds");
    }
}
