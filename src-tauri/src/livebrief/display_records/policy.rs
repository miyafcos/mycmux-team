use std::ffi::OsStr;

pub(crate) fn enabled_for(active: bool, opt_in: Option<&OsStr>) -> bool {
    active && opt_in == Some(OsStr::new("1"))
}

pub(crate) fn matches_binding(
    kind: &str,
    id: &str,
    trusted: Option<(&str, &str)>,
    mapped: Option<(&str, &str)>,
) -> bool {
    matches!(kind, "claude" | "claude-codex" | "codex")
        && !id.is_empty()
        && trusted == Some((kind, id))
        && mapped == Some((kind, id))
}

pub(crate) fn matches_name(kind: &str, id: &str, name: &str) -> bool {
    match kind {
        "claude" | "claude-codex" => name == format!("{id}.jsonl"),
        // The caller validates the complete UUID. A suffix of another ID is not a match.
        "codex" => name.starts_with("rollout-") && name.ends_with(&format!("-{id}.jsonl")),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_one_in_a_profile_enables_live_records() {
        assert!(!enabled_for(false, Some(OsStr::new("1"))));
        assert!(!enabled_for(true, None));
        for value in ["", "0", "true", " 1", "1 ", "01"] {
            assert!(!enabled_for(true, Some(OsStr::new(value))));
        }
        assert!(enabled_for(true, Some(OsStr::new("1"))));
    }

    #[test]
    fn both_live_identity_and_mapping_must_match() {
        for kind in ["claude", "claude-codex", "codex"] {
            let exact = Some((kind, "example"));
            assert!(matches_binding(kind, "example", exact, exact));
            for other in [None, Some(("other", "example")), Some((kind, "example2"))] {
                assert!(!matches_binding(kind, "example", exact, other));
                assert!(!matches_binding(kind, "example", other, exact));
            }
        }
        assert!(!matches_binding(
            "grok",
            "x",
            Some(("grok", "x")),
            Some(("grok", "x"))
        ));
    }

    #[test]
    fn exact_record_name_for_each_adapter() {
        let id = "aaaaaaaa-1111-4222-8333-000000000000";
        for kind in ["claude", "claude-codex"] {
            assert!(matches_name(kind, id, &format!("{id}.jsonl")));
            assert!(!matches_name(kind, id, &format!("foreign-{id}.jsonl")));
            assert!(!matches_name(kind, id, &format!("{id}1.jsonl")));
        }
        assert!(matches_name(
            "codex",
            id,
            &format!("rollout-2026-01-02T03-04-05-{id}.jsonl")
        ));
        assert!(!matches_name("codex", id, &format!("rollout-x{id}.jsonl")));
        assert!(!matches_name(
            "codex",
            id,
            &format!("rollout-{id}.jsonl.old")
        ));
    }
}
