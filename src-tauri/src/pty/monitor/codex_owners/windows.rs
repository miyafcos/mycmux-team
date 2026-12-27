use std::collections::HashMap;
use std::fs::File;
use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use windows::Wdk::Storage::FileSystem::{FileProcessIdsUsingFileInformation, NtQueryInformationFile};
use windows::Win32::Foundation::{HANDLE, STATUS_SUCCESS};
use windows::Win32::System::IO::IO_STATUS_BLOCK;

// The ULONG count is followed by a pointer-aligned array of ULONG_PTRs.
#[repr(C)]
struct ProcessIds {
    count: u32,
    ids: [usize; 512],
}

pub(super) fn holders(paths: &[PathBuf], _pids: &[u32]) -> HashMap<PathBuf, Vec<u32>> {
    let mut result = HashMap::new();
    for path in paths {
        let Ok(file) = File::open(path) else {
            continue;
        };
        let mut info = ProcessIds { count: 0, ids: [0; 512] };
        // File::open is synchronous, so neither output pointer outlives this call.
        let status = unsafe {
            NtQueryInformationFile(
                HANDLE(file.as_raw_handle()),
                &mut IO_STATUS_BLOCK::default(),
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<ProcessIds>() as u32,
                FileProcessIdsUsingFileInformation,
            )
        };
        if status == STATUS_SUCCESS {
            if let Some(ids) = info.ids.get(..info.count as usize) {
                result.insert(path.clone(), ids.iter().map(|&pid| pid as u32).collect());
            }
        }
    }
    result
}
