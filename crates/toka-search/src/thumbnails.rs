use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
};

/// How many frames a preview runs through. Enough to show what a video is —
/// where it was shot, who is in it, whether it is what the name promised —
/// without asking ffmpeg for so many that the first hover has to wait.
pub const PREVIEW_FRAMES: usize = 8;

/// A thumbnail already made by the indexer's background worker, if one is in
/// the shared cache. Reading this never starts ffmpeg, which keeps search
/// results cheap even when the cache is still catching up with a folder.
/// The cache root is secured before every read, not just before writes: a
/// planted file must never be served as a cached thumbnail.
pub(crate) fn cached(video: &Path) -> Option<PathBuf> {
    cached_in(video, &cache_output_root(), current_uid())
}

/// [`cached`] against an explicit root and owner, so the trust checks are
/// testable without touching the real cache.
fn cached_in(video: &Path, root: &Path, uid: u32) -> Option<PathBuf> {
    secure_cache_dir(root, uid)?;
    let output = root.join(format!("{}.jpg", fingerprint(video)));
    output.is_file().then_some(output)
}

/// The cache file for a video. This is crate-visible so search tests can set
/// up the same handoff the background worker makes without invoking ffmpeg.
pub(crate) fn cache_path(video: &Path) -> Option<PathBuf> {
    let cache = cache_dir()?;
    Some(cache.join(format!("{}.jpg", fingerprint(video))))
}

#[derive(Debug, PartialEq, Eq)]
enum GenerationFailure {
    New(String),
    Cached(String),
}

pub fn generate(video: &Path) -> Option<PathBuf> {
    generate_result(video).ok()
}

fn generate_result(video: &Path) -> Result<PathBuf, GenerationFailure> {
    if let Some(output) = cached(video) {
        return Ok(output);
    }
    let output = cache_path(video)
        .ok_or_else(|| GenerationFailure::New("the thumbnail cache could not be created".into()))?;
    // Interactive writes count too, not just background folder passes.
    prune_cache_if_due();
    let failure = failure_marker(&output);
    if let Some(message) = cached_failure(&failure) {
        return Err(GenerationFailure::Cached(message));
    }
    match extract(video, 1.0, &output, 640) {
        Ok(output) => Ok(output),
        Err(message) => {
            remember_failure(&failure, &message);
            Err(GenerationFailure::New(message))
        }
    }
}

pub(crate) fn generate_folder_with_failures<F>(folder: &Path, mut on_failure: F)
where
    F: FnMut(&Path, &str),
{
    for video in crate::media::video_paths(folder) {
        if let Err(GenerationFailure::New(message)) = generate_result(&video) {
            on_failure(&video, &message);
        }
    }
}

/// Frames sampled evenly across the video, for the preview that runs while the
/// pointer rests on a result. A still says what the first second looked like;
/// these say what the video is.
///
/// All or nothing: a video ffmpeg can seek a ninth of the way into can be
/// seeked eight ninths of the way into too, so a partial set means something is
/// wrong with the file rather than with one offset — and half a preview would
/// be regenerated on every hover, because nothing would tell it apart from a
/// cache that was never filled.
pub fn preview(video: &Path) -> Option<Vec<PathBuf>> {
    let cache = cache_dir()?;
    let key = fingerprint(video);
    let frames: Vec<PathBuf> = (0..PREVIEW_FRAMES)
        .map(|number| cache.join(format!("{key}-preview-{number}.jpg")))
        .collect();
    if frames.iter().all(|frame| frame.is_file()) {
        return Some(frames);
    }
    let failure = failure_marker(&cache.join(format!("{key}.jpg")));
    if cached_failure(&failure).is_some() {
        return None;
    }
    prune_cache_if_due();
    let offsets = match crate::media::probe_duration_seconds(video) {
        Ok(duration) => preview_offsets(duration, PREVIEW_FRAMES),
        Err(message) => {
            remember_failure(&failure, &message);
            return None;
        }
    };
    for (offset, frame) in offsets.into_iter().zip(&frames) {
        if let Err(message) = extract(video, offset, frame, 320) {
            for partial in &frames {
                let _ = fs::remove_file(partial);
            }
            remember_failure(&failure, &message);
            return None;
        }
    }
    Some(frames)
}

/// Where in a `duration`-second video to take `count` frames. Evenly spaced,
/// and inside the video at both ends: the first frame of a video is often a
/// black one, and seeking to the very last is as likely to land past the end as
/// on a picture.
fn preview_offsets(duration: f64, count: usize) -> Vec<f64> {
    (1..=count)
        .map(|step| duration * step as f64 / (count + 1) as f64)
        .collect()
}

fn cache_dir() -> Option<PathBuf> {
    let cache = cache_output_root();
    secure_cache_dir(&cache, current_uid())?;
    Some(cache)
}

/// Creates the cache directory pinned to this user — mode 0700, never a
/// symlink, owned by `uid` — mirroring the daemon runtime directory's
/// checks. The shared temporary parent lets another local user pre-create
/// the predictable uid-suffixed name and plant a JPEG at a known video
/// fingerprint, which an unsecured read would then serve as that video's
/// thumbnail. `None` when the directory cannot be secured; callers then
/// behave as if the cache were unavailable.
///
/// Residual TOCTOU, documented as there: a rename-swap after the final
/// verification still redirects the reads taken next. It needs a
/// world-writable temporary parent, a local attacker, and microsecond
/// timing — and it only serves a wrong picture, never grants access — so
/// fd-pinning was judged disproportionate. Unexploitable deterministically
/// in-test, hence no test.
#[cfg(unix)]
fn secure_cache_dir(dir: &Path, uid: u32) -> Option<()> {
    use std::os::unix::fs::PermissionsExt;
    if fs::symlink_metadata(dir).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
        return None;
    }
    fs::create_dir_all(dir).ok()?;
    // Verified AFTER creation, as in the runtime dir: a link planted
    // between the pre-check and the creation must not be trusted.
    verified_cache_metadata(dir, uid)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).ok()?;
    // And once more after the chmod, so a swap between the chmod and the
    // first verification cannot hand back a link with trusted contents.
    let metadata = verified_cache_metadata(dir, uid)?;
    (metadata.permissions().mode() & 0o777 == 0o700).then_some(())
}

/// The cache directory this instant: a real directory (never a link)
/// owned by `uid`.
#[cfg(unix)]
fn verified_cache_metadata(dir: &Path, uid: u32) -> Option<fs::Metadata> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::symlink_metadata(dir).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    (metadata.uid() == uid).then_some(metadata)
}

/// No owner to check against where `getuid` does not exist: creation is
/// the whole check.
#[cfg(not(unix))]
fn secure_cache_dir(dir: &Path, _uid: u32) -> Option<()> {
    fs::create_dir_all(dir).ok()?;
    Some(())
}

/// The thumbnail cache lives in the user's cache directory, not the system
/// temporary one: `/tmp` is RAM-backed on many Linux distributions (a large
/// library's pictures would fill memory) and is cleared on reboot. The
/// temporary directory is only the fallback where no cache directory exists.
pub fn cache_output_root() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(cache_dir_name_for(current_uid()))
}

/// Where the uid-scoped cache lived before it moved to the user cache
/// directory. Nothing writes here now; a reset removes it.
pub(crate) fn temp_cache_output_root() -> PathBuf {
    std::env::temp_dir().join(cache_dir_name_for(current_uid()))
}

/// The most the cache may hold before pictures are removed. Sized for a
/// library of around a hundred thousand videos; preview frames go first.
const MAX_CACHE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// How often the cache may be re-measured. Measuring a cache of hundreds of
/// thousands of files is a directory walk of its own.
const PRUNE_INTERVAL_SECS: u64 = 10 * 60;
const PRUNE_STAMP: &str = ".last-prune";

/// Removes pictures once the cache outgrows its limit, at most once per
/// [`PRUNE_INTERVAL_SECS`]. The throttle is the modification time of a stamp
/// file in the cache, not process memory: `ts thumbnail` and `ts preview` run
/// as one short-lived process per request, so a static would never throttle.
pub(crate) fn prune_cache_if_due() {
    let Some(cache) = cache_dir() else {
        return;
    };
    let stamp = cache.join(PRUNE_STAMP);
    let due = fs::metadata(&stamp)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_none_or(|age| age.as_secs() >= PRUNE_INTERVAL_SECS);
    if !due || fs::write(&stamp, b"").is_err() {
        return;
    }
    prune_cache(&cache, MAX_CACHE_BYTES);
}

/// Deletes files until `directory` holds at most `max_bytes`: preview frames
/// first (they regenerate on hover), then the oldest thumbnails.
fn prune_cache(directory: &Path, max_bytes: u64) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    let mut files: Vec<(bool, std::time::SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() || entry.file_name().to_string_lossy().starts_with('.') {
                return None;
            }
            Some((
                !entry.file_name().to_string_lossy().contains("-preview-"),
                metadata.modified().unwrap_or(std::time::UNIX_EPOCH),
                metadata.len(),
                entry.path(),
            ))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, _, size, _)| size).sum();
    if total <= max_bytes {
        return;
    }
    files.sort();
    for (_, _, size, path) in files {
        if total <= max_bytes {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

/// The pre-uid-scoping cache root: uid-scoping orphaned it (see
/// [`cache_dir_name_for`]), and a purge removes it, so upgrade+purge
/// leaves no stale cache behind. Fresh code never writes here.
pub(crate) fn legacy_cache_output_root() -> PathBuf {
    std::env::temp_dir().join(crate::config::THUMBNAIL_CACHE_DIR_NAME)
}

/// The cache directory name for one user: uid-scoped like the daemon
/// runtime dir, so two users sharing a temporary directory never share
/// (or fight over) one cache. An upgrade orphans the previous
/// unscoped name; the cache regenerates on first use.
fn cache_dir_name_for(uid: u32) -> String {
    format!("{}-{uid}", crate::config::THUMBNAIL_CACHE_DIR_NAME)
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: `getuid` takes no arguments and cannot fail.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

fn fingerprint(video: &Path) -> String {
    format!("{:x}", md5_fingerprint(video))
}

/// One frame from `at` seconds in, written whole: ffmpeg is given a temporary
/// name and the result renamed into place, so a reader never finds a half
/// written picture in the cache.
///
/// `-ss` before `-i` is what keeps this quick. After it, ffmpeg decodes the
/// video from the beginning to reach the offset, which for the later frames of
/// a feature-length file is seconds of work each.
fn extract(video: &Path, at: f64, output: &Path, width: u32) -> Result<PathBuf, String> {
    static TEMPORARY_FILES: AtomicU64 = AtomicU64::new(0);
    let temporary = output.with_extension(format!(
        "tmp-{}-{}.jpg",
        std::process::id(),
        TEMPORARY_FILES.fetch_add(1, Ordering::Relaxed)
    ));
    let result = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-ss"])
        .arg(format!("{at:.3}"))
        .arg("-i")
        .arg(video)
        .args(["-frames:v", "1", "-vf"])
        .arg(format!("scale={width}:-2"))
        .args(["-q:v", "5", "-y"])
        .arg(&temporary)
        .output()
        .map_err(|error| format!("could not run ffmpeg: {error}"));
    let output_result = match result {
        Ok(output) => output,
        Err(message) => {
            let _ = fs::remove_file(&temporary);
            return Err(message);
        }
    };
    if !output_result.status.success() {
        let _ = fs::remove_file(&temporary);
        return Err(crate::media::command_error(&output_result));
    }
    if !temporary.is_file() {
        return Err("ffmpeg succeeded without writing a thumbnail".into());
    }
    if fs::rename(&temporary, output).is_err() {
        let _ = fs::remove_file(&temporary);
        return Err("could not move the generated thumbnail into the cache".into());
    }
    Ok(output.to_path_buf())
}

fn failure_marker(output: &Path) -> PathBuf {
    output.with_extension("failed")
}

fn cached_failure(marker: &Path) -> Option<String> {
    if !marker.is_file() {
        return None;
    }
    Some(
        fs::read_to_string(marker)
            .ok()
            .filter(|message| !message.trim().is_empty())
            .unwrap_or_else(|| "thumbnail generation previously failed".into()),
    )
}

fn remember_failure(marker: &Path, message: &str) {
    let _ = fs::write(marker, message);
}

fn md5_fingerprint(path: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.to_string_lossy().hash(&mut hasher);
    if let Ok(metadata) = fs::metadata(path) {
        metadata.len().hash(&mut hasher);
        if let Ok(modified) = metadata.modified() {
            modified.hash(&mut hasher);
        }
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pruning_removes_the_oldest_files_until_the_cache_fits() {
        let directory = tempfile::tempdir().unwrap();
        for (index, name) in ["old.jpg", "mid.jpg", "new.jpg"].into_iter().enumerate() {
            let path = directory.path().join(name);
            fs::write(&path, [0u8; 10]).unwrap();
            let age = std::time::Duration::from_secs(1000 - index as u64 * 100);
            let when = std::time::SystemTime::now() - age;
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(when)
                .unwrap();
        }

        prune_cache(directory.path(), 20);

        assert!(!directory.path().join("old.jpg").exists());
        assert!(directory.path().join("mid.jpg").exists());
        assert!(directory.path().join("new.jpg").exists());
    }

    use std::{fs, thread, time::Duration};
    use tempfile::tempdir;

    #[test]
    fn the_thumbnail_cache_is_scoped_to_the_user() {
        assert_eq!(cache_dir_name_for(501), "toka-thumbnails-501");
        assert_eq!(cache_dir_name_for(0), "toka-thumbnails-0");
        assert_eq!(
            cache_output_root(),
            dirs::cache_dir()
                .unwrap_or_else(std::env::temp_dir)
                .join(cache_dir_name_for(current_uid()))
        );
        assert_ne!(cache_output_root(), temp_cache_output_root());
    }

    #[test]
    fn securing_a_cache_dir_creates_it_for_this_user_only() {
        let root = tempdir().unwrap();
        let cache = root.path().join("toka-thumbnails-501");

        assert_eq!(secure_cache_dir(&cache, current_uid()), Some(()));

        assert!(cache.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::symlink_metadata(&cache).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        // Re-securing the same directory is a no-op success.
        assert_eq!(secure_cache_dir(&cache, current_uid()), Some(()));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_cache_dir_is_refused() {
        let root = tempdir().unwrap();
        let target = root.path().join("real");
        fs::create_dir(&target).unwrap();
        let link = root.path().join("toka-thumbnails-501");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert_eq!(secure_cache_dir(&link, current_uid()), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_pre_created_foreign_cache_dir_is_refused() {
        // Another user's directory at our predictable cache name: owned by
        // anyone but us, it must never be trusted — simulated with an owner
        // id that is provably not ours.
        let root = tempdir().unwrap();
        let cache = root.path().join("toka-thumbnails-501");
        fs::create_dir(&cache).unwrap();
        let foreign = current_uid().wrapping_add(1);

        assert_eq!(secure_cache_dir(&cache, foreign), None);
    }

    #[test]
    fn cached_reads_serve_only_a_trusted_cache_root() {
        let root = tempdir().unwrap();
        let video = root.path().join("clip.mp4");
        fs::write(&video, b"video").unwrap();
        let cache = root.path().join("cache");
        fs::create_dir(&cache).unwrap();
        let planted = cache.join(format!("{}.jpg", fingerprint(&video)));
        fs::write(&planted, b"planted").unwrap();

        // The normal path serves the planted file.
        assert_eq!(cached_in(&video, &cache, current_uid()), Some(planted));

        #[cfg(unix)]
        {
            // A symlink or a foreign owner refuses it, even though the file
            // sits exactly where the fingerprint says it should.
            let link = root.path().join("linked-cache");
            std::os::unix::fs::symlink(&cache, &link).unwrap();
            assert_eq!(cached_in(&video, &link, current_uid()), None);
            let foreign = current_uid().wrapping_add(1);
            assert_eq!(cached_in(&video, &cache, foreign), None);
        }
    }

    #[test]
    fn preview_offsets_are_spread_inside_the_video() {
        let offsets = preview_offsets(90.0, 8);

        assert_eq!(offsets.len(), 8);
        // Neither end is sampled: the first frame of a video is often black,
        // and the last is as likely to be past the end as to be a picture.
        assert_eq!(offsets.first(), Some(&10.0));
        assert_eq!(offsets.last(), Some(&80.0));
        assert!(
            offsets.windows(2).all(|pair| pair[1] > pair[0]),
            "{offsets:?}"
        );
    }

    /// A clip shorter than the number of frames asked for still gets that many,
    /// bunched together. Eight near-identical pictures read as the still the
    /// preview replaced, which is the right answer for a video with nothing
    /// else in it.
    #[test]
    fn a_very_short_video_still_gets_a_full_set_of_offsets() {
        let offsets = preview_offsets(0.4, 8);

        assert_eq!(offsets.len(), 8);
        assert!(
            offsets.iter().all(|at| *at > 0.0 && *at < 0.4),
            "{offsets:?}"
        );
    }

    #[test]
    fn failed_thumbnail_generation_is_cached_for_the_current_file() {
        let root = tempdir().unwrap();
        let video = root.path().join("not-a-video.mp4");
        fs::write(&video, b"this is not a video").unwrap();
        let failure = cache_path(&video).unwrap().with_extension("failed");

        assert!(generate(&video).is_none());
        let first_failure = fs::read(&failure).expect("failed thumbnail marker");
        let first_modified = fs::metadata(&failure).unwrap().modified().unwrap();

        thread::sleep(Duration::from_millis(25));
        assert!(generate(&video).is_none());
        assert_eq!(fs::read(&failure).unwrap(), first_failure);
        assert_eq!(
            fs::metadata(&failure).unwrap().modified().unwrap(),
            first_modified
        );

        fs::write(&video, b"a different invalid video").unwrap();
        let changed_failure = cache_path(&video).unwrap().with_extension("failed");
        assert_ne!(changed_failure, failure);
        assert!(generate(&video).is_none());
        assert!(changed_failure.is_file());
    }

    #[test]
    fn cached_thumbnail_failures_are_reported_only_once() {
        let root = tempdir().unwrap();
        let video = root.path().join("not-a-video.mp4");
        fs::write(&video, b"this is not a video").unwrap();
        let failure = cache_path(&video).unwrap().with_extension("failed");
        let _ = fs::remove_file(&failure);
        let mut failures = Vec::new();

        generate_folder_with_failures(root.path(), |path, message| {
            failures.push((path.to_path_buf(), message.to_owned()));
        });
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].0, video);

        generate_folder_with_failures(root.path(), |path, message| {
            failures.push((path.to_path_buf(), message.to_owned()));
        });
        assert_eq!(failures.len(), 1);
        let _ = fs::remove_file(failure);
    }
}
