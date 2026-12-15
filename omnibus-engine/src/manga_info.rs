// What a manga series' MangaUpdates link says, for the files (v1.4.12-beta.050): the engine twin of
// src/lib/manga-info.ts' rules. Only a manga series with a live link (AUTO or ADMIN) and a record of this
// version has any; never a comic, never a link the admin said is NONE. The ComicInfo writer uses it only
// where the issue and the series left a field blank (metadata_writer.rs): Writer, Penciller, Genre, Web.
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct MangaInfo {
    pub url: Option<String>,
    pub authors: Vec<String>,
    pub artists: Vec<String>,
    pub genres: Vec<String>,
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|s| s.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()).unwrap_or_default()
}

pub(crate) fn parse(is_manga: bool, link_by: Option<&str>, raw: Option<&str>) -> Option<MangaInfo> {
    if !is_manga || !matches!(link_by, Some("AUTO") | Some("ADMIN")) {
        return None;
    }
    let info: Value = serde_json::from_str(raw?).ok()?;
    if info.get("v").and_then(|v| v.as_i64()) != Some(1) || info.get("title").and_then(|t| t.as_str()).is_none_or(|t| t.is_empty()) {
        return None;
    }
    Some(MangaInfo {
        url: info.get("url").and_then(|u| u.as_str()).filter(|u| u.starts_with("https://www.mangaupdates.com/")).map(String::from),
        authors: strings(&info["authors"]),
        artists: strings(&info["artists"]),
        genres: strings(&info["genres"]),
    })
}

/// The manga info of each of these series (one query). A database without the columns (an older schema,
/// a test fixture) has none.
pub(crate) async fn load(db: &crate::db::Db, series_ids: &[String]) -> std::collections::HashMap<String, MangaInfo> {
    let mut out = std::collections::HashMap::new();
    if series_ids.is_empty() {
        return out;
    }
    let sql = format!(
        r#"SELECT id, CAST("isManga" AS INTEGER) AS "isManga", "mangaLinkBy", "mangaInfo" FROM "Series" WHERE id IN ({})"#,
        crate::db::Db::in_placeholders(1, series_ids.len())
    );
    // Only placeholders are formatted in; every id is bound.
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql));
    for id in series_ids {
        q = q.bind(id);
    }
    if let Ok(rows) = q.fetch_all(&db.pool).await {
        use sqlx::Row;
        for r in rows {
            let is_manga = r.try_get::<i64, _>("isManga").is_ok_and(|v| v != 0);
            let by: Option<String> = r.try_get("mangaLinkBy").ok().flatten();
            let raw: Option<String> = r.try_get("mangaInfo").ok().flatten();
            if let Some(info) = parse(is_manga, by.as_deref(), raw.as_deref()) {
                out.insert(r.try_get::<String, _>("id").unwrap_or_default(), info);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const INFO: &str = r#"{"v":1,"title":"Berserk","url":"https://www.mangaupdates.com/series/x/berserk","authors":["MIURA Kentarou",""],"artists":["Studio Gaga"],"genres":["Action","Seinen"]}"#;

    #[test]
    fn a_manga_with_a_live_link_has_its_info() {
        for by in ["AUTO", "ADMIN"] {
            assert_eq!(parse(true, Some(by), Some(INFO)), Some(MangaInfo {
                url: Some("https://www.mangaupdates.com/series/x/berserk".into()),
                authors: vec!["MIURA Kentarou".into()],
                artists: vec!["Studio Gaga".into()],
                genres: vec!["Action".into(), "Seinen".into()],
            }));
        }
    }

    #[test]
    fn a_comic_a_dead_link_or_an_unreadable_record_has_none() {
        assert_eq!(parse(false, Some("AUTO"), Some(INFO)), None);
        assert_eq!(parse(true, Some("NONE"), Some(INFO)), None);
        assert_eq!(parse(true, Some("NOT_FOUND"), Some(r#"{"v":1,"checkedAt":1}"#)), None);
        assert_eq!(parse(true, None, Some(INFO)), None);
        assert_eq!(parse(true, Some("AUTO"), Some("{oops")), None);
        assert_eq!(parse(true, Some("AUTO"), Some(r#"{"v":2,"title":"X"}"#)), None);
        assert_eq!(parse(true, Some("AUTO"), None), None);
        let evil = INFO.replace("https://www.mangaupdates.com/series/x/berserk", "javascript:alert(1)");
        assert_eq!(parse(true, Some("AUTO"), Some(&evil)).unwrap().url, None);
    }
}
