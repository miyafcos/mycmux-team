//! Local dashboard attachments. The webview supplies image bytes, never a destination.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use crate::ipc_caller::TrustedAppCaller;

const MAX_BYTES: usize = 10 * 1024 * 1024;
const BAD_IMAGE: &str = "PNG、JPEG、WebP、GIF の画像を選んでください。";
const TOO_LARGE: &str = "画像は1枚10 MBまでです。";
const BAD_FOLDER: &str = "画像の保存先を確認できません。";

pub(crate) fn decode_image(mime: &str, data: &str) -> Result<(&'static str, Vec<u8>), String> {
    if data.len() > MAX_BYTES.div_ceil(3) * 4 { return Err(TOO_LARGE.into()); }
    let bytes = STANDARD.decode(data).map_err(|_| BAD_IMAGE)?;
    if bytes.len() > MAX_BYTES { return Err(TOO_LARGE.into()); }
    let extension = match mime {
        "image/png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => "png",
        "image/jpeg" if bytes.starts_with(b"\xff\xd8\xff") => "jpg",
        "image/webp" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => "webp",
        "image/gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => "gif",
        _ => return Err(BAD_IMAGE.into()),
    };
    let size = imagesize::blob_size(&bytes).map_err(|_| BAD_IMAGE)?;
    if size.width == 0 || size.height == 0 { return Err(BAD_IMAGE.into()); }
    Ok((extension, bytes))
}

fn io_error(error: std::io::Error) -> String {
    format!("画像を保存できませんでした。{error}")
}

// Check each directory before creating its child. A redirected attachments
// folder (including a Windows junction) must not cause a write elsewhere.
fn child_directory(parent: &Path, name: &str) -> Result<PathBuf, String> {
    let dir = parent.join(name);
    match fs::create_dir(&dir) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(io_error(e)),
        _ => {}
    }
    let meta = fs::symlink_metadata(&dir).map_err(io_error)?;
    if !meta.is_dir() || meta.file_type().is_symlink()
        || dir.canonicalize().map_err(io_error)? != parent.canonicalize().map_err(io_error)?.join(name)
    {
        return Err(BAD_FOLDER.into());
    }
    Ok(dir)
}

fn save(runtime: &Path, day: &str, mime: &str, data: &str) -> Result<String, String> {
    if !runtime.is_absolute() || day.len() != 8 || !day.bytes().all(|b| b.is_ascii_digit()) {
        return Err(BAD_FOLDER.into());
    }
    let (ext, bytes) = decode_image(mime, data)?;
    fs::create_dir_all(runtime).map_err(io_error)?;
    let root = child_directory(runtime, "attachments")?;
    let folder = child_directory(&root, day)?;
    let path = folder.join(format!("{}.{ext}", uuid::Uuid::new_v4().simple()));
    let text = path.to_str().filter(|s| !s.chars().any(char::is_control)).ok_or(BAD_FOLDER)?;
    let expected = runtime.canonicalize().map_err(io_error)?.join("attachments").join(day);
    write_image(&path, &expected, &bytes)?;
    Ok(text.to_owned())
}

fn write_image(path: &Path, expected: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(io_error)?;
    let error = match path.canonicalize() {
        Ok(actual) if actual.parent() == Some(expected) => {
            file.write_all(bytes).map_err(io_error)?;
            return file.sync_all().map_err(io_error);
        }
        Ok(_) => BAD_FOLDER.to_owned(),
        Err(error) => io_error(error),
    };
    // create_new succeeded, but the parent changed or could not be verified.
    // Close our empty file before removing it, including on Windows.
    drop(file);
    if let Err(error) = fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(io_error(error));
        }
    }
    Err(error)
}

#[tauri::command]
pub async fn save_dashboard_attachment(_trusted: TrustedAppCaller, mime: String, data: String) -> Result<String, String> {
    crate::util::task::run_blocking("save_dashboard_attachment", move || {
        let home = dirs::home_dir().ok_or(BAD_FOLDER)?;
        let runtime = crate::test_profile::runtime_dir_from(home);
        save(&runtime, &chrono::Local::now().format("%Y%m%d").to_string(), &mime, &data)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=";
    const DAY: &str = "20261216";

    #[test]
    fn saves_unique_absolute_paths_below_the_day_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join(".mycmux");
        let a = PathBuf::from(save(&root, DAY, "image/png", PNG).unwrap());
        let b = PathBuf::from(save(&root, DAY, "image/png", PNG).unwrap());
        assert_ne!(a, b);
        assert!(a.is_absolute());
        assert_eq!(a.parent().unwrap(), root.join("attachments").join(DAY));
        assert_eq!(a.extension().unwrap(), "png");
        assert_eq!(fs::read(a).unwrap(), STANDARD.decode(PNG).unwrap());
    }

    #[test]
    fn removes_only_the_new_file_when_the_day_folder_has_changed() {
        // Simulate a redirected day folder after validation without a racy symlink swap.
        let expected = tempfile::tempdir().unwrap();
        let actual = tempfile::tempdir().unwrap();
        let path = actual.path().join("image.png");
        let day = expected.path().canonicalize().unwrap();
        assert_eq!(write_image(&path, &day, b"data").unwrap_err(), BAD_FOLDER);
        assert!(!path.exists());

        fs::write(&path, b"existing").unwrap();
        assert!(write_image(&path, &day, b"data").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"existing");
    }

    #[test]
    fn rejects_path_components_bad_extensions_and_mismatched_bytes_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        for day in ["../other", "2026/121", "20261216/..", ""] {
            assert!(save(dir.path(), day, "image/png", PNG).is_err());
        }
        for mime in ["png", "image/../png", "image/png.exe", "image/svg+xml", "image/jpeg", "image/webp", "image/gif"] {
            assert!(save(dir.path(), DAY, mime, PNG).is_err());
        }
        assert!(decode_image("image/png", "not base64").is_err());
        assert!(decode_image("image/png", &STANDARD.encode(b"\x89PNG\r\n\x1a\n")).is_err());
        assert_eq!(decode_image("image/png", &"A".repeat(MAX_BYTES.div_ceil(3) * 4 + 1)).unwrap_err(), TOO_LARGE);
        assert!(!dir.path().join("attachments").exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_redirected_day_folder() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let root = child_directory(dir.path(), "attachments").unwrap();
        std::os::unix::fs::symlink(other.path(), root.join(DAY)).unwrap();
        assert_eq!(save(dir.path(), DAY, "image/png", PNG).unwrap_err(), BAD_FOLDER);
        assert_eq!(other.path().read_dir().unwrap().count(), 0);
    }
}
