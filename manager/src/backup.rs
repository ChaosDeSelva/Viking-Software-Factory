use std::{
    fs, io,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};

const WORKERS: usize = 4;

const ACTIVITY_LOCK: &str = "backup-activity.lock";

pub(super) fn mark_active(root: &Path) -> Option<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(ACTIVITY_LOCK))
        .ok()?;
    // A status query holds the shared lock only while checking it. Give it time to finish.
    for attempt in 0..=10 {
        match fs2::FileExt::try_lock_exclusive(&file) {
            Ok(()) => return Some(file),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock && attempt < 10 => {
                thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(_) => return None,
        }
    }
    None
}

pub(super) fn is_active(root: &Path) -> bool {
    // The kernel releases the marker if the installer exits during a snapshot.
    fs::File::open(root.join(ACTIVITY_LOCK))
        .and_then(|file| fs2::FileExt::try_lock_shared(&file))
        .is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock)
}

pub(super) fn copy_tree(src: &Path, dst: &Path) -> io::Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::create_dir(dst) {
        // Existing hard links can alias two destination names. Keep their original write order.
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => copy_serial(src, dst),
        Err(error) => Err(error),
        Ok(()) => copy_fresh(src, dst),
    }
}

fn copy_file(from: PathBuf, to: PathBuf) -> io::Result<()> {
    fs::copy(from, to).map(|_| ())
}

fn copy_serial(src: &Path, dst: &Path) -> io::Result<()> {
    walk(src, dst, &copy_file, &mut fs::set_permissions)
}

fn copy_fresh(src: &Path, dst: &Path) -> io::Result<()> {
    if fs::metadata(src)?.dev() != fs::metadata(dst)?.dev() {
        copy_serial(src, dst)
    } else {
        copy_new_tree(src, dst, copy_file)
    }
}

pub(super) fn snapshot(src: &Path, backups: &Path, version: &str) -> io::Result<PathBuf> {
    let pending = tempfile::Builder::new()
        .prefix(&format!("before-{version}-"))
        .tempdir_in(backups)?;
    if let Err(error) = copy_fresh(src, pending.path()) {
        let path = pending.keep();
        if let Err(cleanup) = remove_partial_tree(&path) {
            return Err(io::Error::other(format!(
                "{error}. Could not remove partial backup {}: {cleanup}",
                path.display()
            )));
        }
        return Err(error);
    }
    Ok(pending.keep())
}

pub(super) fn remove_partial_tree(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() {
        return fs::remove_file(path);
    }
    let mode = metadata.permissions().mode();
    if mode & 0o700 != 0o700 {
        // A previous restore may have applied a read-only directory mode before interruption.
        fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o700))?;
    }
    for entry in fs::read_dir(path)? {
        remove_partial_tree(&entry?.path())?;
    }
    fs::remove_dir(path)
}

fn walk(
    src: &Path,
    dst: &Path,
    regular: &impl Fn(PathBuf, PathBuf) -> io::Result<()>,
    directory: &mut impl FnMut(PathBuf, fs::Permissions) -> io::Result<()>,
) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if kind.is_symlink() {
            symlink(fs::read_link(from)?, to)?;
        } else if kind.is_dir() {
            walk(&from, &to, regular, directory)?;
        } else if kind.is_file() {
            regular(from, to)?;
        }
    }
    let permissions = fs::metadata(src)?.permissions();
    if fs::metadata(dst)?.permissions() != permissions {
        directory(dst.to_path_buf(), permissions)?;
    }
    Ok(())
}

fn copy_new_tree(
    src: &Path,
    dst: &Path,
    copy: impl Fn(PathBuf, PathBuf) -> io::Result<()> + Sync,
) -> io::Result<()> {
    let stopped = AtomicBool::new(false);
    thread::scope(|scope| {
        let (send, receive) = mpsc::sync_channel::<(PathBuf, PathBuf)>(WORKERS * 2);
        let receive = Arc::new(Mutex::new(receive));
        let mut workers = Vec::with_capacity(WORKERS);
        for _ in 0..WORKERS {
            let (receive, copy, stopped) = (Arc::clone(&receive), &copy, &stopped);
            workers.push(thread::Builder::new().spawn_scoped(scope, move || {
                while !stopped.load(Ordering::Relaxed) {
                    let job = receive.lock().unwrap().recv();
                    let Ok((from, to)) = job else { break };
                    if let Err(error) = copy(from, to) {
                        stopped.store(true, Ordering::Relaxed);
                        return Err(error);
                    }
                }
                Ok(())
            })?);
        }
        // A worker failure must wake a producer blocked on a full queue.
        drop(receive);
        let mut restricted = Vec::new();
        let walked = walk(
            src,
            dst,
            &|from, to| {
                send.send((from, to))
                    .map_err(|_| io::Error::other("Backup copy workers stopped"))
            },
            &mut |path, permissions| {
                // Queued workers still need write and search access to create their files.
                if permissions.mode() & 0o300 != 0o300 {
                    restricted.push((path, permissions));
                    Ok(())
                } else {
                    fs::set_permissions(path, permissions)
                }
            },
        );
        if walked.is_err() {
            stopped.store(true, Ordering::Relaxed);
        }
        drop(send);
        let mut copied = Ok(());
        for worker in workers {
            copied = copied.and(
                worker
                    .join()
                    .unwrap_or_else(|_| Err(io::Error::other("Backup copy worker panicked"))),
            );
        }
        copied.and(walked)?;
        for (path, permissions) in restricted {
            fs::set_permissions(path, permissions)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::atomic::AtomicUsize,
        time::{Duration, Instant},
    };

    #[test]
    fn contending_commands_identify_only_the_active_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("factory");
        let _manager = crate::Manager::open(root.clone()).unwrap();
        let busy = || {
            crate::Manager::open(root.clone())
                .err()
                .unwrap()
                .to_string()
        };
        assert_eq!(busy(), "Another manager command is running");
        let snapshot = mark_active(&root).unwrap();
        assert_eq!(
            busy(),
            "Another manager command is running: saving rollback backup"
        );
        drop(snapshot);
        assert_eq!(busy(), "Another manager command is running");
    }

    #[test]
    fn a_status_query_finishing_as_a_backup_begins_does_not_hide_the_phase() {
        let tmp = tempfile::tempdir().unwrap();
        let reader = fs::File::create(tmp.path().join(ACTIVITY_LOCK)).unwrap();
        fs2::FileExt::lock_shared(&reader).unwrap();
        thread::scope(|scope| {
            let (started, ready) = mpsc::channel();
            let root = tmp.path();
            let activity = scope.spawn(move || {
                started.send(()).unwrap();
                mark_active(root)
            });
            ready.recv().unwrap();
            thread::sleep(Duration::from_millis(10));
            drop(reader);
            let _writer = activity.join().unwrap().unwrap();
            assert!(is_active(tmp.path()));
        });
        assert!(!is_active(tmp.path()));
    }

    #[test]
    fn failed_snapshot_removes_only_its_own_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let prior = tmp.path().join("before-0.2.0-existing");
        fs::create_dir(&prior).unwrap();
        fs::write(prior.join("data"), b"prior").unwrap();
        assert!(snapshot(&tmp.path().join("missing-data"), tmp.path(), "0.2.0").is_err());
        let retained: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(retained, vec![prior.clone()]);
        assert_eq!(fs::read(prior.join("data")).unwrap(), b"prior");
    }

    #[test]
    fn copies_files_before_restoring_readonly_directory_permissions() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let dst = tmp.path().join("destination");
        fs::create_dir_all(src.join("readonly")).unwrap();
        fs::write(src.join("readonly/content"), b"saved").unwrap();
        fs::set_permissions(src.join("readonly"), fs::Permissions::from_mode(0o550)).unwrap();
        copy_tree(&src, &dst).unwrap();
        assert_eq!(
            fs::metadata(dst.join("readonly")).unwrap().mode() & 0o777,
            0o550
        );
        assert_eq!(fs::read(dst.join("readonly/content")).unwrap(), b"saved");
        for root in [src, dst] {
            fs::set_permissions(root.join("readonly"), fs::Permissions::from_mode(0o700)).unwrap();
        }
    }

    #[test]
    fn existing_destination_aliases_keep_serial_write_order() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = (tmp.path().join("data"), tmp.path().join("existing"));
        fs::create_dir(&src).unwrap();
        fs::create_dir(&dst).unwrap();
        fs::write(dst.join("shared"), []).unwrap();
        for i in 0..24 {
            let name = format!("file-{i}");
            fs::write(src.join(&name), &name).unwrap();
            fs::hard_link(dst.join("shared"), dst.join(name)).unwrap();
        }
        let mut expected = vec![];
        for entry in fs::read_dir(&src).unwrap() {
            expected = fs::read(entry.unwrap().path()).unwrap();
        }
        copy_tree(&src, &dst).unwrap();
        assert_eq!(fs::read(dst.join("shared")).unwrap(), expected);
    }

    #[test]
    fn copy_error_reaches_caller_after_the_bounded_workers_finish() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = (tmp.path().join("data"), tmp.path().join("copy"));
        fs::create_dir(&src).unwrap();
        for i in 0..64 {
            fs::write(src.join(i.to_string()), []).unwrap();
        }
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let failed = AtomicBool::new(false);
        let result = copy_new_tree(&src, &dst, |_, _| {
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(count, Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_secs(5);
            while peak.load(Ordering::SeqCst) < WORKERS && Instant::now() < deadline {
                thread::yield_now();
            }
            let error = !failed.swap(true, Ordering::SeqCst);
            if !error {
                thread::sleep(Duration::from_millis(5));
            }
            active.fetch_sub(1, Ordering::SeqCst);
            if error {
                Err(io::Error::other("test copy failed"))
            } else {
                Ok(())
            }
        });
        assert_eq!(result.unwrap_err().to_string(), "test copy failed");
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert_eq!(peak.load(Ordering::SeqCst), WORKERS);
    }
}
