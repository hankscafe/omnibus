//! The ComicInfo `<Manga>` value for a series (Series.mangaType, beta.036). Series.isManga still
//! decides whether a series is manga at all; the type only picks the reading direction. No type is
//! today's value - right-to-left - so nothing changes for a series until it has one. Twin of the web
//! app's src/lib/manga-type.ts (comicInfoMangaValue).
//!   MANGA, none, or a value this version doesn't know → "YesAndRightToLeft"
//!   MANHWA, MANHUA, OEL                                → "Yes" (left-to-right; OEL isn't "No": a
//!                                                        "No" read back at a rescan drops the flag)
//!   not manga                                          → "No"

pub(crate) fn comic_info_manga_value(is_manga: bool, manga_type: Option<&str>) -> &'static str {
    if !is_manga {
        return "No";
    }
    match manga_type {
        Some("MANHWA") | Some("MANHUA") | Some("OEL") => "Yes",
        _ => "YesAndRightToLeft",
    }
}

#[cfg(test)]
mod tests {
    use super::comic_info_manga_value;

    #[test]
    fn a_manga_with_no_type_reads_right_to_left_as_before_and_only_the_left_to_right_types_say_yes() {
        assert_eq!(comic_info_manga_value(false, None), "No");
        assert_eq!(comic_info_manga_value(false, Some("MANHWA")), "No");
        assert_eq!(comic_info_manga_value(true, None), "YesAndRightToLeft");
        assert_eq!(comic_info_manga_value(true, Some("MANGA")), "YesAndRightToLeft");
        assert_eq!(comic_info_manga_value(true, Some("WEBTOON")), "YesAndRightToLeft");
        assert_eq!(comic_info_manga_value(true, Some("MANHWA")), "Yes");
        assert_eq!(comic_info_manga_value(true, Some("MANHUA")), "Yes");
        assert_eq!(comic_info_manga_value(true, Some("OEL")), "Yes");
    }
}
