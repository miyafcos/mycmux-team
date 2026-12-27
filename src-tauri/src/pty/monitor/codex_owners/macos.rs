use std::collections::HashMap;
use std::mem::{size_of, size_of_val, MaybeUninit};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

// Darwin's sys/proc_info.h defines vnode_fdinfo as proc_fileinfo followed by vnode_info.
const PROC_PIDFDVNODEINFO: i32 = 1;

#[repr(C)]
struct VnodeFdInfo {
    open_flags: u32,
    status: u32,
    offset: libc::off_t,
    kind: i32,
    guard_flags: u32,
    vnode: libc::vnode_info,
}

fn descriptors(pid: i32) -> Vec<libc::proc_fdinfo> {
    // A null buffer requests the size in bytes, including room for newly opened files.
    let bytes = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if bytes < libc::PROC_PIDLISTFD_SIZE {
        return Vec::new();
    }
    let empty = libc::proc_fdinfo { proc_fd: -1, proc_fdtype: 0 };
    let mut fds = vec![empty; (bytes / libc::PROC_PIDLISTFD_SIZE) as usize];
    let copied = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDLISTFDS,
            0,
            fds.as_mut_ptr().cast(),
            size_of_val(fds.as_slice()) as i32,
        )
    };
    fds.truncate((copied.max(0) / libc::PROC_PIDLISTFD_SIZE) as usize);
    fds
}

fn file_id(pid: i32, fd: i32) -> Option<(u32, u64)> {
    let mut info = MaybeUninit::<VnodeFdInfo>::uninit();
    let size = size_of::<VnodeFdInfo>() as i32;
    let copied =
        unsafe { libc::proc_pidfdinfo(pid, fd, PROC_PIDFDVNODEINFO, info.as_mut_ptr().cast(), size) };
    if copied != size {
        return None;
    }
    // Only a complete reply initializes the struct. A descriptor can close between calls.
    let stat = unsafe { info.assume_init() }.vnode.vi_stat;
    Some((stat.vst_dev, stat.vst_ino))
}

pub(super) fn holders(paths: &[PathBuf], pids: &[u32]) -> HashMap<PathBuf, Vec<u32>> {
    // The same file can be reached through different paths, e.g. /tmp and /private/tmp.
    let files: HashMap<_, _> = paths
        .iter()
        .filter_map(|path| {
            let meta = path.metadata().ok()?;
            Some(((meta.dev() as u32, meta.ino()), path))
        })
        .collect();
    let mut result = HashMap::new();
    if files.is_empty() {
        return result;
    }
    for &pid in pids {
        for fd in descriptors(pid as i32) {
            if fd.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
                continue;
            }
            let Some(id) = file_id(pid as i32, fd.proc_fd) else {
                continue;
            };
            let Some(&path) = files.get(&id) else {
                continue;
            };
            let owners = result.entry(path.clone()).or_insert_with(Vec::new);
            if !owners.contains(&pid) {
                owners.push(pid);
            }
        }
    }
    result
}
