use std::{
    ffi::c_void,
    fs::File,
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle},
    },
    path::Path,
    ptr,
};

use ::windows::Win32::Foundation::{LocalFree, HLOCAL};
use tempfile::{Builder, NamedTempFile};

use super::DiskStamp;

const SE_FILE_OBJECT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x4;
const SE_DACL_PROTECTED: u16 = 0x1000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_ALL: u32 = 0x7;
const CREATE_NEW: u32 = 1;

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit_handle: i32,
}

#[link(name = "advapi32")]
extern "system" {
    fn GetSecurityInfo(
        handle: *mut c_void, object_type: u32, information: u32,
        owner: *mut *mut c_void, group: *mut *mut c_void, dacl: *mut *mut c_void,
        sacl: *mut *mut c_void, descriptor: *mut *mut c_void,
    ) -> u32;
    fn SetSecurityDescriptorControl(descriptor: *mut c_void, interest: u16, control: u16) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16, access: u32, sharing: u32, security: *const SecurityAttributes,
        disposition: u32, flags: u32, template: *mut c_void,
    ) -> *mut c_void;
    fn ReplaceFileW(
        destination: *const u16, replacement: *const u16, backup: *const u16, flags: u32,
        exclude: *mut c_void, reserved: *mut c_void,
    ) -> i32;
    fn MoveFileExW(source: *const u16, destination: *const u16, flags: u32) -> i32;
    fn SetFileAttributesW(path: *const u16, attributes: u32) -> i32;
}

struct SecurityDescriptor(*mut c_void);

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(HLOCAL(self.0)) };
    }
}

fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
    if units.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    units.push(0);
    Ok(units)
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

pub(super) fn tempfile_with_dacl(
    builder: &Builder<'_, '_>, parent: &Path, destination: &Path,
) -> io::Result<NamedTempFile> {
    let source = File::options().read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(destination)?;
    let metadata = source.metadata()?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut descriptor = ptr::null_mut();
    let result = unsafe {
        GetSecurityInfo(source.as_raw_handle(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            ptr::null_mut(), ptr::null_mut(), ptr::null_mut(), ptr::null_mut(), &mut descriptor)
    };
    if result != 0 {
        return Err(io::Error::from_raw_os_error(result as i32));
    }
    if descriptor.is_null() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let descriptor = SecurityDescriptor(descriptor);
    // Protect the temporary file at creation so no other reader can open it
    // under the directory's broader ACL before we write the new credentials.
    check(unsafe { SetSecurityDescriptorControl(descriptor.0, SE_DACL_PROTECTED, SE_DACL_PROTECTED) })?;
    let security = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0,
        inherit_handle: 0,
    };
    builder.make_in(parent, |path| {
        let name = wide(path)?;
        let handle = unsafe {
            CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_ALL, &security,
                CREATE_NEW, FILE_ATTRIBUTE_NORMAL, ptr::null_mut())
        };
        if handle == (-1_isize) as *mut c_void {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { File::from_raw_handle(handle) })
    })
}

pub(super) fn move_file(source: &Path, destination: &Path, flags: u32) -> io::Result<()> {
    let source = wide(source)?;
    let destination = wide(destination)?;
    check(unsafe { MoveFileExW(source.as_ptr(), destination.as_ptr(), flags) })
}

pub(super) fn replace_write_through(temp: NamedTempFile, destination: &Path, flags: u32) -> io::Result<()> {
    let mut replacement = temp.into_temp_path();
    let name = wide(&replacement)?;
    check(unsafe { SetFileAttributesW(name.as_ptr(), FILE_ATTRIBUTE_NORMAL) })?;
    move_file(&replacement, destination, flags)?;
    replacement.disable_cleanup(true);
    Ok(())
}

fn backup_matches_stamp(backup: &Path, original: DiskStamp) -> io::Result<bool> {
    let file = File::options().read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(backup)?;
    let metadata = file.metadata()?;
    Ok(metadata.is_file() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
        && DiskStamp::read(&file)? == original)
}

pub(super) fn replace_preserving_dacl(
    temp: NamedTempFile, destination: &Path, backup: &Path, original: DiskStamp,
) -> io::Result<()> {
    let mut replacement = temp.into_temp_path();
    let destination_name = wide(destination)?;
    let replacement_name = wide(&replacement)?;
    let backup_name = wide(backup)?;
    let replace = || check(unsafe {
        ReplaceFileW(destination_name.as_ptr(), replacement_name.as_ptr(), backup_name.as_ptr(), 0,
            ptr::null_mut(), ptr::null_mut())
    });
    #[cfg(test)]
    let replace = || tests::partial_replace(destination, backup).unwrap_or_else(replace);
    if let Err(error) = replace() {
        // A partial ReplaceFileW failure can put the original at the backup
        // name. Verify that version before trying the no-overwrite move.
        // The caller retains a backup that could not be restored here.
        if backup_matches_stamp(backup, original).unwrap_or(false) {
            let _ = move_file(backup, destination, super::MOVEFILE_WRITE_THROUGH);
        }
        return Err(error);
    }
    replacement.disable_cleanup(true);
    Ok(())
}

#[cfg(test)]
pub(crate) use tests::simulate_partial_replace;

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs, path::PathBuf};

    type PartialReplace = (PathBuf, Box<dyn FnOnce(&Path, &Path)>);

    thread_local! {
        static PARTIAL_REPLACE: Cell<Option<PartialReplace>> = const { Cell::new(None) };
    }

    pub(crate) fn simulate_partial_replace(destination: &Path, after_move: impl FnOnce(&Path, &Path) + 'static) {
        let destination = super::super::filesystem_write_path(destination).unwrap().into_owned();
        PARTIAL_REPLACE.set(Some((destination, Box::new(after_move))));
    }

    pub(super) fn partial_replace(destination: &Path, backup: &Path) -> Option<io::Result<()>> {
        let fixture = PARTIAL_REPLACE.take()?;
        if destination != fixture.0.as_path() {
            PARTIAL_REPLACE.set(Some(fixture));
            return None;
        }
        // Materialize the names left by a partial ReplaceFileW failure.
        fs::rename(destination, backup).unwrap();
        fixture.1(destination, backup);
        Some(Err(io::Error::from_raw_os_error(1177)))
    }

    #[test]
    fn lane_fb3_windows_partial_replace_restores_before_returning() {
        for external in [false, true] {
            let fixture = tempfile::tempdir().unwrap();
            let root = fixture.path().canonicalize().unwrap();
            let destination = root.join("auth.json");
            let rollback = tempfile::tempdir_in(&root).unwrap();
            let backup = rollback.path().join("previous");
            fs::write(&destination, b"synthetic-original").unwrap();
            let replacement = tempfile::NamedTempFile::new_in(&root).unwrap();
            fs::write(replacement.path(), b"synthetic-rotated").unwrap();
            simulate_partial_replace(&destination, move |destination, _| {
                if external {
                    fs::write(destination, b"synthetic-external").unwrap();
                }
            });

            let original = DiskStamp::read(&File::open(&destination).unwrap()).unwrap();
            let error = replace_preserving_dacl(replacement, &destination, &backup, original).unwrap_err();
            assert_eq!(error.raw_os_error(), Some(1177));
            if external {
                assert_eq!(fs::read(&destination).unwrap(), b"synthetic-external");
                assert_eq!(fs::read(&backup).unwrap(), b"synthetic-original");
            } else {
                assert_eq!(fs::read(&destination).unwrap(), b"synthetic-original",
                    "the old auth must be live before returning the OS error");
                assert!(!backup.exists());
            }
        }
    }
}
