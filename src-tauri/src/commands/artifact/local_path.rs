//! What a document is allowed to point at on this machine.
//!
//! Preview renderers turn text a document supplied into a path the pane
//! will open. They share the rules for refusing a path that climbs out
//! of its own root, a Windows device name, an alternate data stream, and a
//! target that names another machine. The rules lived in each renderer, written
//! out twice, with a comment in each saying the duplication was deliberate.
//!
//! That reasoning does not survive contact with a fix. A loophole closed in one
//! copy stays open in the other, and nothing fails when they drift — the tests
//! for each renderer keep passing against their own copy. One module, one set
//! of rules, and each renderer keeps its own tests over the shared code.

use std::path::{Component, Path, PathBuf};

use super::path_resolve::decode_file_uri;

/// Whether a target begins with two separators in any mix of slashes.
///
/// `\\server\share` and `//host/x` reach another machine, and `/\x` is the same
/// thing spelled to slip past a check that only looks for one of them. Loading
/// one as a picture is enough to send the reader's credentials there, with no
/// click involved.
pub(super) fn starts_with_two_separators(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && matches!(bytes[0], b'/' | b'\\') && matches!(bytes[1], b'/' | b'\\')
}

/// Keep a file URL's authority as a UNC prefix so it goes through the same
/// local-host check as a bare path. Keep the leading slash of a hostless URL
/// too: another slash (even encoded) can make a UNC path.
/// This also accepts trailing prose for the drive check. Validate each
/// actual path separately before touching the file system.
pub(crate) fn decode_link_candidate(target: &str) -> String {
    match target.split_once("://") {
        Some((scheme, path)) if scheme.eq_ignore_ascii_case("file") => {
            let mut decoded = decode_file_uri(path);
            if !path.starts_with('/') {
                decoded.insert_str(0, "//");
            } else if cfg!(windows)
                && matches!(decoded.as_bytes(), [b'/', drive, b':', ..] if drive.is_ascii_alphabetic())
            {
                decoded.remove(0);
            }
            decoded
        }
        _ => decode_file_uri(target),
    }
}

pub(crate) fn decode_local_file_target(target: &str) -> Option<String> {
    let decoded = decode_link_candidate(target);
    is_local_file_target(&decoded).then_some(decoded)
}

fn has_local_windows_prefix(value: &str) -> bool {
    if !starts_with_two_separators(value) {
        return true;
    }
    // Only a rooted drive may follow the verbatim prefix. In particular,
    // verbatim UNC and device namespaces must not reach a file lookup.
    if let Some(rest) = value.strip_prefix(r"\\?\") {
        return matches!(rest.as_bytes(), [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic());
    }
    // Compare the entire host, never a prefix of a longer server name.
    value[2..]
        .split_once(['/', '\\'])
        .is_some_and(|(host, _)| is_wsl_host(host))
}

pub(super) fn is_wsl_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("wsl$") || host.eq_ignore_ascii_case("wsl.localhost")
}

/// Background link detection checks a terminal candidate before it knows
/// exactly where the path ends. Never probe a server to find that boundary.
pub(crate) fn has_local_prefix(value: &str) -> bool {
    if cfg!(windows) {
        has_local_windows_prefix(value)
    } else {
        !starts_with_two_separators(value)
    }
}

/// Check the spelling that will actually reach the file system, including
/// after any repairs to a path copied from terminal output.
pub(super) fn is_local_file_target(value: &str) -> bool {
    has_local_prefix(value) && !value.contains("://") && has_safe_components(Path::new(value))
}

fn has_safe_components(path: &Path) -> bool {
    path.components().all(|component| match component {
        Component::Normal(segment) => is_safe_path_segment(&segment.to_string_lossy()),
        _ => true,
    })
}

/// Only an explicit file action can use an ordinary Windows share. The server
/// and share live in the prefix, outside the normal path components.
pub(super) fn document_share(path: &Path) -> Option<(&str, &str)> {
    checked_share(path, false)
}

// Only canonicalization can supply a verbatim UNC identity.
fn checked_share(path: &Path, canonical: bool) -> Option<(&str, &str)> {
    let Component::Prefix(prefix) = path.components().next()? else {
        return None;
    };
    let (server, share) = match prefix.kind() {
        std::path::Prefix::UNC(server, share) => (server, share),
        std::path::Prefix::VerbatimUNC(server, share) if canonical => (server, share),
        _ => return None,
    };
    let (server, share) = (server.to_str()?, share.to_str()?);
    for name in [server, share] {
        if name.trim_matches([' ', '.']).is_empty()
            || name.contains(['?', '*', '"', '<', '>', '|'])
            || !is_safe_path_segment(name)
        {
            return None;
        }
    }
    if ["pipe", "mailslot", "ipc$"]
        .iter()
        .any(|s| share.eq_ignore_ascii_case(s))
    {
        return None;
    }
    has_safe_components(path).then_some((server, share))
}

#[cfg(windows)]
pub(super) fn resolved_document_share(path: &Path) -> Option<(&str, &str)> {
    checked_share(path, true)
}

#[cfg(windows)]
pub(super) fn same_document_share(original: (&str, &str), resolved: &Path) -> bool {
    resolved_document_share(resolved).is_some_and(|(server, share)| {
        (server.eq_ignore_ascii_case(original.0) || is_wsl_host(server) && is_wsl_host(original.0))
            && share.eq_ignore_ascii_case(original.1)
    })
}

/// Resolves `.` and `..` without touching the disk, and refuses a path that
/// climbs above its own root or names a Windows device.
///
/// Lexical on purpose: asking the file system would follow links and would
/// answer differently depending on what happens to exist, so what a document
/// may reach would stop being decidable from the document alone.
pub(super) fn normalize_local_path(path: &Path) -> Option<PathBuf> {
    let mut normalized = PathBuf::new();
    let mut depth = 0usize;
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if depth == 0 {
                    continue;
                }
                normalized.pop();
                depth -= 1;
            }
            Component::Normal(segment) => {
                if !is_safe_path_segment(&segment.to_string_lossy()) {
                    return None;
                }
                normalized.push(segment);
                depth += 1;
            }
        }
    }
    (!normalized.as_os_str().is_empty()).then_some(normalized)
}

#[cfg(windows)]
pub(super) fn is_safe_path_segment(segment: &str) -> bool {
    // A colon here is an alternate data stream or a drive relative path, and a
    // reserved name is a device: opening either would not be reading a file.
    if segment.contains(':') {
        return false;
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    let is_numbered_device = |prefix: &str| {
        stem.strip_prefix(prefix)
            .is_some_and(|rest| rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit())
    };
    !(is_numbered_device("COM") || is_numbered_device("LPT"))
}

#[cfg(not(windows))]
pub(super) fn is_safe_path_segment(segment: &str) -> bool {
    !segment.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_separators_are_found_in_every_mix_of_slashes() {
        for value in [r"\\server\share", "//host/x", r"/\x", r"\/x"] {
            assert!(starts_with_two_separators(value), "{value}");
        }
        for value in ["/x", r"\x", "x", "", "/"] {
            assert!(!starts_with_two_separators(value), "{value}");
        }
    }

    #[test]
    fn wsl_dollar_share_is_local_only_on_windows() {
        for path in [
            r"\\wsl$\Ubuntu\home\a.md",
            "//WsL$/Ubuntu/a.pdf",
            r"\/WSL$/Ubuntu\a.png",
        ] {
            assert!(has_local_windows_prefix(path), "{path}");
            assert_eq!(is_local_file_target(path), cfg!(windows), "{path}");
        }
    }

    #[test]
    fn wsl_localhost_share_is_local_only_on_windows() {
        for path in [
            r"\\wsl.localhost\Ubuntu\home\a.md",
            "//WSL.LocalHost/Ubuntu/a.html",
            r"/\Wsl.localhost/Ubuntu\a.png",
        ] {
            assert!(has_local_windows_prefix(path), "{path}");
            assert_eq!(is_local_file_target(path), cfg!(windows), "{path}");
        }
    }

    #[test]
    fn verbatim_drive_is_local_only_on_windows() {
        for path in [r"\\?\X:\docs\a.png", r"\\?\c:\docs\a.md"] {
            assert!(has_local_windows_prefix(path), "{path}");
            assert_eq!(is_local_file_target(path), cfg!(windows), "{path}");
        }
    }

    #[test]
    fn remote_hosts_and_wsl_lookalikes_stay_blocked() {
        for path in [
            r"\\host\share\a.png",
            "//host/share/a.pdf",
            r"\\wsl$.example\Ubuntu\a.md",
            "//wsl.localhost.example/Ubuntu/a.md",
            r"\\wsl.localhost@host\share\a.png",
            r"\\wsl$",
            "//wsl.localhost",
        ] {
            assert!(!has_local_windows_prefix(path), "{path}");
            assert!(!is_local_file_target(path), "{path}");
        }
    }

    #[test]
    fn verbatim_unc_and_non_drive_devices_stay_blocked() {
        for path in [
            r"\\?\UNC\host\share\a.png",
            r"\\?\UNC\wsl$\Ubuntu\a.md",
            "//?/unc/host/share/a.pdf",
            r"\\?\GLOBALROOT\Device\a.png",
            r"\\.\C:\a.png",
            r"\\?\1:\a.png",
            r"\\?\XY:\a.png",
            r"\\?\C:relative.png",
        ] {
            assert!(!has_local_windows_prefix(path), "{path}");
            assert!(!is_local_file_target(path), "{path}");
        }
    }

    #[test]
    fn preview_targets_reject_hosts_and_encoded_shares() {
        for target in [
            "https://host/share/a.html",
            "docs/a.md and https://host/share/a.html",
            "file://host/share/a.html",
            "FILE://%68ost/share/a.md",
            "file://%2Fhost/share/a.pdf",
            "file:%2F%2Fhost/share/a.pdf",
            "%2F%5Chost/share/a.html",
        ] {
            assert!(decode_local_file_target(target).is_none(), "{target}");
        }
    }

    #[test]
    fn local_file_targets_are_decoded_once() {
        assert_eq!(
            decode_local_file_target("pictures/photo%2520one.png").as_deref(),
            Some("pictures/photo%20one.png")
        );
        let (uri, path) = if cfg!(windows) {
            ("file:///C%3A/docs/a%20b.md", "C:/docs/a b.md")
        } else {
            ("file:///tmp/a%20b.md", "/tmp/a b.md")
        };
        assert_eq!(decode_local_file_target(uri).as_deref(), Some(path));
    }

    #[test]
    fn a_path_cannot_climb_out_of_its_own_root() {
        let climbed = normalize_local_path(Path::new("a/../../b")).expect("a path is left");
        assert!(!climbed.to_string_lossy().contains(".."));
        assert!(climbed.to_string_lossy().ends_with("b"));
    }

    #[test]
    fn dot_segments_are_resolved_without_the_disk() {
        let path = normalize_local_path(Path::new("a/./b/../c")).expect("a path is left");
        let spelling = path.to_string_lossy().replace('\\', "/");
        assert_eq!(spelling, "a/c");
    }

    #[test]
    fn an_empty_path_is_not_a_path() {
        assert!(normalize_local_path(Path::new("")).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn a_device_name_and_a_stream_are_refused() {
        for segment in ["CON", "con", "NUL.txt", "COM1", "lpt9", "file:stream", "CONIN$"] {
            assert!(!is_safe_path_segment(segment), "{segment}");
        }
        for segment in ["report.html", "COM", "COM10", "CONSOLE", "nullify.txt"] {
            assert!(is_safe_path_segment(segment), "{segment}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_device_name_anywhere_in_a_path_refuses_the_whole_path() {
        assert!(normalize_local_path(Path::new(r"C:\docs\NUL\x.png")).is_none());
    }
}
