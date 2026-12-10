//! Private, bounded records for a single trial profile's coordinator.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use super::ownership::Denial;

const VERSION: u32 = 1;
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Document<T> {
    version: u32,
    data: T,
}

pub(super) struct Durable<T> {
    path: PathBuf,
    data: T,
    unavailable: bool,
    document_required: bool,
}

impl<T: Clone + Default + DeserializeOwned + Serialize> Durable<T> {
    pub(super) fn open(path: &Path) -> Result<Self, Denial> {
        Self::load(path, false)
    }

    pub(super) fn open_existing(path: &Path) -> Result<Self, Denial> {
        Self::load(path, true)
    }

    fn load(path: &Path, required: bool) -> Result<Self, Denial> {
        let data = read(path)?;
        if required && data.is_none() {
            return Err(Denial::Storage);
        }
        Ok(Self {
            path: path.to_owned(), document_required: data.is_some(),
            data: data.unwrap_or_default(), unavailable: false,
        })
    }

    pub(super) fn reload(&mut self) -> Result<(), Denial> {
        self.unavailable = true;
        let data = read(&self.path)?;
        if self.document_required && data.is_none() {
            return Err(Denial::Storage);
        }
        self.document_required |= data.is_some();
        self.data = data.unwrap_or_default();
        self.unavailable = false;
        Ok(())
    }

    pub(super) fn get(&self) -> Result<&T, Denial> {
        if self.unavailable { Err(Denial::Storage) } else { Ok(&self.data) }
    }

    pub(super) fn update<R>(
        &mut self,
        change: impl FnOnce(&mut T) -> Result<R, Denial>,
    ) -> Result<R, Denial> {
        let mut proposed = self.get()?.clone();
        let result = change(&mut proposed)?;
        let document = Document { version: VERSION, data: &proposed };
        let bytes = serde_json::to_vec(&document).map_err(|_| Denial::Storage)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(Denial::Capacity);
        }
        if persist(&self.path, &bytes).is_err() {
            // A failure can occur after replacement. Freeze until the
            // coordinator has re-read the authoritative contents.
            self.unavailable = true;
            return Err(Denial::Storage);
        }
        self.data = proposed;
        self.document_required = true;
        Ok(result)
    }
}

fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, Denial> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        _ => return Err(Denial::Storage),
    }
    let mut bytes = Vec::new();
    File::open(path).and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| Denial::Storage)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(Denial::Storage);
    }
    let document: Document<T> = serde_json::from_slice(&bytes).map_err(|_| Denial::Storage)?;
    if document.version != VERSION {
        return Err(Denial::Storage);
    }
    Ok(Some(document.data))
}

fn persist(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut candidate = tempfile::NamedTempFile::new_in(parent)?;
    candidate.write_all(bytes)?;
    candidate.as_file().sync_all()?;
    candidate.persist(path).map_err(|error| error.error)?;
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(())
}
