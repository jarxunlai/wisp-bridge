use super::*;

// Restrict trimming to known publisher asset path segments. DOI suffixes can contain '/'.
pub(super) fn parent_doi(raw: &str) -> &str {
    let lower = raw.to_ascii_lowercase();
    let end = ["/mediaobjects/", "/attachment/", "/suppl_file/"]
        .iter()
        .filter_map(|part| lower.find(part))
        .min()
        .unwrap_or(raw.len());
    &raw[..end]
}

pub(super) fn asset_title(raw: &str) -> bool {
    let t = raw.trim().to_ascii_lowercase();
    let stem = t.strip_suffix(".pdf").unwrap_or(&t);
    if matches!(
        stem,
        "showpdf"
            | "show pdf"
            | "download"
            | "downloadpdf"
            | "main"
            | "fulltext"
            | "attachment"
            | "pdfdirect"
            | "pdfft"
            | "epdf"
            | "article-pdf"
            | "supplement"
            | "untitled"
            | "pdf"
            | "pdf document"
            | "document"
            | "content"
            | "security verification"
    ) {
        return true;
    }
    let alpha = stem.bytes().take_while(u8::is_ascii_alphabetic).count();
    let suffix = &stem[alpha..];
    let code = (2..=5).contains(&alpha)
        && (3..=6).contains(&suffix.len())
        && suffix.bytes().all(|x| x.is_ascii_digit());
    code || (stem.contains("moesm") && !stem.contains(' '))
        || (stem.starts_with("mmc") && suffix.starts_with(|c: char| c.is_ascii_digit()))
        || (stem.starts_with('s')
            && stem.len() >= 14
            && stem
                .bytes()
                .skip(1)
                .all(|c| c.is_ascii_digit() || b"()-".contains(&c)))
}

pub(super) fn attachment_url(raw: &str) -> bool {
    Url::parse(raw).is_ok_and(|u| {
        let path = u.path().to_ascii_lowercase();
        ["/mediaobjects/", "/attachment/", "/suppl_file/", "/esm/"]
            .iter()
            .any(|p| path.contains(p))
    })
}

pub(super) fn check_match(found: &Value, args: &Value, expected: &str) -> Result<()> {
    let p = &found["paper"];
    if !expected.is_empty() && p["id"].as_str() != Some(expected) {
        bail!("原文献与当前匹配结果不一致，请刷新后重新确认目标库和论文。");
    }
    if !p.is_null() {
        for key in ["doi", "pmid"] {
            if let (Some(a), Some(b)) = (args[key].as_str(), p[key].as_str())
                && !b.is_empty()
                && !a.eq_ignore_ascii_case(b)
            {
                bail!("查询到的文献标识与本页不同，请核对 DOI 或 PMID。");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_file_identifiers_and_preserves_real_doi_suffixes() {
        for t in [
            "showPdf",
            "main.pdf",
            "demo123",
            "test456",
            "99999_2025_0001_MOESM1_ESM",
            "mmc3.pdf",
        ] {
            assert!(build_find_args("test", "", "", t).is_none(), "{t}");
        }
        let args =
            build_find_args("test", "10.9999/paper/MediaObjects/item", "", "showPdf").unwrap();
        assert_eq!(args["doi"], "10.9999/paper");
        assert!(args["title"].is_null());
        assert_eq!(clean_doi_param("10.9999/abc/def"), "10.9999/abc/def");
        assert!(build_find_args("test", "", "", "微信学习法").is_some());
        assert!(attachment_url(
            "https://example.org/esm/art%3A10.9999%2Fx/MediaObjects/fig.pdf"
        ));
    }

    #[test]
    fn stale_or_conflicting_matches_are_rejected() {
        let args = json!({"doi":"10.9999/abc"});
        let found = json!({"paper":{"id":"one","doi":"10.9999/ABC"}});
        assert!(check_match(&found, &args, "one").is_ok());
        assert!(check_match(&found, &args, "two").is_err());
        assert!(check_match(&Value::Null, &args, "one").is_err());
        assert!(check_match(&found, &json!({"doi":"10.9999/xyz"}), "").is_err());
    }
}
