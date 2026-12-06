use crate::search_log::{SearchLogContext, SearchLogger};
use crate::tags;
use crate::thumbnails;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const PAGE_SIZE: usize = 24;
/// Idle time before a search snapshot is dropped. Each page fetch renews it.
/// It is long because a shuffled playlist only asks for page two once the
/// first page of videos has finished playing, which can be hours later.
const SNAPSHOT_TTL: Duration = Duration::from_secs(4 * 60 * 60);
const MAX_SNAPSHOTS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    #[default]
    #[serde(rename = "videos")]
    Videos,
    #[serde(rename = "images")]
    Images,
    #[serde(rename = "both")]
    Both,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub query: String,
    pub page: usize,
    pub page_size: usize,
    #[serde(default)]
    pub search_id: Option<String>,
    #[serde(default)]
    pub fields: SearchFields,
    #[serde(default)]
    pub media_type: MediaType,
    #[serde(default)]
    pub sort: SearchSort,
}

/// The order a search's results come back in: a shuffle by default, so a
/// broad search stays a mix, or one file property in either direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchSort {
    #[serde(default)]
    pub field: SortField,
    #[serde(default)]
    pub direction: SortDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SortField {
    #[default]
    Shuffle,
    Name,
    Size,
    Created,
    Modified,
    Accessed,
    Duration,
}

/// Which end of a sorted search comes first. Ascending is the file's natural
/// order — A to Z, smallest first, oldest first — and the default only
/// because a default is needed: callers always say which one they mean.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    #[default]
    Asc,
    Desc,
}

/// Which part of a video a query is matched against. The three are separate
/// haystacks rather than nested ones, so switching one off cannot be undone by
/// another: the tag block belongs to the tags, the file name is read without
/// it, and the path is the folders the file sits in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFields {
    pub tags: bool,
    pub file_name: bool,
    pub path: bool,
}

impl SearchFields {
    fn any(&self) -> bool {
        self.tags || self.file_name || self.path
    }
}

/// What a search covers before the fields can be chosen: tags, the whole file
/// name, and the folders above it.
impl Default for SearchFields {
    fn default() -> Self {
        Self {
            tags: true,
            file_name: true,
            path: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoResult {
    pub id: String,
    pub file_name: String,
    pub extension: String,
    pub thumbnail_path: Option<String>,
    pub tags: Vec<String>,
    /// The tags of the folder the file sits in, read from that folder's name.
    pub folder_tags: Vec<String>,
    /// How long the video runs, in whole milliseconds. Absent while the
    /// background probe has not reached the file yet — never zero.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub search_id: String,
    pub query: String,
    pub page: usize,
    pub page_size: usize,
    pub total_results: usize,
    pub total_pages: usize,
    pub index_revision: u64,
    pub results: Vec<VideoResult>,
}

/// Every match of one search in a single answer, for callers that sort and
/// page the complete set themselves (the `ts` CLI). Unlike walking pages,
/// this matches once and clones no snapshot per page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchAllResults {
    pub query: String,
    pub total_results: usize,
    pub total_pages: usize,
    pub index_revision: u64,
    pub results: Vec<VideoResult>,
}

#[derive(Debug, thiserror::Error)]
pub enum SearchError {
    #[error("Enter at least one search term.")]
    InvalidQuery,
    #[error("Choose at least one of tags, file name or path to search.")]
    NoSearchFields,
    #[error("The requested search page is invalid.")]
    InvalidPage,
    #[error("That search has expired. Start it again from page one.")]
    SearchExpired,
    #[error("{0}")]
    Provider(String),
    #[error("That video is no longer available.")]
    VideoUnavailable,
}

/// One provider answer: candidate paths with the durations known for
/// them. The two travel together so concurrent searches can never mix
/// one search's paths with another's lengths.
#[derive(Debug, Clone, Default)]
pub struct CandidateSet {
    pub paths: Vec<PathBuf>,
    pub durations: HashMap<PathBuf, u64>,
}

pub trait SearchProvider: Send + Sync {
    /// Candidate videos for `query`, which the engine then filters by the
    /// fields the viewer chose. `whole_path` asks for the wider set a folder
    /// search needs: every index Toka reads answers on file names alone unless
    /// it is told otherwise, and a video in a matching folder has no reason to
    /// carry the term in its own name. Known durations ride along keyed by
    /// path; unknown paths are absent.
    fn candidates(
        &self,
        query: &str,
        whole_path: bool,
        context: &SearchLogContext,
    ) -> Result<CandidateSet, SearchError>;

    /// Apply provider scope and visibility rules after recent renames are added.
    fn retain_visible_paths(&self, _paths: &mut Vec<PathBuf>) -> Result<(), SearchError> {
        Ok(())
    }

    /// The known video durations of `paths`, in whole milliseconds, for
    /// videos handed in outside any search — playlists and folder or file
    /// launches. Searches never call this: their durations ride along
    /// with their candidates instead, so concurrent searches cannot mix
    /// one search's paths with another's lengths. Best-effort: unknown
    /// paths are absent, and a failing provider answers empty rather
    /// than failing the caller.
    fn durations_for(&self, paths: &[PathBuf]) -> HashMap<PathBuf, u64> {
        let _ = paths;
        HashMap::new()
    }

    fn revision(&self) -> u64 {
        0
    }

    /// Whether the index holds any file below `folder`, or `None` when the
    /// provider cannot tell. Lets the engine retire a folder rename once the
    /// index has caught up with it.
    fn has_files_under(&self, _folder: &Path) -> Option<bool> {
        None
    }
}

pub struct SearchEngine {
    provider: Arc<dyn SearchProvider>,
    logger: Arc<SearchLogger>,
    result_paths: Mutex<HashMap<String, PathBuf>>,
    /// Files Toka renamed since the search provider last indexed them, keyed by
    /// the name the provider knew. An index that filters out names whose file
    /// is gone stops listing them at all. Saving these renames lets a search
    /// find the file by its current name after a restart.
    renamed_paths: Mutex<HashMap<PathBuf, PathBuf>>,
    /// Folders Toka renamed since the provider last indexed them, keyed by the
    /// name the provider knew. Tagging a folder moves every file in it.
    renamed_folders: Mutex<HashMap<PathBuf, PathBuf>>,
    rename_overlay_path: Option<PathBuf>,
    rename_overlay_write: Mutex<()>,
    snapshots: Mutex<SearchSnapshots>,
    snapshot_ttl: Duration,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRenameOverlay {
    #[serde(default)]
    files: Vec<PersistedRename>,
    #[serde(default)]
    folders: Vec<PersistedRename>,
}

// Keep raw Unix path bytes; real media folders can have non-UTF-8 names.
#[cfg(unix)]
type StoredPath = Vec<u8>;
#[cfg(not(unix))]
type StoredPath = PathBuf;

#[derive(Deserialize, Serialize)]
struct PersistedRename {
    indexed: StoredPath,
    current: StoredPath,
}

fn store_path(path: &Path) -> StoredPath {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().to_vec()
    }
    #[cfg(not(unix))]
    {
        path.to_path_buf()
    }
}

fn restore_path(path: StoredPath) -> PathBuf {
    #[cfg(unix)]
    {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        PathBuf::from(OsString::from_vec(path))
    }
    #[cfg(not(unix))]
    {
        path
    }
}

impl PersistedRenameOverlay {
    fn from_maps(files: &HashMap<PathBuf, PathBuf>, folders: &HashMap<PathBuf, PathBuf>) -> Self {
        fn entries(paths: &HashMap<PathBuf, PathBuf>) -> Vec<PersistedRename> {
            let mut entries = paths
                .iter()
                .map(|(indexed, current)| PersistedRename {
                    indexed: store_path(indexed),
                    current: store_path(current),
                })
                .collect::<Vec<_>>();
            entries.sort_by(|left, right| left.indexed.cmp(&right.indexed));
            entries
        }

        Self {
            files: entries(files),
            folders: entries(folders),
        }
    }

    fn into_maps(self) -> (HashMap<PathBuf, PathBuf>, HashMap<PathBuf, PathBuf>) {
        fn paths(entries: Vec<PersistedRename>) -> HashMap<PathBuf, PathBuf> {
            entries
                .into_iter()
                .map(|entry| (restore_path(entry.indexed), restore_path(entry.current)))
                .collect()
        }

        (paths(self.files), paths(self.folders))
    }
}

fn load_rename_overlay(path: &Path) -> io::Result<PersistedRenameOverlay> {
    match fs::read(path) {
        Ok(contents) => serde_json::from_slice(&contents)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            Ok(PersistedRenameOverlay::default())
        }
        Err(error) => Err(error),
    }
}

fn ensure_private_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn lock_rename_overlay(path: &Path) -> io::Result<File> {
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "search rename state has no parent directory",
        )
    })?;
    ensure_private_directory(parent)?;
    let lock_path = path.with_extension("lock");
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&lock_path)?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == -1 {
            return Err(io::Error::last_os_error());
        }
        fs::set_permissions(lock_path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn write_rename_overlay(path: &Path, overlay: &PersistedRenameOverlay) -> io::Result<()> {
    static TEMPORARY_FILES: AtomicU64 = AtomicU64::new(0);

    let contents = serde_json::to_vec(overlay)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "search rename state has no parent directory",
        )
    })?;
    ensure_private_directory(parent)?;

    let temporary = path.with_extension(format!(
        "json.tmp-{}-{}",
        std::process::id(),
        TEMPORARY_FILES.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&contents)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[derive(Clone)]
struct SearchSnapshot {
    id: String,
    query: String,
    fields: SearchFields,
    media_type: MediaType,
    sort: SearchSort,
    paths: Vec<PathBuf>,
    durations: Arc<HashMap<PathBuf, u64>>,
    index_revision: u64,
    last_used_at: Instant,
}

#[derive(Default)]
struct SearchSnapshots {
    active: Option<String>,
    by_id: HashMap<String, SearchSnapshot>,
}

/// A query's matches: the trimmed query, the matching paths, and the
/// durations the provider knew for them.
type MatchSet = (String, Vec<PathBuf>, HashMap<PathBuf, u64>);

impl SearchEngine {
    // Unconditional (not just `cfg(test)`): the app's tests build engines too,
    // and this crate compiles without `cfg(test)` when they do.
    pub fn new(provider: Arc<dyn SearchProvider>) -> Self {
        Self::new_with_logger(provider, Arc::new(SearchLogger::disabled()))
    }

    pub fn new_with_logger(provider: Arc<dyn SearchProvider>, logger: Arc<SearchLogger>) -> Self {
        Self::new_with_logger_and_ttl(provider, logger, SNAPSHOT_TTL)
    }

    pub fn new_with_logger_and_rename_store(
        provider: Arc<dyn SearchProvider>,
        logger: Arc<SearchLogger>,
        rename_overlay_path: Option<PathBuf>,
    ) -> Self {
        Self::new_with_logger_and_rename_store_and_ttl(
            provider,
            logger,
            rename_overlay_path,
            SNAPSHOT_TTL,
        )
    }

    #[cfg(test)]
    fn new_with_snapshot_ttl(provider: Arc<dyn SearchProvider>, snapshot_ttl: Duration) -> Self {
        Self::new_with_logger_and_ttl(provider, Arc::new(SearchLogger::disabled()), snapshot_ttl)
    }

    fn new_with_logger_and_ttl(
        provider: Arc<dyn SearchProvider>,
        logger: Arc<SearchLogger>,
        snapshot_ttl: Duration,
    ) -> Self {
        Self::new_with_logger_and_rename_store_and_ttl(provider, logger, None, snapshot_ttl)
    }

    fn new_with_logger_and_rename_store_and_ttl(
        provider: Arc<dyn SearchProvider>,
        logger: Arc<SearchLogger>,
        rename_overlay_path: Option<PathBuf>,
        snapshot_ttl: Duration,
    ) -> Self {
        let (renamed_paths, renamed_folders) = match rename_overlay_path.as_deref() {
            Some(path) => match load_rename_overlay(path) {
                Ok(overlay) => overlay.into_maps(),
                Err(error) => {
                    eprintln!("Toka could not restore pending search renames: {error}");
                    PersistedRenameOverlay::default().into_maps()
                }
            },
            None => PersistedRenameOverlay::default().into_maps(),
        };

        Self {
            provider,
            logger,
            result_paths: Mutex::new(HashMap::new()),
            renamed_paths: Mutex::new(renamed_paths),
            renamed_folders: Mutex::new(renamed_folders),
            rename_overlay_path,
            rename_overlay_write: Mutex::new(()),
            snapshots: Mutex::new(SearchSnapshots::default()),
            snapshot_ttl,
        }
    }

    pub fn search(&self, request: SearchRequest) -> Result<SearchPage, SearchError> {
        self.search_filtered(request, |_| true)
    }

    pub fn search_filtered(
        &self,
        request: SearchRequest,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<SearchPage, SearchError> {
        let context = self.logger.context(&request, true);
        self.search_filtered_with_context(request, context, filter)
    }

    pub fn search_filtered_for_addon(
        &self,
        request: SearchRequest,
        addon_id: &str,
        addon_capture: &str,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<SearchPage, SearchError> {
        let context = self
            .logger
            .context_for_addon(&request, true, addon_id, addon_capture);
        self.search_filtered_with_context(request, context, filter)
    }

    /// Every match of one search in a single answer, without paging. The
    /// results arrive in provider order for the caller to sort; each keeps
    /// a registered id, so `video_path` resolves them exactly as it does
    /// paged results. No snapshot is stored or cloned.
    pub fn search_all(
        &self,
        query: String,
        fields: SearchFields,
        media_type: MediaType,
    ) -> Result<SearchAllResults, SearchError> {
        let request = SearchRequest {
            query,
            page: 1,
            page_size: PAGE_SIZE,
            search_id: None,
            fields,
            media_type,
            sort: SearchSort::default(),
        };
        let context = self.logger.context(&request, true);
        let result = self.search_all_with_context(request, &context);
        if let Err(error) = &result {
            self.logger.record_error(&context, &error.to_string());
        }
        result
    }

    /// The provider's raw candidate paths for `query`, with the index
    /// revision they were read at: the unfiltered set the engine's own
    /// field, NOT, media, and visibility passes narrow down. Recorded
    /// renames are applied (stale names replaced, dropped files added
    /// back), exactly as a search sees them — only the filtering is left
    /// to the caller. `ts candidates` serves this to the app's engine,
    /// which filters it with the viewer's own fields.
    pub fn raw_candidates(&self, query: &str) -> Result<(CandidateSet, u64), SearchError> {
        let request = SearchRequest {
            query: query.to_owned(),
            page: 1,
            page_size: PAGE_SIZE,
            search_id: None,
            fields: SearchFields::default(),
            media_type: MediaType::Both,
            sort: SearchSort::default(),
        };
        let context = self.logger.context(&request, false);
        // The whole-path set: field matching happens on top of this, and
        // a path-only term must already be here to survive it.
        let found = self.candidates(query, true, &context)?;
        Ok((found, self.provider.revision()))
    }

    /// The known video durations of `paths`, in whole milliseconds,
    /// straight from the provider. Unknown paths are absent; a failing
    /// provider answers empty rather than failing the caller.
    pub fn durations_for(&self, paths: &[PathBuf]) -> HashMap<PathBuf, u64> {
        self.provider.durations_for(paths)
    }

    /// The verbose per-search trace recorded since the last call, from
    /// searches and match counts alike. Empty unless the engine's logger
    /// was built with `SearchLogger::with_verbose_capture`.
    pub fn take_verbose_trace(&self) -> String {
        self.logger.take_verbose_trace()
    }

    fn search_all_with_context(
        &self,
        request: SearchRequest,
        context: &SearchLogContext,
    ) -> Result<SearchAllResults, SearchError> {
        let filter = |_: &Path| true;
        let (query, paths, durations) = self.matching_paths(&request, context, &filter)?;
        self.logger.record_returned(context, &paths);
        let mut known_paths = self.result_paths.lock().unwrap();
        let results = paths
            .into_iter()
            .map(|path| {
                let result = video_result(&path, durations.get(&path).copied());
                known_paths.insert(result.id.clone(), path);
                result
            })
            .collect::<Vec<_>>();

        let total_results = results.len();
        Ok(SearchAllResults {
            query,
            total_results,
            total_pages: total_results.div_ceil(PAGE_SIZE),
            index_revision: self.provider.revision(),
            results,
        })
    }

    fn search_filtered_with_context(
        &self,
        request: SearchRequest,
        context: SearchLogContext,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<SearchPage, SearchError> {
        let result = self.search_page(request, &context, &filter);
        if let Err(error) = &result {
            self.logger.record_error(&context, &error.to_string());
        }
        result
    }

    fn search_page(
        &self,
        request: SearchRequest,
        context: &SearchLogContext,
        filter: &dyn Fn(&Path) -> bool,
    ) -> Result<SearchPage, SearchError> {
        let snapshot = if request.page == 1 {
            let (query, mut paths, durations) = self.matching_paths(&request, context, filter)?;
            order_paths(&mut paths, request.sort, &durations);
            self.remember_snapshot(
                query,
                request.fields,
                request.media_type,
                request.sort,
                paths,
                durations,
            )
        } else {
            self.snapshot_for(&request)?
        };

        let total_results = snapshot.paths.len();
        let total_pages = total_results.div_ceil(PAGE_SIZE);
        let start = (request.page - 1).saturating_mul(PAGE_SIZE);
        let page_paths = snapshot
            .paths
            .iter()
            .skip(start)
            .take(PAGE_SIZE)
            .cloned()
            .collect::<Vec<_>>();
        self.logger.record_returned(context, &page_paths);
        let mut known_paths = self.result_paths.lock().unwrap();
        let results = page_paths
            .into_iter()
            .map(|path| {
                let result = video_result(&path, snapshot.durations.get(&path).copied());
                known_paths.insert(result.id.clone(), path);
                result
            })
            .collect();

        Ok(SearchPage {
            search_id: snapshot.id,
            query: snapshot.query,
            page: request.page,
            page_size: PAGE_SIZE,
            total_results,
            total_pages,
            index_revision: snapshot.index_revision,
            results,
        })
    }

    fn remember_snapshot(
        &self,
        query: String,
        fields: SearchFields,
        media_type: MediaType,
        sort: SearchSort,
        paths: Vec<PathBuf>,
        durations: HashMap<PathBuf, u64>,
    ) -> SearchSnapshot {
        let snapshot = SearchSnapshot {
            id: Uuid::new_v4().to_string(),
            query,
            fields,
            media_type,
            sort,
            paths,
            durations: Arc::new(durations),
            index_revision: self.provider.revision(),
            last_used_at: Instant::now(),
        };
        let mut snapshots = self.snapshots.lock().unwrap();
        self.prune_snapshots(&mut snapshots);
        while snapshots.by_id.len() >= MAX_SNAPSHOTS {
            let Some(oldest) = snapshots
                .by_id
                .values()
                .min_by_key(|saved| saved.last_used_at)
                .map(|saved| saved.id.clone())
            else {
                break;
            };
            snapshots.by_id.remove(&oldest);
        }
        snapshots.active = Some(snapshot.id.clone());
        snapshots
            .by_id
            .insert(snapshot.id.clone(), snapshot.clone());
        snapshot
    }

    fn snapshot_for(&self, request: &SearchRequest) -> Result<SearchSnapshot, SearchError> {
        let query = request.query.trim();
        parse_query(query)?;
        if !request.fields.any() {
            return Err(SearchError::NoSearchFields);
        }
        if request.page == 0 || request.page_size != PAGE_SIZE {
            return Err(SearchError::InvalidPage);
        }
        let mut snapshots = self.snapshots.lock().unwrap();
        self.prune_snapshots(&mut snapshots);
        let id = request
            .search_id
            .as_ref()
            .or(snapshots.active.as_ref())
            .ok_or(SearchError::SearchExpired)?;
        let id = id.clone();
        // Sliding expiry: a snapshot someone is still paging through (or
        // playing a shuffled queue from) must not expire mid-use.
        let snapshot = snapshots
            .by_id
            .get_mut(&id)
            .filter(|saved| {
                saved.query == query
                    && saved.fields == request.fields
                    && saved.media_type == request.media_type
                    && same_sort(saved.sort, request.sort)
            })
            .ok_or(SearchError::SearchExpired)?;
        snapshot.last_used_at = Instant::now();
        let snapshot = snapshot.clone();
        Ok(snapshot)
    }

    fn prune_snapshots(&self, snapshots: &mut SearchSnapshots) {
        let now = Instant::now();
        snapshots
            .by_id
            .retain(|_, saved| now.duration_since(saved.last_used_at) < self.snapshot_ttl);
        if snapshots
            .active
            .as_ref()
            .is_some_and(|active| !snapshots.by_id.contains_key(active))
        {
            snapshots.active = None;
        }
    }

    /// Answers whether a query's match count changed without creating result
    /// ids or replacing the saved pages for the visible search.
    pub fn match_count(&self, request: SearchRequest) -> Result<usize, SearchError> {
        self.match_count_filtered(request, |_| true)
    }

    pub fn match_count_filtered(
        &self,
        request: SearchRequest,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<usize, SearchError> {
        let context = self.logger.context(&request, false);
        self.match_count_filtered_with_context(request, context, filter)
    }

    pub fn match_count_filtered_for_addon(
        &self,
        request: SearchRequest,
        addon_id: &str,
        addon_capture: &str,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<usize, SearchError> {
        let context = self
            .logger
            .context_for_addon(&request, false, addon_id, addon_capture);
        self.match_count_filtered_with_context(request, context, filter)
    }

    fn match_count_filtered_with_context(
        &self,
        request: SearchRequest,
        context: SearchLogContext,
        filter: impl Fn(&Path) -> bool,
    ) -> Result<usize, SearchError> {
        let result = self
            .matching_paths(&request, &context, &filter)
            .map(|(_, paths, _)| paths.len());
        if let Err(error) = &result {
            self.logger.record_error(&context, &error.to_string());
        }
        result
    }

    fn matching_paths(
        &self,
        request: &SearchRequest,
        context: &SearchLogContext,
        filter: &dyn Fn(&Path) -> bool,
    ) -> Result<MatchSet, SearchError> {
        let query = request.query.trim();
        let expression = parse_query(query)?;
        if !request.fields.any() {
            return Err(SearchError::NoSearchFields);
        }
        if request.page == 0 || request.page_size != PAGE_SIZE {
            return Err(SearchError::InvalidPage);
        }

        let mut seen = HashSet::new();
        let needs_whole_path = request.fields.path || query_needs_whole_path(&expression);
        let mut paths = Vec::new();
        // Files the query names directly, whatever the index holds: a folder
        // opened straight from disk was never indexed, and a broken index
        // must not hide a folder that is right there.
        let terms = path_terms(&expression);
        let (direct, walked) = filesystem_candidates(&terms, request.media_type);
        // Falling back to named files is honest only when every branch of
        // the query was actually walked: `path:/x AND tags:y` narrows the
        // walked set, but `path:/x OR tags:y` would silently drop the index
        // half. An existing folder with no media in it answers empty — that
        // needs no index either.
        let covered = query_covered_by_direct(&expression, &walked);
        let found = match self.candidates(query, needs_whole_path, context) {
            Ok(found) => found,
            Err(error) => {
                if !covered {
                    return Err(error);
                }
                // The index failed but the named files still answer whole:
                // logged, so the failure never passes unseen.
                self.logger.record_error(context, &error.to_string());
                CandidateSet::default()
            }
        };
        let candidates = found.paths;
        // The durations that rode along with these very paths: sorting,
        // duration filters, badges, and the snapshot all read from this
        // map, so later pages never ask the provider again.
        let durations = found.durations;
        let resolved = resolve_path_terms(&terms);
        // Cheapest checks first. A broad query hands over every indexed
        // file, and each filesystem call made before the query has rejected
        // a path costs a network round trip on a shared library.
        let accepts = |path: &Path| -> bool {
            if !is_supported_media(path, request.media_type) {
                self.logger
                    .record_filtered(context, path, "unsupported media type");
                return false;
            }
            if !matches_query(path, &expression, request.fields, &resolved, &durations) {
                self.logger
                    .record_filtered(context, path, "query did not match");
                return false;
            }
            if path.is_file() && !is_non_empty_file(path) {
                self.logger.record_filtered(context, path, "empty file");
                return false;
            }
            if !filter(path) {
                self.logger
                    .record_filtered(context, path, "add-on filter did not match");
                return false;
            }
            true
        };
        let mut indexed: Vec<PathBuf> = candidates
            .into_iter()
            .filter(|path| accepts(path))
            .collect();
        // Visibility (hidden folders, watched roots) walks every ancestor of
        // a path, so it only runs on the paths that matched.
        if let Err(error) = self.provider.retain_visible_paths(&mut indexed) {
            if !covered {
                return Err(error);
            }
            self.logger.record_error(context, &error.to_string());
            indexed = Vec::new();
        }
        for path in indexed
            .into_iter()
            .chain(direct.into_iter().filter(|path| accepts(path)))
        {
            if !seen.insert(path.clone()) {
                self.logger
                    .record_filtered(context, &path, "duplicate path");
                continue;
            }
            paths.push(path);
        }
        Ok((query.to_owned(), paths, durations))
    }

    /// The provider's candidates, corrected for renames Toka has recorded: a
    /// stale name is replaced by the name its file carries now, and every
    /// renamed file the index has already dropped is added back. The caller
    /// still filters these by the search terms, so a rename only shows up when
    /// the query matches the name the file actually has.
    fn candidates(
        &self,
        query: &str,
        whole_path: bool,
        context: &SearchLogContext,
    ) -> Result<CandidateSet, SearchError> {
        let found = self.provider.candidates(query, whole_path, context)?;
        let mut paths = found.paths;
        let mut durations = found.durations;
        let indexed_paths: HashSet<PathBuf> = paths.iter().cloned().collect();
        let _update = self.rename_overlay_write.lock().unwrap();
        if let Some(path) = self.rename_overlay_path.as_deref() {
            match lock_rename_overlay(path) {
                Ok(file_lock) => {
                    self.reload_rename_overlay_locked(path);
                    drop(file_lock);
                }
                Err(error) => {
                    eprintln!("Toka could not lock pending search renames: {error}");
                }
            }
        }
        let mut retired_folders: Vec<PathBuf> = Vec::new();
        let should_prune = {
            let renamed = self.renamed_paths.lock().unwrap();
            let folders = self.renamed_folders.lock().unwrap();
            if renamed.is_empty() && folders.is_empty() {
                return Ok(CandidateSet { paths, durations });
            }
            // One resolver for paths and durations alike: a renamed file
            // keeps its length under its new name.
            let resolve = |path: &PathBuf| -> PathBuf {
                if let Some(current) = renamed.get(path) {
                    current.clone()
                } else if let Some(current) = through_folders(folders.iter(), path) {
                    current
                } else {
                    path.clone()
                }
            };
            for path in &mut paths {
                *path = resolve(path);
            }
            durations = durations
                .into_iter()
                .map(|(path, ms)| (resolve(&path), ms))
                .collect();
            let should_prune = renamed
                .values()
                .any(|current| !current.is_file() || indexed_paths.contains(current));
            // A renamed file that has since been deleted is not a search
            // result, and this is the only place a path Toka renamed itself
            // can be checked cheaply — provider candidates are deliberately
            // left untouched.
            paths.extend(
                renamed
                    .values()
                    .filter(|current| current.is_file() && !indexed_paths.contains(*current))
                    .cloned(),
            );
            // An index that drops names whose file is gone drops a renamed
            // folder's whole contents, so they are listed from the folder.
            // Once the index holds the folder under its new name and nothing
            // under the old one, the rename is no longer pending: retire it
            // instead of walking the folder from disk on every search.
            for (from, to) in folders.iter() {
                if self.provider.has_files_under(to) == Some(true)
                    && self.provider.has_files_under(from) == Some(false)
                {
                    retired_folders.push(from.clone());
                    continue;
                }
                files_under(to, &mut paths);
            }
            should_prune
        };
        if !retired_folders.is_empty() {
            self.update_rename_overlay_locked(|_, folders| {
                let before = folders.len();
                folders.retain(|from, _| !retired_folders.contains(from));
                folders.len() != before
            });
        }
        if should_prune {
            self.update_rename_overlay_locked(|renamed, _| {
                let before = renamed.len();
                renamed.retain(|_, current| current.is_file() && !indexed_paths.contains(current));
                renamed.len() != before
            });
        }
        Ok(CandidateSet { paths, durations })
    }

    fn reload_rename_overlay_locked(&self, path: &Path) -> bool {
        let overlay = match load_rename_overlay(path) {
            Ok(overlay) => overlay,
            Err(error) => {
                eprintln!("Toka could not refresh pending search renames: {error}");
                return false;
            }
        };
        let (renamed_paths, renamed_folders) = overlay.into_maps();
        *self.renamed_paths.lock().unwrap() = renamed_paths;
        *self.renamed_folders.lock().unwrap() = renamed_folders;
        true
    }

    fn update_rename_overlay(
        &self,
        update: impl Fn(&mut HashMap<PathBuf, PathBuf>, &mut HashMap<PathBuf, PathBuf>) -> bool,
    ) {
        let _write = self.rename_overlay_write.lock().unwrap();
        self.update_rename_overlay_locked(update);
    }

    fn update_rename_overlay_locked(
        &self,
        update: impl Fn(&mut HashMap<PathBuf, PathBuf>, &mut HashMap<PathBuf, PathBuf>) -> bool,
    ) {
        let Some(path) = self.rename_overlay_path.as_deref() else {
            let mut renamed = self.renamed_paths.lock().unwrap();
            let mut folders = self.renamed_folders.lock().unwrap();
            update(&mut renamed, &mut folders);
            return;
        };
        let file_lock = match lock_rename_overlay(path) {
            Ok(lock) => Some(lock),
            Err(error) => {
                eprintln!("Toka could not lock pending search renames: {error}");
                None
            }
        };
        let can_write = file_lock
            .as_ref()
            .is_some_and(|_| self.reload_rename_overlay_locked(path));
        let changed = {
            let mut renamed = self.renamed_paths.lock().unwrap();
            let mut folders = self.renamed_folders.lock().unwrap();
            update(&mut renamed, &mut folders)
        };
        if changed && can_write {
            self.persist_rename_overlay_locked(path);
        }
    }

    fn persist_rename_overlay_locked(&self, path: &Path) {
        let overlay = {
            let renamed = self.renamed_paths.lock().unwrap();
            let folders = self.renamed_folders.lock().unwrap();
            PersistedRenameOverlay::from_maps(&renamed, &folders)
        };
        if let Err(error) = write_rename_overlay(path, &overlay) {
            eprintln!("Toka could not save pending search renames: {error}");
        }
    }

    /// A page of results for videos Toka was handed rather than found, so a
    /// playlist file plays through everything a search's results do — the
    /// player, its drawer, tagging, thumbnails — without a second path through
    /// any of it. `paths` keeps the order it was given, because that is the
    /// order a playlist asked for.
    ///
    /// The page is whole: it holds every video there is, so nothing about it
    /// invites the frontend to ask for a second page that no search backs.
    pub fn page_of_videos(&self, query: String, paths: Vec<PathBuf>) -> SearchPage {
        let mut known_paths = self.result_paths.lock().unwrap();
        let durations = self.provider.durations_for(&paths);
        let results: Vec<VideoResult> = paths
            .into_iter()
            .map(|path| {
                let result = video_result(&path, durations.get(&path).copied());
                known_paths.insert(result.id.clone(), path);
                result
            })
            .collect();
        SearchPage {
            search_id: Uuid::new_v4().to_string(),
            query,
            page: 1,
            page_size: PAGE_SIZE,
            total_results: results.len(),
            total_pages: 1,
            index_revision: self.provider.revision(),
            results,
        }
    }

    pub fn video_path(&self, result_id: &str) -> Result<PathBuf, SearchError> {
        let path = self
            .result_paths
            .lock()
            .unwrap()
            .get(result_id)
            .cloned()
            .ok_or(SearchError::VideoUnavailable)?;
        if path.is_file() && is_non_empty_file(&path) && is_supported_media(&path, MediaType::Both)
        {
            Ok(path)
        } else {
            Err(SearchError::VideoUnavailable)
        }
    }

    pub fn update_video_path(&self, result_id: &str, path: PathBuf) -> Result<(), SearchError> {
        let mut known_paths = self.result_paths.lock().unwrap();
        let known_path = known_paths
            .get_mut(result_id)
            .ok_or(SearchError::VideoUnavailable)?;
        let previous = std::mem::replace(known_path, path.clone());
        if previous != path {
            self.record_rename(previous, path);
        }
        Ok(())
    }

    /// Records a rename under the name the index still knows the file by.
    /// Renaming the same file again replaces that one entry rather than
    /// chaining, and renaming it back to its indexed name drops the entry, so
    /// the index's own answer is enough again.
    fn record_rename(&self, previous: PathBuf, current: PathBuf) {
        self.update_rename_overlay(|renamed, folders| {
            let indexed = renamed
                .iter()
                .find(|(_, path)| **path == previous)
                .map(|(indexed, _)| indexed.clone())
                .or_else(|| through_folders(folders.iter().map(|(i, c)| (c, i)), &previous))
                .unwrap_or_else(|| previous.clone());
            if indexed == current {
                renamed.remove(&indexed).is_some()
            } else {
                renamed.insert(indexed, current.clone()).as_ref() != Some(&current)
            }
        });
    }

    /// Follows a folder from `previous` to `current`: every result the engine
    /// knows inside it now lives under the new name, and searches see it there
    /// while the index still has the old one. Returns the ids that moved.
    pub fn rename_folder(&self, previous: &Path, current: PathBuf) -> Vec<String> {
        let mut known_paths = self.result_paths.lock().unwrap();
        let mut moved = Vec::new();
        for (id, path) in known_paths.iter_mut() {
            if let Some(next) = moved_under(path, previous, &current) {
                *path = next;
                moved.push(id.clone());
            }
        }
        drop(known_paths);
        if previous == current {
            return moved;
        }
        self.update_rename_overlay(|renamed, folders| {
            for path in renamed.values_mut() {
                if let Some(next) = moved_under(path, previous, &current) {
                    *path = next;
                }
            }
            renamed.retain(|indexed, path| indexed != path);
            let indexed = through_folders(folders.iter().map(|(i, c)| (c, i)), previous)
                .unwrap_or_else(|| previous.to_path_buf());
            for path in folders.values_mut() {
                if let Some(next) = moved_under(path, previous, &current) {
                    *path = next;
                }
            }
            folders.insert(indexed, current.clone());
            folders.retain(|indexed, path| indexed != path);
            true
        });
        moved
    }

    pub fn thumbnail_path(&self, result_id: &str) -> Result<PathBuf, SearchError> {
        let path = self.video_path(result_id)?;
        if is_supported_image(&path) {
            return Ok(path);
        }
        thumbnails::generate(&path).ok_or(SearchError::VideoUnavailable)
    }

    /// The frames a preview runs through for the video behind `result_id`.
    pub fn preview_paths(&self, result_id: &str) -> Result<Vec<PathBuf>, SearchError> {
        let path = self.video_path(result_id)?;
        if is_supported_image(&path) {
            return Ok(vec![path]);
        }
        thumbnails::preview(&path).ok_or(SearchError::VideoUnavailable)
    }
}

/// A seed nothing can predict, and never the same one twice: the clock alone
/// repeats itself when two searches land inside the same tick, which the
/// counter separates.
fn fresh_seed() -> u64 {
    static SEARCHES: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_nanos() as u64)
        .unwrap_or_default();
    let searches = SEARCHES.fetch_add(1, Ordering::Relaxed);
    let mut state = now ^ searches.wrapping_mul(GOLDEN_GAMMA);
    next_random(&mut state)
}

/// Toka carries no random number generator, and does not need one it could not
/// reproduce: SplitMix64 is a handful of arithmetic, and a seed is enough to
/// draw the same order again for the pages that follow.
const GOLDEN_GAMMA: u64 = 0x9E37_79B9_7F4A_7C15;

fn next_random(state: &mut u64) -> u64 {
    *state = state.wrapping_add(GOLDEN_GAMMA);
    let mut drawn = *state;
    drawn = (drawn ^ (drawn >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    drawn = (drawn ^ (drawn >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    drawn ^ (drawn >> 31)
}

/// Whether two sorts order a search the same way. A shuffle answers to no
/// direction, so its ascending and descending are the same order — and an
/// add-on launch snapshotted under the Rust default still matches the
/// later pages the frontend asks for under its own.
fn same_sort(left: SearchSort, right: SearchSort) -> bool {
    left.field == right.field
        && (left.field == SortField::Shuffle || left.direction == right.direction)
}

/// Puts a search's matches in the order the viewer asked for. Shuffling is
/// the default: an alphabetical list buries everything past the first
/// screenful, the wrong answer to "find me something to watch".
fn order_paths(paths: &mut Vec<PathBuf>, sort: SearchSort, durations: &HashMap<PathBuf, u64>) {
    match sort.field {
        SortField::Shuffle => {
            // Providers may return a different order each time. Sorting before
            // shuffling makes the saved order depend only on this search's seed.
            sort_by_name(paths, SortDirection::Asc);
            shuffle(paths, fresh_seed());
        }
        SortField::Name => sort_by_name(paths, sort.direction),
        SortField::Size => sort_by_metadata(paths, sort.direction, |path| {
            fs::metadata(path).ok().map(|metadata| metadata.len())
        }),
        SortField::Created => sort_by_metadata(paths, sort.direction, |path| {
            fs::metadata(path)
                .ok()
                .and_then(|metadata| metadata.created().ok())
        }),
        SortField::Modified => sort_by_metadata(paths, sort.direction, |path| {
            fs::metadata(path)
                .ok()
                .and_then(|metadata| metadata.modified().ok())
        }),
        SortField::Accessed => sort_by_metadata(paths, sort.direction, |path| {
            fs::metadata(path)
                .ok()
                .and_then(|metadata| metadata.accessed().ok())
        }),
        SortField::Duration => {
            sort_by_metadata(paths, sort.direction, |path| durations.get(path).copied())
        }
    }
}

/// Alphabetical by file name, ignoring case; the full path breaks ties so
/// the order never depends on what the provider returned first. The
/// direction turns the names around, never the tie-break.
fn sort_by_name(paths: &mut [PathBuf], direction: SortDirection) {
    paths.sort_by(|left, right| {
        let ordering = match direction {
            SortDirection::Asc => compare_names(left, right),
            SortDirection::Desc => compare_names(left, right).reverse(),
        };
        ordering.then_with(|| left.cmp(right))
    });
}

fn compare_names(left: &Path, right: &Path) -> std::cmp::Ordering {
    let left_name = left.file_name().unwrap_or_default().to_string_lossy();
    let right_name = right.file_name().unwrap_or_default().to_string_lossy();
    left_name.to_lowercase().cmp(&right_name.to_lowercase())
}

/// Orders by one filesystem property read off each file. Each file is
/// statted once. A file with no value — vanished, or a date the platform
/// cannot read — keeps its result but sinks below every file with one, in
/// either direction; the path breaks ties.
fn sort_by_metadata<Key: Ord>(
    paths: &mut Vec<PathBuf>,
    direction: SortDirection,
    key: impl Fn(&Path) -> Option<Key>,
) {
    let mut keyed: Vec<(Option<Key>, PathBuf)> = paths
        .drain(..)
        .map(|path| {
            let value = key(&path);
            (value, path)
        })
        .collect();
    keyed.sort_by(|left, right| {
        compare_sort_keys(&left.0, &right.0, direction).then_with(|| left.1.cmp(&right.1))
    });
    paths.extend(keyed.into_iter().map(|(_, path)| path));
}

fn compare_sort_keys<Key: Ord>(
    left: &Option<Key>,
    right: &Option<Key>,
    direction: SortDirection,
) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    match (left, right) {
        (Some(left), Some(right)) => match direction {
            SortDirection::Asc => left.cmp(right),
            SortDirection::Desc => right.cmp(left),
        },
        (None, Some(_)) => Greater,
        (Some(_), None) => Less,
        (None, None) => Equal,
    }
}

/// Fisher-Yates, so every order is as likely as every other one.
fn shuffle(paths: &mut [PathBuf], seed: u64) {
    let mut state = seed;
    for index in (1..paths.len()).rev() {
        let swap = (next_random(&mut state) % (index as u64 + 1)) as usize;
        paths.swap(index, swap);
    }
}

/// A result for `path` under a fresh id, which is what the frontend names the
/// video by from then on: an id the engine minted, never a filesystem path.
fn video_result(path: &Path, duration_ms: Option<u64>) -> VideoResult {
    VideoResult {
        id: Uuid::new_v4().to_string(),
        file_name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        extension: path
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase(),
        thumbnail_path: if is_supported_video(path) {
            thumbnails::cached(path).map(|thumbnail| thumbnail.to_string_lossy().into_owned())
        } else {
            None
        },
        tags: tags::get(path),
        folder_tags: path
            .parent()
            .and_then(Path::file_name)
            .map(|name| tags::Tags::parse_dir_name(&name.to_string_lossy()).into_values())
            .unwrap_or_default(),
        duration_ms,
    }
}

/// `path` moved from under `from` to the same place under `to`, if it was
/// under `from` at all. Compared by component, so `/a/b` is not under `/a/bc`.
fn moved_under(path: &Path, from: &Path, to: &Path) -> Option<PathBuf> {
    let rest = path.strip_prefix(from).ok()?;
    Some(if rest.as_os_str().is_empty() {
        to.to_path_buf()
    } else {
        to.join(rest)
    })
}

/// The deepest renamed folder `path` sits under, looked up from one side of a
/// rename (the indexed name or the current one) and moved to the other side.
fn through_folders<'a>(
    folders: impl Iterator<Item = (&'a PathBuf, &'a PathBuf)>,
    path: &Path,
) -> Option<PathBuf> {
    folders
        .filter(|(from, _)| path.starts_with(from))
        .max_by_key(|(from, _)| from.components().count())
        .and_then(|(from, to)| moved_under(path, from, to))
}

/// Every file below `folder`, without following links to other folders.
fn files_under(folder: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => files_under(&entry.path(), files),
            Ok(kind) if kind.is_file() => files.push(entry.path()),
            _ => {}
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryField {
    Tags,
    FileName,
    Path,
    Folder,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Comparison {
    Equal,
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DateField {
    Created,
    Modified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct CalendarDate {
    year: i32,
    month: u32,
    day: u32,
}

impl CalendarDate {
    fn new(year: i32, month: u32, day: u32) -> Option<Self> {
        if year < 1
            || !(1..=12).contains(&month)
            || !(1..=days_in_month(year, month)).contains(&day)
        {
            return None;
        }
        Some(Self { year, month, day })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QueryMediaType {
    Video,
    Image,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryTerm {
    Text {
        field: QueryField,
        /// Lowercased for every field except `Path` and `Folder`, which keep
        /// the query's own spelling: the value may name a real location, and
        /// that has to resolve against a case-sensitive filesystem before
        /// anything is folded. Matching lowercases them instead.
        value: String,
    },
    MediaType(QueryMediaType),
    Extension(String),
    Size {
        comparison: Comparison,
        bytes: u64,
        /// For a bare size such as `18mb`, the exclusive end of the range that
        /// starts at `bytes` (18.0 MB up to, not including, 19 MB).
        upper: Option<u64>,
    },
    Duration {
        comparison: Comparison,
        ms: u64,
        /// For a bare length such as `5m`, the exclusive end of the range
        /// that starts at `ms` (5 minutes up to, not including, 6).
        upper: Option<u64>,
    },
    Date {
        field: DateField,
        comparison: Comparison,
        date: DateThreshold,
    },
    DateRange {
        field: DateField,
        start: CalendarDate,
        end: CalendarDate,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DateThreshold {
    Calendar(CalendarDate),
    Timestamp(SystemTime),
}

struct RelativeDate {
    timestamp: SystemTime,
    calendar_date: Option<CalendarDate>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryExpr {
    Term(QueryTerm),
    Not(Box<QueryExpr>),
    And(Box<QueryExpr>, Box<QueryExpr>),
    Or(Box<QueryExpr>, Box<QueryExpr>),
}

pub(crate) fn tokenize_query(query: &str) -> Result<Vec<String>, SearchError> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut characters = query.chars().peekable();
    let mut quoted = false;

    while let Some(character) = characters.next() {
        match character {
            '"' => quoted = !quoted,
            '\\' if quoted => match characters.peek().copied() {
                Some('"' | '\\') => current.push(characters.next().unwrap()),
                Some(_) => current.push(character),
                None => return Err(SearchError::InvalidQuery),
            },
            '(' | ')' if !quoted => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
                tokens.push(character.to_string());
            }
            character if character.is_whitespace() && !quoted => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(character),
        }
    }

    if quoted {
        return Err(SearchError::InvalidQuery);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

fn parse_query(query: &str) -> Result<QueryExpr, SearchError> {
    parse_query_at(query, SystemTime::now())
}

fn parse_query_at(query: &str, now: SystemTime) -> Result<QueryExpr, SearchError> {
    let tokens = tokenize_query(query)?;
    if tokens.is_empty() {
        return Err(SearchError::InvalidQuery);
    }
    let mut parser = QueryParser {
        tokens,
        position: 0,
        now,
    };
    let expression = parser.parse_or()?;
    if parser.position != parser.tokens.len() {
        return Err(SearchError::InvalidQuery);
    }
    Ok(expression)
}

struct QueryParser {
    tokens: Vec<String>,
    position: usize,
    now: SystemTime,
}

impl QueryParser {
    fn peek(&self) -> Option<&str> {
        self.tokens.get(self.position).map(String::as_str)
    }

    fn consume(&mut self) -> Option<String> {
        let token = self.tokens.get(self.position).cloned()?;
        self.position += 1;
        Some(token)
    }

    fn parse_or(&mut self) -> Result<QueryExpr, SearchError> {
        let mut expression = self.parse_and()?;
        while self
            .peek()
            .is_some_and(|token| token.eq_ignore_ascii_case("OR"))
        {
            self.consume();
            expression = QueryExpr::Or(Box::new(expression), Box::new(self.parse_and()?));
        }
        Ok(expression)
    }

    fn parse_and(&mut self) -> Result<QueryExpr, SearchError> {
        let mut expression = self.parse_not()?;
        loop {
            match self.peek() {
                None | Some(")") => break,
                Some(token) if token.eq_ignore_ascii_case("OR") => break,
                Some(token) if token.eq_ignore_ascii_case("AND") => {
                    self.consume();
                }
                Some(_) => {}
            }
            expression = QueryExpr::And(Box::new(expression), Box::new(self.parse_not()?));
        }
        Ok(expression)
    }

    fn parse_not(&mut self) -> Result<QueryExpr, SearchError> {
        if self
            .peek()
            .is_some_and(|token| token.eq_ignore_ascii_case("NOT"))
        {
            self.consume();
            return Ok(QueryExpr::Not(Box::new(self.parse_not()?)));
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<QueryExpr, SearchError> {
        match self.peek() {
            Some("(") => {
                self.consume();
                let expression = self.parse_or()?;
                if self.consume().as_deref() != Some(")") {
                    return Err(SearchError::InvalidQuery);
                }
                Ok(expression)
            }
            Some(")") | None => Err(SearchError::InvalidQuery),
            Some(token)
                if token.eq_ignore_ascii_case("AND")
                    || token.eq_ignore_ascii_case("OR")
                    || token.eq_ignore_ascii_case("NOT") =>
            {
                Err(SearchError::InvalidQuery)
            }
            Some(_) => parse_query_term(&self.consume().unwrap(), self.now),
        }
    }
}

fn parse_query_term(token: &str, now: SystemTime) -> Result<QueryExpr, SearchError> {
    if let Some((raw_field, value)) = token.split_once(':') {
        let field = raw_field.to_ascii_lowercase();
        let term = match field.as_str() {
            "size" => parse_size_term(value)?,
            "duration" => parse_duration_term(value)?,
            "created" => parse_date_term(DateField::Created, value, now)?,
            "modified" => parse_date_term(DateField::Modified, value, now)?,
            "type" => QueryTerm::MediaType(parse_media_type(value)?),
            "extension" | "ext" => QueryTerm::Extension(parse_extension(value)?),
            "tags" | "tag" | "filename" | "file" | "name" | "path" | "folder" => {
                if value.is_empty() {
                    return Err(SearchError::InvalidQuery);
                }
                let field = match field.as_str() {
                    "tags" | "tag" => QueryField::Tags,
                    "filename" | "file" | "name" => QueryField::FileName,
                    "path" => QueryField::Path,
                    "folder" => QueryField::Folder,
                    _ => unreachable!(),
                };
                // Lowercased everywhere except `path:` and `folder:` — see the
                // note on `QueryTerm::Text::value`.
                let keep_case = matches!(field, QueryField::Path | QueryField::Folder);
                QueryTerm::Text {
                    field,
                    value: if keep_case {
                        value.to_owned()
                    } else {
                        value.to_lowercase()
                    },
                }
            }
            _ => QueryTerm::Text {
                field: QueryField::Any,
                value: token.to_lowercase(),
            },
        };
        return Ok(QueryExpr::Term(term));
    }

    Ok(QueryExpr::Term(QueryTerm::Text {
        field: QueryField::Any,
        value: token.to_lowercase(),
    }))
}

fn parse_media_type(value: &str) -> Result<QueryMediaType, SearchError> {
    match value.to_ascii_lowercase().as_str() {
        "video" | "videos" => Ok(QueryMediaType::Video),
        "image" | "images" => Ok(QueryMediaType::Image),
        _ => Err(SearchError::InvalidQuery),
    }
}

fn parse_extension(value: &str) -> Result<String, SearchError> {
    let value = value.strip_prefix('.').unwrap_or(value);
    if value.is_empty() || value.chars().any(char::is_whitespace) {
        return Err(SearchError::InvalidQuery);
    }
    Ok(value.to_lowercase())
}

fn parse_size_term(value: &str) -> Result<QueryTerm, SearchError> {
    let (comparison, number) = split_comparison(value);
    let bare = !value.starts_with(['<', '>', '=']);
    let number = number.to_ascii_lowercase();
    let units = [
        ("tib", 1_099_511_627_776u64),
        ("tb", 1_000_000_000_000u64),
        ("gib", 1_073_741_824u64),
        ("gb", 1_000_000_000u64),
        ("mib", 1_048_576u64),
        ("mb", 1_000_000u64),
        ("kib", 1_024u64),
        ("kb", 1_000u64),
        ("b", 1u64),
        ("", 1u64),
    ];
    let (number, multiplier) = units
        .iter()
        .find_map(|(suffix, multiplier)| {
            number
                .strip_suffix(suffix)
                .map(|number| (number, *multiplier))
        })
        .ok_or(SearchError::InvalidQuery)?;
    let number_text = number;
    let number = number
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .ok_or(SearchError::InvalidQuery)?;
    let bytes = number * multiplier as f64;
    if !bytes.is_finite() || bytes > u64::MAX as f64 {
        return Err(SearchError::InvalidQuery);
    }
    // A bare `18mb` (no operator) covers one step of its last digit. Both
    // endpoints are computed exactly and independently, so `1.1kib` spans
    // [1126.4, 1228.8) bytes, i.e. 1127..=1228. An explicit `=` stays exact.
    let upper = if bare && multiplier > 1 {
        bare_unit_range(number_text, multiplier)
    } else {
        None
    };
    if let Some((lower, upper)) = upper {
        return Ok(QueryTerm::Size {
            comparison,
            bytes: lower,
            upper: Some(upper),
        });
    }
    Ok(QueryTerm::Size {
        comparison,
        bytes: bytes.round() as u64,
        upper: None,
    })
}

/// Parses a `duration:` value the way `size:` parses its own: a comparison
/// operator, a decimal number, and a unit — hours, minutes, seconds, or
/// milliseconds, long names included, bare numbers read as seconds. A bare
/// length covers one step of its last digit (`5m` is the sixth minute);
/// an explicit operator keeps its plain threshold.
fn parse_duration_term(value: &str) -> Result<QueryTerm, SearchError> {
    let (comparison, number) = split_comparison(value);
    let bare = !value.starts_with(['<', '>', '=']);
    let number = number.to_ascii_lowercase();
    // Longest suffixes first: `find_map` keeps the first match, and
    // `5ms` must read as milliseconds, never as `5m` with a trailing
    // `s` — just as `500milliseconds` must beat the `seconds` suffix.
    let units = [
        ("ms", 1u64),
        ("milliseconds", 1u64),
        ("millisecond", 1u64),
        ("hours", 3_600_000u64),
        ("hour", 3_600_000u64),
        ("hrs", 3_600_000u64),
        ("hr", 3_600_000u64),
        ("h", 3_600_000u64),
        ("minutes", 60_000u64),
        ("minute", 60_000u64),
        ("mins", 60_000u64),
        ("min", 60_000u64),
        ("m", 60_000u64),
        ("seconds", 1_000u64),
        ("second", 1_000u64),
        ("secs", 1_000u64),
        ("sec", 1_000u64),
        ("s", 1_000u64),
        ("", 1_000u64),
    ];
    let (number, multiplier) = units
        .iter()
        .find_map(|(suffix, multiplier)| {
            number
                .strip_suffix(suffix)
                .map(|number| (number, *multiplier))
        })
        .ok_or(SearchError::InvalidQuery)?;
    let number_text = number;
    let number = number
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number >= 0.0)
        .ok_or(SearchError::InvalidQuery)?;
    let ms = number * multiplier as f64;
    if !ms.is_finite() || ms > u64::MAX as f64 {
        return Err(SearchError::InvalidQuery);
    }
    let upper = if bare && multiplier > 1 {
        bare_unit_range(number_text, multiplier)
    } else {
        None
    };
    if let Some((lower, upper)) = upper {
        return Ok(QueryTerm::Duration {
            comparison,
            ms: lower,
            upper: Some(upper),
        });
    }
    Ok(QueryTerm::Duration {
        comparison,
        ms: ms.round() as u64,
        upper: None,
    })
}

/// The half-open range `[lower, upper)` that a bare decimal number such as
/// `36.3` times `multiplier` covers, or `None` when the text is not plain
/// digits with an optional fraction. Shared by sizes (bytes) and durations
/// (milliseconds), so both read one step of their last digit.
fn bare_unit_range(number_text: &str, multiplier: u64) -> Option<(u64, u64)> {
    let (whole, fraction) = number_text.split_once('.').unwrap_or((number_text, ""));
    let digits = format!("{whole}{fraction}");
    if digits.is_empty()
        || fraction.len() > 18
        || !digits.chars().all(|character| character.is_ascii_digit())
    {
        return None;
    }
    let scaled: u128 = digits.parse().ok()?;
    let divisor = 10u128.pow(fraction.len() as u32);
    let multiplier = multiplier as u128;
    let lower = (scaled * multiplier).div_ceil(divisor);
    let upper = ((scaled + 1) * multiplier).div_ceil(divisor);
    Some((u64::try_from(lower).ok()?, u64::try_from(upper).ok()?))
}

fn parse_date_term(
    field: DateField,
    value: &str,
    now: SystemTime,
) -> Result<QueryTerm, SearchError> {
    let (comparison, value) = split_comparison(value);
    if value.contains("..") {
        return parse_date_range(field, comparison, value, now);
    }
    if let Some(date) = parse_named_day(value, now) {
        return Ok(QueryTerm::Date {
            field,
            comparison,
            date: DateThreshold::Calendar(date),
        });
    }
    let date = parse_calendar_date(value)
        .map(DateThreshold::Calendar)
        .or_else(|_| {
            parse_relative_date(value, now, comparison == Comparison::Equal).map(|relative| {
                if comparison == Comparison::Equal {
                    relative.calendar_date.map_or(
                        DateThreshold::Timestamp(relative.timestamp),
                        DateThreshold::Calendar,
                    )
                } else {
                    DateThreshold::Timestamp(relative.timestamp)
                }
            })
        })?;
    Ok(QueryTerm::Date {
        field,
        comparison,
        date,
    })
}

/// `START..END` as an inclusive local-day range. Each endpoint is a
/// calendar date or a named day; a comparison operator plus a range is an
/// error, as is an inverted or empty range.
fn parse_date_range(
    field: DateField,
    comparison: Comparison,
    value: &str,
    now: SystemTime,
) -> Result<QueryTerm, SearchError> {
    if comparison != Comparison::Equal {
        return Err(SearchError::InvalidQuery);
    }
    let (start, end) = value.split_once("..").ok_or(SearchError::InvalidQuery)?;
    let start = parse_range_endpoint(start, now)?;
    let end = parse_range_endpoint(end, now)?;
    if end < start {
        return Err(SearchError::InvalidQuery);
    }
    Ok(QueryTerm::DateRange { field, start, end })
}

fn parse_range_endpoint(value: &str, now: SystemTime) -> Result<CalendarDate, SearchError> {
    if value.is_empty() {
        return Err(SearchError::InvalidQuery);
    }
    if let Some(named) = parse_named_day(value, now) {
        return Ok(named);
    }
    parse_calendar_date(value)
}

/// `today` and `yesterday` as local calendar days, or `None` for anything
/// else. Named days always match whole days, even with a comparison
/// operator — the same as an explicit calendar date.
fn parse_named_day(value: &str, now: SystemTime) -> Option<CalendarDate> {
    let today = calendar_date(now)?;
    match value.to_ascii_lowercase().as_str() {
        "today" => Some(today),
        "yesterday" => subtract_calendar_days(today, 1).ok(),
        _ => None,
    }
}

fn parse_relative_date(
    value: &str,
    now: SystemTime,
    include_calendar_date: bool,
) -> Result<RelativeDate, SearchError> {
    let lower = value.to_ascii_lowercase();
    let parts = lower.split_whitespace().collect::<Vec<_>>();
    let amount_and_unit = match parts.as_slice() {
        [amount, unit, "ago"] | ["last", amount, unit] => (*amount, *unit),
        [amount_and_unit, "ago"] => {
            let split = amount_and_unit
                .find(|character: char| !character.is_ascii_digit())
                .ok_or(SearchError::InvalidQuery)?;
            (&amount_and_unit[..split], &amount_and_unit[split..])
        }
        _ => return Err(SearchError::InvalidQuery),
    };
    let amount = amount_and_unit
        .0
        .parse::<u64>()
        .ok()
        .filter(|amount| *amount > 0)
        .ok_or(SearchError::InvalidQuery)?;
    let (unit_seconds, calendar_days) = match amount_and_unit.1 {
        "second" | "seconds" | "sec" | "secs" | "s" => (1, None),
        "minute" | "minutes" | "min" | "mins" | "m" => (60, None),
        "hour" | "hours" | "hr" | "hrs" | "h" => (60 * 60, None),
        "day" | "days" | "d" => (24 * 60 * 60, Some(1)),
        "week" | "weeks" | "wk" | "wks" | "w" => (7 * 24 * 60 * 60, Some(7)),
        _ => return Err(SearchError::InvalidQuery),
    };
    let seconds = amount
        .checked_mul(unit_seconds)
        .ok_or(SearchError::InvalidQuery)?;
    let timestamp = now
        .checked_sub(Duration::from_secs(seconds))
        .ok_or(SearchError::InvalidQuery)?;
    let calendar_date = if include_calendar_date {
        calendar_days
            .map(|days_per_unit| {
                let days = amount
                    .checked_mul(days_per_unit)
                    .ok_or(SearchError::InvalidQuery)?;
                subtract_calendar_days(calendar_date(now).ok_or(SearchError::InvalidQuery)?, days)
            })
            .transpose()?
    } else {
        None
    };
    Ok(RelativeDate {
        timestamp,
        calendar_date,
    })
}

fn subtract_calendar_days(
    mut date: CalendarDate,
    mut days: u64,
) -> Result<CalendarDate, SearchError> {
    while days >= u64::from(date.day) {
        days -= u64::from(date.day);
        if date.month == 1 {
            date.year = date.year.checked_sub(1).ok_or(SearchError::InvalidQuery)?;
            if date.year < 1 {
                return Err(SearchError::InvalidQuery);
            }
            date.month = 12;
        } else {
            date.month -= 1;
        }
        date.day = days_in_month(date.year, date.month);
    }
    date.day -= days as u32;
    CalendarDate::new(date.year, date.month, date.day).ok_or(SearchError::InvalidQuery)
}

fn parse_calendar_date(value: &str) -> Result<CalendarDate, SearchError> {
    let parts = value.split('-').collect::<Vec<_>>();
    if parts.len() != 3 || parts.iter().any(|part| part.is_empty()) {
        return Err(SearchError::InvalidQuery);
    }

    let (year, month, day) = if parts[0].len() == 4 {
        (
            parse_year(parts[0], false)?,
            parse_month_or_day(parts[1])?,
            parse_month_or_day(parts[2])?,
        )
    } else {
        (
            parse_year(parts[2], parts[2].len() == 2)?,
            parse_month_or_day(parts[0])?,
            parse_month_or_day(parts[1])?,
        )
    };

    CalendarDate::new(year, month, day).ok_or(SearchError::InvalidQuery)
}

fn parse_year(value: &str, allow_two_digits: bool) -> Result<i32, SearchError> {
    let expected_length = if allow_two_digits { 2 } else { 4 };
    if value.len() != expected_length || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(SearchError::InvalidQuery);
    }
    let year = value
        .parse::<i32>()
        .map_err(|_| SearchError::InvalidQuery)?;
    if allow_two_digits {
        Ok(if year <= 68 { 2000 + year } else { 1900 + year })
    } else {
        Ok(year)
    }
}

fn parse_month_or_day(value: &str) -> Result<u32, SearchError> {
    if !(1..=2).contains(&value.len()) || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(SearchError::InvalidQuery);
    }
    value.parse::<u32>().map_err(|_| SearchError::InvalidQuery)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    }
}

#[cfg(unix)]
fn calendar_date(time: SystemTime) -> Option<CalendarDate> {
    let seconds = match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs().try_into().ok()?,
        Err(error) => {
            let duration = error.duration();
            let seconds = duration
                .as_secs()
                .checked_add(u64::from(duration.subsec_nanos() != 0))?;
            let seconds: libc::time_t = seconds.try_into().ok()?;
            seconds.checked_neg()?
        }
    };
    let mut local = unsafe { std::mem::zeroed::<libc::tm>() };
    if unsafe { libc::localtime_r(&seconds, &mut local) }.is_null() {
        return None;
    }
    CalendarDate::new(
        local.tm_year.checked_add(1900)?,
        u32::try_from(local.tm_mon.checked_add(1)?).ok()?,
        u32::try_from(local.tm_mday).ok()?,
    )
}

#[cfg(not(unix))]
fn calendar_date(_time: SystemTime) -> Option<CalendarDate> {
    None
}

fn split_comparison(value: &str) -> (Comparison, &str) {
    for (prefix, comparison) in [
        ("<=", Comparison::LessOrEqual),
        (">=", Comparison::GreaterOrEqual),
        ("<", Comparison::Less),
        (">", Comparison::Greater),
        ("=", Comparison::Equal),
    ] {
        if let Some(value) = value.strip_prefix(prefix) {
            return (comparison, value);
        }
    }
    (Comparison::Equal, value)
}

/// Whether every possible match of the query comes from the folders and
/// files its `path:`/`folder:` terms name: a positive term whose value the
/// walk actually visited anchors its branch to the walked set, anything else
/// can match beyond it, `AND` narrows to either side, `OR` needs both, and
/// `NOT` flips the sense. Substring matches outside the walk stay
/// best-effort-dropped during fallback.
fn query_covered_by_direct(expression: &QueryExpr, walked: &HashSet<String>) -> bool {
    fn covered(expression: &QueryExpr, negated: bool, walked: &HashSet<String>) -> bool {
        match expression {
            QueryExpr::Term(QueryTerm::Text {
                field: QueryField::Path | QueryField::Folder,
                value,
            }) => !negated && walked.contains(value),
            QueryExpr::Term(_) => false,
            QueryExpr::Not(inner) => covered(inner, !negated, walked),
            // Under a negation De Morgan flips the sense: the complement of
            // an intersection needs both complements covered, while the
            // complement of a union needs either.
            QueryExpr::And(left, right) if negated => {
                covered(left, negated, walked) && covered(right, negated, walked)
            }
            QueryExpr::And(left, right) => {
                covered(left, negated, walked) || covered(right, negated, walked)
            }
            QueryExpr::Or(left, right) if negated => {
                covered(left, negated, walked) || covered(right, negated, walked)
            }
            QueryExpr::Or(left, right) => {
                covered(left, negated, walked) && covered(right, negated, walked)
            }
        }
    }
    covered(expression, false, walked)
}

fn query_needs_whole_path(expression: &QueryExpr) -> bool {
    match expression {
        QueryExpr::Term(QueryTerm::Text { field, .. }) => {
            matches!(field, QueryField::Path | QueryField::Folder)
        }
        QueryExpr::Term(
            QueryTerm::MediaType(_)
            | QueryTerm::Extension(_)
            | QueryTerm::Size { .. }
            | QueryTerm::Date { .. }
            | QueryTerm::DateRange { .. }
            | QueryTerm::Duration { .. },
        ) => false,
        QueryExpr::Not(expression) => query_needs_whole_path(expression),
        QueryExpr::And(left, right) | QueryExpr::Or(left, right) => {
            query_needs_whole_path(left) || query_needs_whole_path(right)
        }
    }
}

fn matches_query(
    path: &Path,
    expression: &QueryExpr,
    fields: SearchFields,
    resolved: &[ResolvedPathTerm],
    durations: &HashMap<PathBuf, u64>,
) -> bool {
    match expression {
        QueryExpr::Term(QueryTerm::Text { field, value }) => match field {
            QueryField::Any => haystacks(path, fields)
                .iter()
                .any(|hay| hay.contains(value)),
            QueryField::Tags => tags_haystack(path).contains(value),
            QueryField::FileName => file_name_haystack(path).contains(value),
            // `path:` is the whole location including the file's own name, so
            // a full path finds its file; `folder:` stays with the parents.
            // Either also matches by canonical location, so a relative query
            // still finds an absolute answer and the other way around.
            QueryField::Path => {
                match_location_term(resolved, value, &full_path_haystack(path), path)
            }
            QueryField::Folder => match_location_term(
                resolved,
                value,
                &path_haystack(path),
                path.parent().unwrap_or_else(|| Path::new("")),
            ),
        },
        QueryExpr::Term(QueryTerm::MediaType(media_type)) => match media_type {
            QueryMediaType::Video => is_supported_video(path),
            QueryMediaType::Image => is_supported_image(path),
        },
        QueryExpr::Term(QueryTerm::Extension(extension)) => path
            .extension()
            .is_some_and(|actual| actual.to_string_lossy().eq_ignore_ascii_case(extension)),
        QueryExpr::Term(QueryTerm::Size {
            comparison,
            bytes,
            upper,
        }) => fs::metadata(path)
            .map(|metadata| {
                let length = metadata.len();
                match upper {
                    Some(upper) => length >= *bytes && length < *upper,
                    None => compare(length, *comparison, *bytes),
                }
            })
            .unwrap_or(false),
        QueryExpr::Term(QueryTerm::Duration {
            comparison,
            ms,
            upper,
        }) => durations
            .get(path)
            .copied()
            .is_some_and(|length| match upper {
                Some(upper) => length >= *ms && length < *upper,
                None => compare(length, *comparison, *ms),
            }),
        QueryExpr::Term(QueryTerm::Date {
            field,
            comparison,
            date,
        }) => field_timestamp(path, *field).is_some_and(|actual| match date {
            DateThreshold::Calendar(date) => {
                calendar_date(actual).is_some_and(|actual| compare(actual, *comparison, *date))
            }
            DateThreshold::Timestamp(timestamp) => compare(actual, *comparison, *timestamp),
        }),
        QueryExpr::Term(QueryTerm::DateRange { field, start, end }) => {
            field_timestamp(path, *field)
                .and_then(calendar_date)
                .is_some_and(|actual| *start <= actual && actual <= *end)
        }
        QueryExpr::Not(expression) => !matches_query(path, expression, fields, resolved, durations),
        QueryExpr::And(left, right) => {
            matches_query(path, left, fields, resolved, durations)
                && matches_query(path, right, fields, resolved, durations)
        }
        QueryExpr::Or(left, right) => {
            matches_query(path, left, fields, resolved, durations)
                || matches_query(path, right, fields, resolved, durations)
        }
    }
}

/// The file's created or modified timestamp, or `None` when the file or
/// the timestamp cannot be read.
fn field_timestamp(path: &Path, field: DateField) -> Option<SystemTime> {
    let metadata = fs::metadata(path).ok()?;
    match field {
        DateField::Created => metadata.created().ok(),
        DateField::Modified => metadata.modified().ok(),
    }
}

fn compare<T: PartialOrd>(actual: T, comparison: Comparison, expected: T) -> bool {
    match comparison {
        Comparison::Equal => actual == expected,
        Comparison::Less => actual < expected,
        Comparison::LessOrEqual => actual <= expected,
        Comparison::Greater => actual > expected,
        Comparison::GreaterOrEqual => actual >= expected,
    }
}

/// The lowercased text of each part of `path` that is being searched. The tags
/// are read from the name rather than the filesystem, so this stays free of the
/// per-candidate `stat` a lookup would cost.
fn haystacks(path: &Path, fields: SearchFields) -> Vec<String> {
    let mut haystacks = Vec::with_capacity(3);
    if fields.tags {
        haystacks.push(tags_haystack(path));
    }
    if fields.file_name {
        haystacks.push(file_name_haystack(path));
    }
    if fields.path {
        haystacks.push(path_haystack(path));
    }
    haystacks
}

fn tags_haystack(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    tags::Tags::parse_file_name(&name)
        .into_values()
        .join(" ")
        .to_lowercase()
}

fn file_name_haystack(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    tags::Tags::default().apply_to_file(&name).to_lowercase()
}

fn path_haystack(path: &Path) -> String {
    path.parent()
        .unwrap_or_else(|| Path::new(""))
        .to_string_lossy()
        .to_lowercase()
}

fn full_path_haystack(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

/// The `path:` query naming `location`: quoted when the value carries
/// whitespace, quotes, or parentheses the tokenizer would otherwise split,
/// with `\` and `"` escaped for the quoted form.
pub fn path_query_for(location: &Path) -> String {
    let value = location.to_string_lossy();
    if value
        .chars()
        .any(|character| character.is_whitespace() || matches!(character, '"' | '(' | ')'))
    {
        let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
        format!("path:\"{escaped}\"")
    } else {
        format!("path:{value}")
    }
}

/// Every `path:` and `folder:` value in the query with whether it stands
/// outside a `NOT`, quotes already stripped by the tokenizer. A negated term
/// only ever removes candidates, so walking its folder would list files
/// merely to throw them away — but matching still needs its value.
fn path_terms(expression: &QueryExpr) -> Vec<(String, bool)> {
    let mut terms = Vec::new();
    collect_path_terms(expression, false, &mut terms);
    terms
}

fn collect_path_terms(expression: &QueryExpr, negated: bool, out: &mut Vec<(String, bool)>) {
    match expression {
        QueryExpr::Term(QueryTerm::Text {
            field: QueryField::Path | QueryField::Folder,
            value,
        }) => out.push((value.clone(), !negated)),
        QueryExpr::Term(_) => {}
        QueryExpr::Not(inner) => collect_path_terms(inner, !negated, out),
        QueryExpr::And(left, right) | QueryExpr::Or(left, right) => {
            collect_path_terms(left, negated, out);
            collect_path_terms(right, negated, out);
        }
    }
}

/// Whether a `path:`/`folder:` value is shaped like a location rather than a
/// name fragment. A bare word resolved against the working directory would
/// silently retarget the query to whatever Toka happened to be started from,
/// so only path-shaped values ever touch the filesystem.
fn is_path_shaped(value: &str) -> bool {
    value.contains(['/', '\\']) || value.starts_with('~')
}

/// A `path:` or `folder:` value as a filesystem path: `~/` names the viewer's
/// home (`~other/` is not expanded), everything else is taken as given,
/// relative to wherever Toka runs.
fn expand_location(value: &str) -> PathBuf {
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        if let Some(home) = dirs::home_dir() {
            // Without the trim, `~//etc` joins an absolute rest and escapes
            // the home folder entirely.
            return home.join(rest.trim_start_matches(['/', '\\']));
        }
    } else if value == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    PathBuf::from(value)
}

/// Every playable file of the requested kind the query names directly: each
/// positive `path:` or `folder:` value that exists on disk contributes its
/// file, or a folder's whole contents. Walked from the canonical top with
/// traversal spellings below it, the way a scan stores its rows, so files
/// the index already knows deduplicate. Each value walks with a fresh visited
/// set: sharing one across values would prune traversal spellings another
/// value still needs to match by. Values naming nothing are left to the
/// index's substring match.
fn filesystem_candidates(
    terms: &[(String, bool)],
    media_type: MediaType,
) -> (Vec<PathBuf>, HashSet<String>) {
    let mut files = Vec::new();
    let mut walked = HashSet::new();
    for (value, positive) in terms {
        if !positive || !is_path_shaped(value) {
            continue;
        }
        let Ok(real) = std::fs::canonicalize(expand_location(value)) else {
            continue;
        };
        if real.parent().is_none() {
            // A whole-machine walk is never what a search means.
            continue;
        }
        if real.is_file() {
            if is_supported_media(&real, media_type) {
                walked.insert(value.clone());
                files.push(real);
            }
        } else if real.is_dir() {
            walked.insert(value.clone());
            collect_media_recursive(&real, &mut files, &mut HashSet::new(), media_type);
        }
    }
    (files, walked)
}

/// Every supported video and image under `directory` and its subfolders.
/// Symlinked folders are followed once each, so a link back up the tree
/// cannot loop; entries that cannot be read are skipped.
fn collect_media_recursive(
    directory: &Path,
    out: &mut Vec<PathBuf>,
    visited: &mut HashSet<PathBuf>,
    media_type: MediaType,
) {
    let Ok(real) = std::fs::canonicalize(directory) else {
        return;
    };
    if real.parent().is_none() {
        // A symlink to the filesystem root: following it would scan the
        // whole machine.
        return;
    }
    if !visited.insert(real) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_media_recursive(&path, out, visited, media_type);
        } else if path.is_file() && is_supported_media(&path, media_type) {
            // Joined, not canonicalized: a file reached through a symlink
            // keeps the traversal spelling the query names, the way a scan
            // stores it — canonicalizing here would strand it outside the
            // folder it was found under.
            out.push(path);
        }
    }
}

/// A `path:`/`folder:` value resolved once per search: the folded form for
/// substring matching and, for values naming somewhere real, the canonical
/// location for prefix matching. The query side is resolved once; each
/// candidate file is still canonicalized on a substring miss.
struct ResolvedPathTerm {
    value: String,
    folded: String,
    location: Option<PathBuf>,
}

fn resolve_path_terms(terms: &[(String, bool)]) -> Vec<ResolvedPathTerm> {
    let mut resolved = Vec::new();
    for (value, _) in terms {
        if resolved
            .iter()
            .any(|term: &ResolvedPathTerm| term.value == *value)
        {
            continue;
        }
        let location = if is_path_shaped(value) {
            let candidate = expand_location(value);
            if candidate.exists() {
                std::fs::canonicalize(candidate).ok()
            } else {
                None
            }
        } else {
            None
        };
        resolved.push(ResolvedPathTerm {
            value: value.clone(),
            folded: value.to_lowercase(),
            location,
        });
    }
    resolved
}

/// A `path:`/`folder:` term against its haystack. Values that resolve to a
/// real location match by containment only — the spelling prefix first
/// (free), canonicalization for spelling variants — so `path:/trip` never
/// pulls in `/trip-old`; anything else falls back to substring matching.
/// `target` is the file itself for `path:`, its parent for `folder:`.
fn match_location_term(
    resolved: &[ResolvedPathTerm],
    value: &str,
    haystack: &str,
    target: &Path,
) -> bool {
    match resolved.iter().find(|term| term.value == value) {
        Some(term) => match term.location.as_deref() {
            Some(want) => target.starts_with(want) || location_under(Some(want), target),
            None => haystack.contains(&term.folded),
        },
        // Unreachable: `resolved` covers every value in the expression.
        // Recompute rather than mis-match if it ever isn't.
        None => haystack.contains(&value.to_lowercase()) || location_contains(value, target),
    }
}

/// Whether `target` sits at or under the resolved `location`.
fn location_under(location: Option<&Path>, target: &Path) -> bool {
    let Some(want) = location else {
        return false;
    };
    let Ok(have) = std::fs::canonicalize(target) else {
        return false;
    };
    have == want || have.starts_with(want)
}

/// Whether `target` sits at or under the location `value` names, resolving
/// both sides. In practice only reached through the pre-resolved form above.
fn location_contains(value: &str, target: &Path) -> bool {
    if !is_path_shaped(value) {
        return false;
    }
    let location = expand_location(value);
    if !location.exists() {
        return false;
    }
    let (Ok(want), Ok(have)) = (
        std::fs::canonicalize(&location),
        std::fs::canonicalize(target),
    ) else {
        return false;
    };
    have == want || have.starts_with(&want)
}

pub fn is_supported_video(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_lowercase)
            .as_deref(),
        Some("mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" | "mpeg" | "mpg" | "mpe")
    )
}

pub fn is_supported_image(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_lowercase)
            .as_deref(),
        Some(
            "jpg"
                | "jpeg"
                | "png"
                | "webp"
                | "gif"
                | "bmp"
                | "tiff"
                | "tif"
                | "heic"
                | "heif"
                | "avif"
        )
    )
}

pub fn is_supported_media(path: &Path, media_type: MediaType) -> bool {
    match media_type {
        MediaType::Videos => is_supported_video(path),
        MediaType::Images => is_supported_image(path),
        MediaType::Both => is_supported_video(path) || is_supported_image(path),
    }
}

pub(crate) fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.len() > 0)
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, sync::Mutex};
    use tempfile::tempdir;

    struct FakeProvider {
        paths: Mutex<Vec<PathBuf>>,
        whole_path_asks: Mutex<Vec<bool>>,
        durations: HashMap<PathBuf, u64>,
    }

    impl FakeProvider {
        fn new(paths: Vec<PathBuf>) -> Self {
            Self::with_durations(paths, HashMap::new())
        }

        fn with_durations(paths: Vec<PathBuf>, durations: HashMap<PathBuf, u64>) -> Self {
            Self {
                paths: Mutex::new(paths),
                whole_path_asks: Mutex::new(Vec::new()),
                durations,
            }
        }
    }

    impl SearchProvider for FakeProvider {
        fn candidates(
            &self,
            _query: &str,
            whole_path: bool,
            _context: &SearchLogContext,
        ) -> Result<CandidateSet, SearchError> {
            self.whole_path_asks.lock().unwrap().push(whole_path);
            Ok(CandidateSet {
                paths: self.paths.lock().unwrap().clone(),
                durations: self.durations.clone(),
            })
        }

        fn durations_for(&self, paths: &[PathBuf]) -> HashMap<PathBuf, u64> {
            paths
                .iter()
                .filter_map(|path| self.durations.get(path).map(|ms| (path.clone(), *ms)))
                .collect()
        }

        fn has_files_under(&self, folder: &Path) -> Option<bool> {
            Some(
                self.paths
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|path| path.starts_with(folder)),
            )
        }
    }

    fn request(query: &str) -> SearchRequest {
        SearchRequest {
            query: query.into(),
            page: 1,
            page_size: PAGE_SIZE,
            search_id: None,
            fields: SearchFields::default(),
            media_type: MediaType::default(),
            sort: SearchSort::default(),
        }
    }

    fn sorted(query: &str, field: SortField, direction: SortDirection) -> SearchRequest {
        let mut asked = request(query);
        asked.sort = SearchSort { field, direction };
        asked
    }

    struct ErrorProvider;

    impl SearchProvider for ErrorProvider {
        fn candidates(
            &self,
            _query: &str,
            _whole_path: bool,
            _context: &SearchLogContext,
        ) -> Result<CandidateSet, SearchError> {
            Err(SearchError::Provider("backend unavailable".into()))
        }
    }

    #[test]
    fn records_search_provider_errors_with_the_original_request() {
        let directory = tempdir().unwrap();
        let log_path = directory.path().join("search.log");
        let logger = Arc::new(SearchLogger::new(log_path.clone()));
        let engine = SearchEngine::new_with_logger(Arc::new(ErrorProvider), logger);
        let mut search = request("  summer vacation  ");
        search.fields = SearchFields {
            tags: false,
            file_name: true,
            path: true,
        };
        search.media_type = MediaType::Both;

        assert_eq!(
            engine.search(search).unwrap_err().to_string(),
            "backend unavailable"
        );
        let line = fs::read_to_string(log_path).unwrap();
        let entry: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(entry["kind"], "error");
        assert_eq!(entry["query"], "  summer vacation  ");
        assert_eq!(entry["fields"]["tags"], false);
        assert_eq!(entry["fields"]["fileName"], true);
        assert_eq!(entry["fields"]["path"], true);
        assert_eq!(entry["mediaType"], "both");
        assert_eq!(entry["error"], "backend unavailable");
    }

    #[test]
    fn verbose_trace_captures_filtered_paths_and_returned_results() {
        let directory = tempdir().unwrap();
        let matched = directory.path().join("summer-trip.mp4");
        fs::write(&matched, b"video").unwrap();
        let skipped = directory.path().join("winter-trip.mp4");
        let engine = SearchEngine::new_with_logger(
            Arc::new(FakeProvider::new(vec![matched.clone(), skipped.clone()])),
            Arc::new(SearchLogger::with_verbose_capture()),
        );

        let page = engine.search(request("summer")).unwrap();

        assert_eq!(page.total_results, 1);
        let trace = engine.take_verbose_trace();
        assert!(
            trace.contains(&format!(
                "FILTERED OUT: {} (query did not match)",
                skipped.display()
            )),
            "{trace}"
        );
        assert!(trace.contains("RESULTS RETURNED TO APP:"), "{trace}");
        assert!(trace.contains(&matched.display().to_string()), "{trace}");
        assert!(engine.take_verbose_trace().is_empty());
    }

    #[test]
    fn match_count_captures_filtered_paths() {
        let directory = tempdir().unwrap();
        let matched = directory.path().join("summer-trip.mp4");
        fs::write(&matched, b"video").unwrap();
        let skipped = directory.path().join("winter-trip.mp4");
        let engine = SearchEngine::new_with_logger(
            Arc::new(FakeProvider::new(vec![matched, skipped.clone()])),
            Arc::new(SearchLogger::with_verbose_capture()),
        );

        assert_eq!(engine.match_count(request("summer")).unwrap(), 1);

        assert!(engine
            .take_verbose_trace()
            .contains(&format!("FILTERED OUT: {}", skipped.display())));
    }

    #[test]
    fn verbose_trace_is_empty_unless_the_logger_captures() {
        let directory = tempdir().unwrap();
        let matched = directory.path().join("summer-trip.mp4");
        fs::write(&matched, b"video").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![matched])));

        engine.search(request("summer")).unwrap();

        assert!(engine.take_verbose_trace().is_empty());
    }

    #[test]
    fn records_addon_identity_with_filtered_search_errors() {
        let directory = tempdir().unwrap();
        let log_path = directory.path().join("search.log");
        let logger = Arc::new(SearchLogger::new(log_path.clone()));
        let engine = SearchEngine::new_with_logger(Arc::new(ErrorProvider), logger);

        engine
            .search_filtered_for_addon(request("@sam"), "tiktok", "handle", |_| true)
            .unwrap_err();

        let line = fs::read_to_string(log_path).unwrap();
        let entry: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(entry["addonId"], "tiktok");
        assert_eq!(entry["addonCapture"], "handle");
    }

    #[test]
    fn search_returns_only_supported_files_containing_every_term() {
        let directory = tempdir().unwrap();
        let matching = directory.path().join("Summer Family Vacation.MP4");
        let missing_term = directory.path().join("summer-party.mov");
        let wrong_type = directory.path().join("summer-family-vacation.txt");
        for path in [&matching, &missing_term, &wrong_type] {
            fs::write(path, b"test").unwrap();
        }

        let provider = Arc::new(FakeProvider::new(vec![
            wrong_type,
            missing_term,
            matching.clone(),
        ]));
        let page = SearchEngine::new(provider)
            .search(request("family SUMMER"))
            .unwrap();

        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].file_name, "Summer Family Vacation.MP4");
        assert_eq!(page.results[0].extension, "mp4");
        assert!(!page.results[0].id.is_empty());
    }

    #[test]
    fn an_addon_filter_runs_before_shuffle_and_paging() {
        let directory = tempdir().unwrap();
        let mut paths = Vec::new();
        for number in 0..30 {
            for handle in ["@sam", "@sammy"] {
                let path = directory
                    .path()
                    .join(format!("2026-10-10_{handle}_{number:020}.mp4"));
                fs::write(&path, b"test").unwrap();
                paths.push(path);
            }
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let mut search = request("@sam");
        search.fields = SearchFields {
            tags: false,
            file_name: true,
            path: false,
        };

        let page = engine
            .search_filtered(search, |path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.contains("_@sam_"))
            })
            .unwrap();

        assert_eq!(page.total_results, 30);
        assert_eq!(page.total_pages, 2);
        assert_eq!(page.results.len(), PAGE_SIZE);
        assert!(page
            .results
            .iter()
            .all(|result| result.file_name.contains("_@sam_")));
    }

    #[test]
    fn search_skips_empty_media_files() {
        let directory = tempdir().unwrap();
        let empty = directory.path().join("empty.mp4");
        let matching = directory.path().join("matching.mp4");
        fs::write(&empty, b"").unwrap();
        fs::write(&matching, b"video").unwrap();

        let page = SearchEngine::new(Arc::new(FakeProvider::new(vec![empty, matching])))
            .search(request("mp4"))
            .unwrap();

        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].file_name, "matching.mp4");
    }

    #[test]
    fn search_lists_provider_video_paths_without_filesystem_access() {
        let protected = PathBuf::from("/protected/Downloads/Untitled.mov");
        let provider = Arc::new(FakeProvider::new(vec![protected.clone()]));

        let page = SearchEngine::new(provider)
            .search(request("untitled"))
            .unwrap();

        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].file_name, "Untitled.mov");
        assert_eq!(page.results[0].extension, "mov");
    }

    #[test]
    fn match_count_checks_current_results_without_changing_search_order() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 25);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));

        assert_eq!(engine.match_count(request("clip")).unwrap(), 25);
        let first = engine.search(request("clip")).unwrap();
        assert_eq!(first.total_results, 25);
    }

    #[test]
    fn search_reports_a_thumbnail_the_background_indexer_already_generated() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("clip.mp4");
        fs::write(&video, b"test").unwrap();
        let cached = thumbnails::cache_path(&video).unwrap();
        fs::write(&cached, b"thumbnail").unwrap();

        let page = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])))
            .search(request("clip"))
            .unwrap();

        assert_eq!(
            page.results[0].thumbnail_path,
            Some(cached.to_string_lossy().into_owned())
        );
        let _ = fs::remove_file(cached);
    }

    /// `count` clips named `clip-00.mp4` upwards, handed to the provider in
    /// reverse so nothing downstream can pass by keeping the order it was given.
    fn clips(directory: &Path, count: usize) -> Vec<PathBuf> {
        (0..count)
            .rev()
            .map(|number| {
                let path = directory.join(format!("clip-{number:02}.mp4"));
                fs::write(&path, b"test").unwrap();
                path
            })
            .collect()
    }

    fn names(page: &SearchPage) -> Vec<String> {
        page.results
            .iter()
            .map(|result| result.file_name.clone())
            .collect()
    }

    /// Every name `clips` wrote, in the order `sort` puts them in, so a set of
    /// results can be compared for what it holds rather than for its order.
    fn every_clip_name(count: usize) -> Vec<String> {
        (0..count)
            .map(|number| format!("clip-{number:02}.mp4"))
            .collect()
    }

    /// Clips whose names carry their sizes, so the expected order reads
    /// straight off the names: `sized_clips(dir, [30, 10])` writes a
    /// 30-byte `clip-30.mp4` and a 10-byte `clip-10.mp4`.
    fn sized_clips(directory: &Path, sizes: impl IntoIterator<Item = usize>) -> Vec<PathBuf> {
        sizes
            .into_iter()
            .map(|size| {
                let path = directory.join(format!("clip-{size}.mp4"));
                fs::write(&path, vec![0u8; size]).unwrap();
                path
            })
            .collect()
    }

    /// Three clips named for their age, to be stamped old, mid, and new by
    /// the date sort tests.
    fn clip_trio(directory: &Path) -> [PathBuf; 3] {
        ["clip-old.mp4", "clip-mid.mp4", "clip-new.mp4"].map(|name| {
            let path = directory.join(name);
            fs::write(&path, b"test").unwrap();
            path
        })
    }

    fn stamp_modified(path: &Path, seconds: u64) {
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    fn stamp_accessed(path: &Path, seconds: u64) {
        let file = fs::File::options().write(true).open(path).unwrap();
        let times = fs::FileTimes::new()
            .set_accessed(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds));
        file.set_times(times).unwrap();
    }

    fn page_two(query: &str) -> SearchRequest {
        SearchRequest {
            page: 2,
            ..request(query)
        }
    }

    #[test]
    fn search_deduplicates_and_paginates_results() {
        let directory = tempdir().unwrap();
        let mut paths = clips(directory.path(), 25);
        paths.push(paths[0].clone());

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = engine.search(request("clip")).unwrap();
        let second = engine.search(page_two("clip")).unwrap();

        assert_eq!(first.total_results, 25);
        assert_eq!(first.total_pages, 2);
        assert_eq!(first.results.len(), 24);
        assert_eq!(second.results.len(), 1);

        let mut every_name = [names(&first), names(&second)].concat();
        every_name.sort();
        assert_eq!(every_name, every_clip_name(25));
    }

    #[test]
    fn search_all_returns_every_match_in_one_answer() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = engine
            .search_all("clip".into(), SearchFields::default(), MediaType::default())
            .unwrap();

        assert_eq!(found.query, "clip");
        assert_eq!(found.total_results, 30);
        assert_eq!(found.total_pages, 2);
        let mut every_name = found
            .results
            .iter()
            .map(|result| result.file_name.clone())
            .collect::<Vec<_>>();
        every_name.sort();
        assert_eq!(every_name, every_clip_name(30));
        for result in &found.results {
            assert!(engine.video_path(&result.id).is_ok());
        }
    }

    #[test]
    fn search_all_stores_no_snapshot() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        engine
            .search_all("clip".into(), SearchFields::default(), MediaType::default())
            .unwrap();

        assert!(engine.snapshots.lock().unwrap().by_id.is_empty());
    }

    #[test]
    fn raw_candidates_returns_the_unfiltered_set_with_its_revision() {
        struct RevisionProvider {
            paths: Vec<PathBuf>,
        }
        impl SearchProvider for RevisionProvider {
            fn candidates(
                &self,
                _query: &str,
                _whole_path: bool,
                _context: &SearchLogContext,
            ) -> Result<CandidateSet, SearchError> {
                Ok(CandidateSet {
                    paths: self.paths.clone(),
                    durations: HashMap::new(),
                })
            }
            fn revision(&self) -> u64 {
                41
            }
        }
        let paths = vec![
            PathBuf::from("/media/archive/clip.mp4"),
            PathBuf::from("/media/clip.mp4"),
        ];
        let engine = SearchEngine::new(Arc::new(RevisionProvider {
            paths: paths.clone(),
        }));

        // A negation the engine would narrow: raw candidates keep the
        // provider's whole set, verbatim and in order.
        let (found, revision) = engine.raw_candidates("clip NOT archive").unwrap();

        assert_eq!(found.paths, paths);
        assert!(found.durations.is_empty());
        assert_eq!(revision, 41);
    }

    #[test]
    fn raw_candidates_asks_for_the_whole_path_set() {
        let provider = Arc::new(FakeProvider::new(vec![PathBuf::from("/media/clip.mp4")]));
        let engine = SearchEngine::new(provider.clone());

        engine.raw_candidates("clip").unwrap();

        assert_eq!(*provider.whole_path_asks.lock().unwrap(), [true]);
    }

    #[test]
    fn raw_candidates_follows_recorded_renames() {
        let directory = tempdir().unwrap();
        let previous = directory.path().join("old.mp4");
        let current = directory.path().join("new.mp4");
        fs::write(&current, b"video").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![previous.clone()])));
        let page = engine.search(request("old")).unwrap();
        engine
            .update_video_path(&page.results[0].id, current.clone())
            .unwrap();

        let (mut found, _) = engine.raw_candidates("old").unwrap();

        found.paths.sort();
        found.paths.dedup();
        assert_eq!(found.paths, vec![current]);
    }

    #[test]
    fn renamed_videos_keep_their_durations_under_the_new_name() {
        let directory = tempdir().unwrap();
        let previous = directory.path().join("old.mp4");
        let current = directory.path().join("new.mp4");
        fs::write(&current, b"video").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(
            vec![previous.clone()],
            [(previous, 61_500)].into_iter().collect(),
        )));
        let page = engine.search(request("old")).unwrap();
        engine
            .update_video_path(&page.results[0].id, current)
            .unwrap();

        let page = engine.search(request("new")).unwrap();

        assert_eq!(page.results.len(), 1);
        assert_eq!(page.results[0].file_name, "new.mp4");
        assert_eq!(page.results[0].duration_ms, Some(61_500));
    }

    #[test]
    fn search_all_rejects_an_empty_query() {
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));

        assert_eq!(
            engine
                .search_all("   ".into(), SearchFields::default(), MediaType::default())
                .unwrap_err()
                .to_string(),
            SearchError::InvalidQuery.to_string()
        );
    }

    #[test]
    fn search_keeps_the_page_size_and_rejects_invalid_page_requests() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), PAGE_SIZE + 1);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));

        let first = engine.search(request("clip")).unwrap();
        assert_eq!(first.page, 1);
        assert_eq!(first.page_size, 24);
        assert_eq!(first.total_results, 25);
        assert_eq!(first.total_pages, 2);

        let mut zero_page = request("clip");
        zero_page.page = 0;
        assert!(matches!(
            engine.search(zero_page),
            Err(SearchError::InvalidPage)
        ));

        let mut wrong_size = request("clip");
        wrong_size.page_size = 12;
        assert!(matches!(
            engine.search(wrong_size),
            Err(SearchError::InvalidPage)
        ));
    }

    /// An alphabetical list buries everything past the first screenful, which
    /// is the wrong answer to "find me something to watch".
    #[test]
    fn search_shuffles_results_rather_than_listing_them_by_name() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = names(&engine.search(request("clip")).unwrap());

        let mut by_name = found.clone();
        by_name.sort();
        assert_eq!(found.len(), 24);
        assert_ne!(found, by_name);
    }

    /// The pages after the first continue the order the first one started. A
    /// fresh shuffle per page would repeat some videos and skip others.
    #[test]
    fn search_keeps_one_order_across_the_pages_of_a_search() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = names(&engine.search(request("clip")).unwrap());
        let second = names(&engine.search(page_two("clip")).unwrap());

        let mut every_name = [first, second].concat();
        every_name.sort();
        assert_eq!(every_name, every_clip_name(30));
    }

    #[test]
    fn later_pages_use_the_first_pages_fixed_snapshot() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let provider = Arc::new(FakeProvider::new(paths));
        let engine = SearchEngine::new(provider.clone());
        let first = engine.search(request("clip")).unwrap();
        let replacement = directory.path().join("clip-99.mp4");
        fs::write(&replacement, b"test").unwrap();
        *provider.paths.lock().unwrap() = vec![replacement];
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id.clone());

        let second = engine.search(next_request).unwrap();

        assert_eq!(second.search_id, first.search_id);
        assert_eq!(second.total_results, 30);
        let mut every_name = [names(&first), names(&second)].concat();
        every_name.sort();
        assert_eq!(every_name, every_clip_name(30));
    }

    #[test]
    fn expired_snapshots_tell_the_caller_to_restart_from_page_one() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let engine =
            SearchEngine::new_with_snapshot_ttl(Arc::new(FakeProvider::new(paths)), Duration::ZERO);
        let first = engine.search(request("clip")).unwrap();
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id);

        let error = engine.search(next_request).unwrap_err();

        assert!(matches!(error, SearchError::SearchExpired));
        assert!(error.to_string().contains("page one"));
    }

    #[test]
    fn paging_keeps_a_snapshot_alive_past_its_original_expiry() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let engine = SearchEngine::new_with_snapshot_ttl(
            Arc::new(FakeProvider::new(paths)),
            Duration::from_millis(400),
        );
        let first = engine.search(request("clip")).unwrap();
        for _ in 0..3 {
            std::thread::sleep(Duration::from_millis(250));
            let mut next_request = page_two("clip");
            next_request.search_id = Some(first.search_id.clone());
            engine.search(next_request).unwrap();
        }
    }

    /// Asking the same question again is a new search, and gets a new order —
    /// otherwise a viewer who did not like what came back has no way to see the
    /// rest of what matched.
    #[test]
    fn search_gives_the_same_query_a_new_order_each_time() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = names(&engine.search(request("clip")).unwrap());
        let second = names(&engine.search(request("clip")).unwrap());

        assert_ne!(first, second);
    }

    /// A viewer who knows the name finds it in an alphabetical list faster
    /// than in a shuffle.
    #[test]
    fn search_lists_names_alphabetically_when_asked() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Name, SortDirection::Asc))
                .unwrap(),
        );

        assert_eq!(
            found,
            every_clip_name(30).into_iter().take(24).collect::<Vec<_>>()
        );
    }

    #[test]
    fn name_sort_descending_starts_from_the_end_of_the_alphabet() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Name, SortDirection::Desc))
                .unwrap(),
        );

        let mut expected = every_clip_name(30);
        expected.reverse();
        assert_eq!(found, expected.into_iter().take(24).collect::<Vec<_>>());
    }

    /// The smallest file answers "what is this tiny thing" and the largest
    /// answers "what is eating the disk".
    #[test]
    fn size_sort_starts_with_the_smallest_file() {
        let directory = tempdir().unwrap();
        let paths = sized_clips(directory.path(), [30, 10, 50, 20, 40]);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Size, SortDirection::Asc))
                .unwrap(),
        );

        assert_eq!(
            found,
            [
                "clip-10.mp4",
                "clip-20.mp4",
                "clip-30.mp4",
                "clip-40.mp4",
                "clip-50.mp4"
            ]
        );
    }

    #[test]
    fn size_sort_descending_starts_with_the_largest_file() {
        let directory = tempdir().unwrap();
        let paths = sized_clips(directory.path(), [30, 10, 50, 20, 40]);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Size, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(
            found,
            [
                "clip-50.mp4",
                "clip-40.mp4",
                "clip-30.mp4",
                "clip-20.mp4",
                "clip-10.mp4"
            ]
        );
    }

    /// A file that vanished between the index read and the sort has no size
    /// to sort by. It stays in the results — the viewer may still want its
    /// name — but always at the end, whichever direction was asked for.
    #[test]
    fn a_vanished_file_sorts_last_in_either_direction() {
        let directory = tempdir().unwrap();
        let mut paths = sized_clips(directory.path(), [20, 10]);
        let gone = directory.path().join("clip-gone.mp4");
        fs::write(&gone, b"test").unwrap();
        paths.push(gone.clone());
        fs::remove_file(&gone).unwrap();

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let ascending = names(
            &engine
                .search(sorted("clip", SortField::Size, SortDirection::Asc))
                .unwrap(),
        );
        let descending = names(
            &engine
                .search(sorted("clip", SortField::Size, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(ascending, ["clip-10.mp4", "clip-20.mp4", "clip-gone.mp4"]);
        assert_eq!(descending, ["clip-20.mp4", "clip-10.mp4", "clip-gone.mp4"]);
    }

    /// "Something short" is shortest first. "Something to settle into" is
    /// longest first.
    #[test]
    fn duration_sort_orders_by_length() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 3);
        let durations: HashMap<PathBuf, u64> = [
            (paths[0].clone(), 3_000),
            (paths[1].clone(), 1_000),
            (paths[2].clone(), 2_000),
        ]
        .into_iter()
        .collect();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(paths, durations)));

        let ascending = names(
            &engine
                .search(sorted("clip", SortField::Duration, SortDirection::Asc))
                .unwrap(),
        );
        let descending = names(
            &engine
                .search(sorted("clip", SortField::Duration, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(ascending, ["clip-01.mp4", "clip-00.mp4", "clip-02.mp4"]);
        assert_eq!(descending, ["clip-02.mp4", "clip-00.mp4", "clip-01.mp4"]);
    }

    /// A clip the probe has not reached yet has no length to sort by. It
    /// stays in the results, but always at the end, whichever direction
    /// was asked for.
    #[test]
    fn an_unprobed_clip_sorts_last_in_either_direction() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 3);
        let durations: HashMap<PathBuf, u64> =
            [(paths[1].clone(), 1_000), (paths[0].clone(), 3_000)]
                .into_iter()
                .collect();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(paths, durations)));

        let ascending = names(
            &engine
                .search(sorted("clip", SortField::Duration, SortDirection::Asc))
                .unwrap(),
        );
        let descending = names(
            &engine
                .search(sorted("clip", SortField::Duration, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(ascending, ["clip-01.mp4", "clip-02.mp4", "clip-00.mp4"]);
        assert_eq!(descending, ["clip-02.mp4", "clip-01.mp4", "clip-00.mp4"]);
    }

    #[test]
    fn duration_sort_parses_from_a_request() {
        let explicit: SearchRequest = serde_json::from_value(serde_json::json!({
            "query": "clip",
            "page": 1,
            "pageSize": 24,
            "sort": {"field": "duration", "direction": "desc"},
        }))
        .unwrap();

        assert_eq!(explicit.sort.field, SortField::Duration);
        assert_eq!(explicit.sort.direction, SortDirection::Desc);
    }

    /// "What did I just download" is newest first. "What have I kept the
    /// longest" is oldest first.
    #[test]
    fn modified_sort_starts_with_the_oldest_file() {
        let directory = tempdir().unwrap();
        let [old, mid, new] = clip_trio(directory.path());
        stamp_modified(&old, 10);
        stamp_modified(&mid, 20);
        stamp_modified(&new, 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![new, old, mid])));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Modified, SortDirection::Asc))
                .unwrap(),
        );

        assert_eq!(found, ["clip-old.mp4", "clip-mid.mp4", "clip-new.mp4"]);
    }

    #[test]
    fn modified_sort_descending_starts_with_the_newest_file() {
        let directory = tempdir().unwrap();
        let [old, mid, new] = clip_trio(directory.path());
        stamp_modified(&old, 10);
        stamp_modified(&mid, 20);
        stamp_modified(&new, 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![new, old, mid])));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Modified, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(found, ["clip-new.mp4", "clip-mid.mp4", "clip-old.mp4"]);
    }

    /// The last-watched video answers "what was I just watching".
    #[test]
    fn accessed_sort_starts_with_the_least_recently_read_file() {
        let directory = tempdir().unwrap();
        let [old, mid, new] = clip_trio(directory.path());
        stamp_accessed(&old, 10);
        stamp_accessed(&mid, 20);
        stamp_accessed(&new, 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![new, old, mid])));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Accessed, SortDirection::Asc))
                .unwrap(),
        );

        assert_eq!(found, ["clip-old.mp4", "clip-mid.mp4", "clip-new.mp4"]);
    }

    #[test]
    fn accessed_sort_descending_starts_with_the_most_recently_read_file() {
        let directory = tempdir().unwrap();
        let [old, mid, new] = clip_trio(directory.path());
        stamp_accessed(&old, 10);
        stamp_accessed(&mid, 20);
        stamp_accessed(&new, 30);

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![new, old, mid])));
        let found = names(
            &engine
                .search(sorted("clip", SortField::Accessed, SortDirection::Desc))
                .unwrap(),
        );

        assert_eq!(found, ["clip-new.mp4", "clip-mid.mp4", "clip-old.mp4"]);
    }

    /// Birthtime is a filesystem promise, not a portable one: where the
    /// platform reads distinct birthtimes the order follows them, and where
    /// it cannot the search still answers every match in a stable order.
    #[test]
    fn created_sort_follows_birthtimes_where_the_platform_reads_them() {
        let directory = tempdir().unwrap();
        let paths = clip_trio(directory.path());

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths.to_vec())));
        let ascending = names(
            &engine
                .search(sorted("clip", SortField::Created, SortDirection::Asc))
                .unwrap(),
        );
        let repeated = names(
            &engine
                .search(sorted("clip", SortField::Created, SortDirection::Asc))
                .unwrap(),
        );

        // A sorted search is stable: the same question twice keeps its
        // order, which a shuffle would not.
        assert_eq!(ascending, repeated);
        let mut set = ascending.clone();
        set.sort();
        assert_eq!(set, ["clip-mid.mp4", "clip-new.mp4", "clip-old.mp4"]);

        let birthtimes: Vec<_> = paths
            .iter()
            .map(|path| fs::metadata(path).unwrap().created().ok())
            .collect();
        let distinct = birthtimes.iter().all(Option::is_some)
            && birthtimes.iter().collect::<HashSet<_>>().len() == birthtimes.len();
        if distinct {
            let mut expected = paths.to_vec();
            expected.sort_by_key(|path| fs::metadata(path).unwrap().created().unwrap());
            let expected: Vec<String> = expected
                .iter()
                .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
                .collect();
            assert_eq!(ascending, expected);
        }
    }

    #[test]
    fn sorted_searches_keep_one_order_across_pages() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = engine
            .search(sorted("clip", SortField::Name, SortDirection::Asc))
            .unwrap();
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id.clone());
        next_request.sort = SearchSort {
            field: SortField::Name,
            direction: SortDirection::Asc,
        };

        let second = engine.search(next_request).unwrap();

        assert_eq!(
            [names(&first), names(&second)].concat(),
            every_clip_name(30)
        );
    }

    #[test]
    fn results_carry_provider_durations_on_every_page() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let durations: HashMap<PathBuf, u64> = paths
            .iter()
            .enumerate()
            // Every third clip unknown: gaps must read as unknown, never
            // zero, on both pages.
            .filter(|(number, _)| number % 3 != 0)
            .map(|(number, path)| (path.clone(), (number as u64 + 1) * 1000))
            .collect();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(
            paths.clone(),
            durations.clone(),
        )));
        let first = engine
            .search(sorted("clip", SortField::Name, SortDirection::Asc))
            .unwrap();
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id.clone());
        next_request.sort = SearchSort {
            field: SortField::Name,
            direction: SortDirection::Asc,
        };
        let second = engine.search(next_request).unwrap();

        for page in [&first, &second] {
            for result in &page.results {
                let path = paths
                    .iter()
                    .find(|path| path.file_name().unwrap().to_string_lossy() == result.file_name)
                    .unwrap();
                assert_eq!(result.duration_ms, durations.get(path).copied());
            }
        }
        assert!(first
            .results
            .iter()
            .any(|result| result.duration_ms.is_none()));
        assert!(first
            .results
            .iter()
            .any(|result| result.duration_ms.is_some()));
    }

    #[test]
    fn handed_pages_carry_provider_durations() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 3);
        let durations: HashMap<PathBuf, u64> = [(paths[0].clone(), 61_500)].into_iter().collect();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(
            paths.clone(),
            durations,
        )));

        let page = engine.page_of_videos("playlist".into(), paths.clone());

        assert_eq!(page.results.len(), 3);
        assert_eq!(page.results[0].duration_ms, Some(61_500));
        assert_eq!(page.results[1].duration_ms, None);
        assert_eq!(page.results[2].duration_ms, None);
    }

    /// Older frontends send no sort: they keep the shuffle they always had.
    #[test]
    fn a_request_without_a_sort_still_shuffles() {
        let request: SearchRequest = serde_json::from_value(serde_json::json!({
            "query": "clip",
            "page": 1,
            "pageSize": 24,
        }))
        .unwrap();

        assert_eq!(request.sort, SearchSort::default());
        assert_eq!(request.sort.field, SortField::Shuffle);

        let explicit: SearchRequest = serde_json::from_value(serde_json::json!({
            "query": "clip",
            "page": 1,
            "pageSize": 24,
            "sort": {"field": "modified", "direction": "desc"},
        }))
        .unwrap();

        assert_eq!(explicit.sort.field, SortField::Modified);
        assert_eq!(explicit.sort.direction, SortDirection::Desc);
    }

    /// A shuffle answers to no direction: a later page of one stays valid
    /// whichever direction it names — including across the Rust and
    /// frontend defaults, which need never agree.
    #[test]
    fn later_pages_of_a_shuffle_ignore_the_direction() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = engine
            .search(sorted("clip", SortField::Shuffle, SortDirection::Asc))
            .unwrap();
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id.clone());
        next_request.sort = SearchSort {
            field: SortField::Shuffle,
            direction: SortDirection::Desc,
        };

        let second = engine.search(next_request).unwrap();

        assert_eq!(second.search_id, first.search_id);
        assert_eq!(second.total_results, 30);
    }

    /// A later page belongs to the order the first page set. Asking for it
    /// in a different order is refused rather than mixing two orders on
    /// one screen; the caller starts the search again from page one.
    #[test]
    fn a_later_page_in_a_different_sort_tells_the_caller_to_restart_from_page_one() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 30);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));
        let first = engine
            .search(sorted("clip", SortField::Name, SortDirection::Asc))
            .unwrap();
        let mut next_request = page_two("clip");
        next_request.search_id = Some(first.search_id.clone());
        next_request.sort = SearchSort {
            field: SortField::Size,
            direction: SortDirection::Desc,
        };

        let error = engine.search(next_request).unwrap_err();

        assert!(matches!(error, SearchError::SearchExpired));
    }

    #[test]
    fn result_ids_are_opaque_and_do_not_reveal_paths() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("private-name.mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video.clone()])));

        let page = engine.search(request("private-name")).unwrap();
        let result = &page.results[0];

        assert!(!result.id.contains("private-name"));
        assert!(!result.id.contains(&video.to_string_lossy().into_owned()));
        assert_eq!(engine.video_path(&result.id).unwrap(), video);
    }

    #[test]
    fn search_covers_tags_filename_and_path_by_default() {
        let directory = tempdir().unwrap();
        let folder = directory.path().join("holiday-footage");
        fs::create_dir(&folder).unwrap();
        let video = folder.join("Beach day [home].mp4");
        fs::write(&video, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![video]));
        let engine = SearchEngine::new(provider.clone());

        assert_eq!(
            engine
                .search(request("beach holiday-footage"))
                .unwrap()
                .total_results,
            1
        );
        assert_eq!(*provider.whole_path_asks.lock().unwrap(), [true]);
    }

    #[test]
    fn searching_tags_alone_ignores_the_rest_of_the_name() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("Beach day [home].mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])));
        let tags_only = |query: &str| SearchRequest {
            fields: SearchFields {
                tags: true,
                file_name: false,
                path: false,
            },
            ..request(query)
        };

        assert_eq!(engine.search(tags_only("home")).unwrap().total_results, 1);
        assert_eq!(engine.search(tags_only("beach")).unwrap().total_results, 0);
    }

    #[test]
    fn searching_the_file_name_alone_ignores_its_tag_block() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("Beach day [home].mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])));
        let name_only = |query: &str| SearchRequest {
            fields: SearchFields {
                tags: false,
                file_name: true,
                path: false,
            },
            ..request(query)
        };

        assert_eq!(engine.search(name_only("beach")).unwrap().total_results, 1);
        assert_eq!(engine.search(name_only("home")).unwrap().total_results, 0);
    }

    #[test]
    fn searching_the_path_matches_the_folder_and_widens_the_candidate_set() {
        let directory = tempdir().unwrap();
        let folder = directory.path().join("Holiday");
        fs::create_dir(&folder).unwrap();
        let video = folder.join("clip.mp4");
        fs::write(&video, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![video]));
        let engine = SearchEngine::new(provider.clone());
        let with_path = |path: bool| SearchRequest {
            fields: SearchFields {
                tags: true,
                file_name: true,
                path,
            },
            ..request("holiday")
        };

        assert_eq!(engine.search(with_path(false)).unwrap().total_results, 0);
        assert_eq!(engine.search(with_path(true)).unwrap().total_results, 1);
        assert_eq!(*provider.whole_path_asks.lock().unwrap(), [false, true]);
    }

    #[test]
    fn path_search_covers_every_ancestor_folder() {
        let directory = tempdir().unwrap();
        let parent = directory.path().join("Family Archive");
        let grandchild = parent.join("2026").join("October");
        fs::create_dir_all(&grandchild).unwrap();
        let video = grandchild.join("clip.mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])));
        let path_only = |query: &str| SearchRequest {
            fields: SearchFields {
                tags: false,
                file_name: false,
                path: true,
            },
            ..request(query)
        };

        assert_eq!(
            engine
                .search(path_only("family october"))
                .unwrap()
                .total_results,
            1
        );
        assert_eq!(
            engine.search(path_only("missing")).unwrap().total_results,
            0
        );
    }

    #[test]
    fn every_term_may_match_a_different_selected_field() {
        let directory = tempdir().unwrap();
        let folder = directory.path().join("Holiday");
        fs::create_dir(&folder).unwrap();
        let video = folder.join("clip [home].mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])));
        let all_fields = |query: &str| SearchRequest {
            fields: SearchFields {
                tags: true,
                file_name: true,
                path: true,
            },
            ..request(query)
        };

        assert_eq!(
            engine
                .search(all_fields("holiday clip home"))
                .unwrap()
                .total_results,
            1
        );
        assert_eq!(
            engine
                .search(all_fields("holiday absent"))
                .unwrap()
                .total_results,
            0
        );
    }

    #[test]
    fn advanced_search_or_matches_either_branch() {
        let directory = tempdir().unwrap();
        let summer = directory.path().join("summer.mp4");
        let winter = directory.path().join("winter.mp4");
        let spring = directory.path().join("spring.mp4");
        for path in [&summer, &winter, &spring] {
            fs::write(path, b"test").unwrap();
        }

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![
            summer.clone(),
            winter.clone(),
            spring,
        ])));
        let page = engine.search(request("summer OR winter")).unwrap();

        let mut found = names(&page);
        found.sort();
        assert_eq!(found, ["summer.mp4", "winter.mp4"]);
    }

    #[test]
    fn explicit_and_matches_implicit_and() {
        let directory = tempdir().unwrap();
        let matching = directory.path().join("summer holiday.mp4");
        let partial = directory.path().join("summer work.mp4");
        for path in [&matching, &partial] {
            fs::write(path, b"test").unwrap();
        }
        let paths = vec![matching, partial];
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));

        assert_eq!(
            names(&engine.search(request("summer AND holiday")).unwrap()),
            names(&engine.search(request("summer holiday")).unwrap())
        );
    }

    #[test]
    fn advanced_search_and_binds_tighter_than_or() {
        let directory = tempdir().unwrap();
        let summer = directory.path().join("summer.mp4");
        let winter_beach = directory.path().join("winter beach.mp4");
        let winter_party = directory.path().join("winter party.mp4");
        for path in [&summer, &winter_beach, &winter_party] {
            fs::write(path, b"test").unwrap();
        }

        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![
            summer,
            winter_beach,
            winter_party,
        ])));
        let page = engine.search(request("summer OR winter beach")).unwrap();

        let mut found = names(&page);
        found.sort();
        assert_eq!(found, ["summer.mp4", "winter beach.mp4"]);
    }

    #[test]
    fn advanced_search_supports_parentheses_and_field_qualifiers() {
        let directory = tempdir().unwrap();
        let holiday = directory.path().join("Holiday");
        let other = directory.path().join("Other");
        fs::create_dir(&holiday).unwrap();
        fs::create_dir(&other).unwrap();
        let holiday_home = holiday.join("clip [home].mp4");
        let holiday_work = holiday.join("clip [work].mp4");
        let other_home = other.join("different [home].mp4");
        let other_filename = other.join("home clip.mp4");
        for path in [&holiday_home, &holiday_work, &other_home, &other_filename] {
            fs::write(path, b"test").unwrap();
        }

        let provider = Arc::new(FakeProvider::new(vec![
            holiday_home,
            holiday_work,
            other_home,
            other_filename.clone(),
        ]));
        let engine = SearchEngine::new(provider.clone());

        let page = engine
            .search(request("(tags:home OR path:Holiday) AND filename:clip"))
            .unwrap();
        let mut found = names(&page);
        found.sort();
        assert_eq!(found, ["clip [home].mp4", "clip [work].mp4"]);
        assert_eq!(*provider.whole_path_asks.lock().unwrap(), [true]);

        let filename_only = engine.search(request("filename:home")).unwrap();
        assert_eq!(names(&filename_only), ["home clip.mp4"]);
    }

    #[test]
    fn path_searches_the_whole_path_while_folder_stays_with_the_parents() {
        let directory = tempdir().unwrap();
        let holiday = directory.path().join("Holiday");
        fs::create_dir(&holiday).unwrap();
        let video = holiday.join("clip.mp4");
        fs::write(&video, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![video])));

        assert_eq!(
            names(&engine.search(request("path:clip")).unwrap()),
            ["clip.mp4"]
        );
        assert!(names(&engine.search(request("folder:clip")).unwrap()).is_empty());
        assert_eq!(
            names(&engine.search(request("path:Holiday")).unwrap()),
            ["clip.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("folder:Holiday")).unwrap()),
            ["clip.mp4"]
        );
    }

    #[test]
    fn path_queries_find_videos_in_folders_the_index_does_not_cover() {
        let directory = tempdir().unwrap();
        let shoots = directory.path().join("my shoots");
        let nested = shoots.join("day one");
        fs::create_dir_all(&nested).unwrap();
        fs::write(shoots.join("clip.mp4"), b"test").unwrap();
        fs::write(nested.join("extra.mkv"), b"test").unwrap();
        fs::write(nested.join("notes.txt"), b"test").unwrap();
        // The index knows nothing: every answer has to come from the folder.
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        let query = format!("path:\"{}\"", shoots.display());

        let mut found = names(&engine.search(request(&query)).unwrap());
        found.sort();

        assert_eq!(found, ["clip.mp4", "extra.mkv"]);
    }

    #[test]
    fn path_queries_match_a_single_video_by_its_full_path() {
        let directory = tempdir().unwrap();
        let clip = directory.path().join("clip.mp4");
        fs::write(&clip, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        let query = format!("path:\"{}\"", clip.display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    fn path_queries_survive_a_broken_index_when_the_folder_exists() {
        let directory = tempdir().unwrap();
        let clip = directory.path().join("clip.mp4");
        fs::write(&clip, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(ErrorProvider));
        let query = format!("path:\"{}\"", directory.path().display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    fn path_queries_without_an_index_still_report_a_missing_folder() {
        // `ts` gone and nothing on disk: the provider failure stands, rather
        // than a quiet empty answer.
        let engine = SearchEngine::new(Arc::new(ErrorProvider));

        let error = engine
            .search(request("path:/no/such/folder/anywhere"))
            .unwrap_err();

        assert!(matches!(error, SearchError::Provider(_)), "{error}");
    }

    #[test]
    fn path_fallback_refuses_queries_it_cannot_answer_whole() {
        let directory = tempdir().unwrap();
        let clip = directory.path().join("clip.mp4");
        fs::write(&clip, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(ErrorProvider));
        let or_query = format!("path:\"{}\" OR tags:elsewhere", directory.path().display());

        // The `tags:` half needs the index: failing honestly beats a partial
        // answer dressed as complete.
        let error = engine.search(request(&or_query)).unwrap_err();
        assert!(matches!(error, SearchError::Provider(_)), "{error}");

        // Every match still comes from named folders here, so the fallback
        // stands: narrowing with `AND`, or another `path:` branch.
        let and_query = format!("path:\"{}\" AND filename:clip", directory.path().display());
        assert_eq!(
            names(&engine.search(request(&and_query)).unwrap()),
            ["clip.mp4"]
        );
        let both_query = format!(
            "path:\"{}\" OR path:\"{}\"",
            directory.path().display(),
            directory.path().display()
        );
        assert_eq!(
            names(&engine.search(request(&both_query)).unwrap()),
            ["clip.mp4"]
        );

        // A branch the walk never visited still needs the index, even beside
        // a covered one: a bare fragment, or a missing location.
        let bare_query = format!("path:\"{}\" OR path:clip", directory.path().display());
        let error = engine.search(request(&bare_query)).unwrap_err();
        assert!(matches!(error, SearchError::Provider(_)), "{error}");
        let missing_query = format!(
            "path:\"{}\" OR path:/no/such/folder/anywhere",
            directory.path().display()
        );
        let error = engine.search(request(&missing_query)).unwrap_err();
        assert!(matches!(error, SearchError::Provider(_)), "{error}");
    }

    #[test]
    fn resolved_path_queries_match_by_containment_not_substring() {
        let directory = tempdir().unwrap();
        let trip = directory.path().join("trip");
        let old = directory.path().join("trip-old");
        fs::create_dir_all(&trip).unwrap();
        fs::create_dir_all(&old).unwrap();
        fs::write(trip.join("clip.mp4"), b"test").unwrap();
        fs::write(old.join("other.mp4"), b"test").unwrap();
        // Canonical, as the production index stores its paths.
        let clip = std::fs::canonicalize(trip.join("clip.mp4")).unwrap();
        let stale = std::fs::canonicalize(old.join("other.mp4")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![clip, stale])));
        let query = format!(
            "path:\"{}\"",
            std::fs::canonicalize(&trip).unwrap().display()
        );

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    fn a_path_query_for_one_file_excludes_its_suffixed_sibling() {
        let directory = tempdir().unwrap();
        fs::write(directory.path().join("clip.mp4"), b"test").unwrap();
        fs::write(directory.path().join("clip.mp4-copy.mp4"), b"test").unwrap();
        let clip = std::fs::canonicalize(directory.path().join("clip.mp4")).unwrap();
        let copy = std::fs::canonicalize(directory.path().join("clip.mp4-copy.mp4")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![clip.clone(), copy])));
        let query = format!("path:\"{}\"", clip.display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    fn folder_queries_check_the_parent_even_for_exact_files() {
        let directory = tempdir().unwrap();
        fs::write(directory.path().join("clip.mp4"), b"test").unwrap();
        let clip = std::fs::canonicalize(directory.path().join("clip.mp4")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![clip.clone()])));
        let file_query = format!("folder:\"{}\"", clip.display());

        assert!(names(&engine.search(request(&file_query)).unwrap()).is_empty());

        let dir_query = format!("folder:\"{}\"", clip.parent().unwrap().display());
        assert_eq!(
            names(&engine.search(request(&dir_query)).unwrap()),
            ["clip.mp4"]
        );
    }

    #[test]
    #[cfg(unix)]
    fn path_queries_keep_media_reached_through_a_symlink() {
        use std::os::unix::fs::symlink;

        let directory = tempdir().unwrap();
        let opened = directory.path().join("opened");
        let outside = directory.path().join("outside");
        fs::create_dir_all(&opened).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(opened.join("clip.mp4"), b"test").unwrap();
        fs::write(outside.join("other.mp4"), b"test").unwrap();
        symlink(&outside, opened.join("link")).unwrap();
        // The index knows nothing: the walk must carry the linked file in a
        // spelling the query still recognizes.
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        let query = format!("path:\"{}\"", opened.display());

        let mut found = names(&engine.search(request(&query)).unwrap());
        found.sort();

        assert_eq!(found, ["clip.mp4", "other.mp4"]);
    }

    #[test]
    #[cfg(unix)]
    fn overlapping_path_terms_keep_each_locations_traversal_spellings() {
        use std::os::unix::fs::symlink;

        let directory = tempdir().unwrap();
        let opened = directory.path().join("opened");
        let outside = directory.path().join("outside");
        fs::create_dir_all(&opened).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(opened.join("clip.mp4"), b"test").unwrap();
        fs::write(outside.join("other.mp4"), b"test").unwrap();
        symlink(&outside, opened.join("link")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        // Either order answers the same: the linked spelling satisfies both
        // branches however the walks run.
        for (first, second) in [(&outside, &opened), (&opened, &outside)] {
            let query = format!(
                "path:\"{}\" AND path:\"{}\"",
                first.display(),
                second.display()
            );
            assert_eq!(
                names(&engine.search(request(&query)).unwrap()),
                ["other.mp4"],
                "{query}"
            );
        }
    }

    #[test]
    fn path_fallback_answers_an_empty_folder_without_an_index() {
        let directory = tempdir().unwrap();
        let empty = directory.path().join("empty");
        fs::create_dir(&empty).unwrap();
        let engine = SearchEngine::new(Arc::new(ErrorProvider));
        let query = format!("path:\"{}\"", empty.display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(page.total_results, 0);
    }

    #[test]
    fn path_fallback_coverage_flips_under_negation() {
        let directory = tempdir().unwrap();
        let clip = directory.path().join("clip.mp4");
        fs::write(&clip, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(ErrorProvider));
        let dir = directory.path().display().to_string();

        // NOT ((NOT path) AND tags) also matches untagged files outside the
        // folder: the fallback cannot answer it whole.
        let partial = format!("NOT (NOT path:\"{dir}\" AND tags:banned)");
        let error = engine.search(request(&partial)).unwrap_err();
        assert!(matches!(error, SearchError::Provider(_)), "{error}");

        // NOT ((NOT path) OR tags) is just the folder minus tagged files.
        let whole = format!("NOT (NOT path:\"{dir}\" OR tags:banned)");
        assert_eq!(
            names(&engine.search(request(&whole)).unwrap()),
            ["clip.mp4"]
        );
    }

    #[test]
    fn path_fallback_logs_the_index_failure_it_survived() {
        let directory = tempdir().unwrap();
        let clip = directory.path().join("clip.mp4");
        fs::write(&clip, b"test").unwrap();
        let log_path = directory.path().join("search.log");
        let engine = SearchEngine::new_with_logger(
            Arc::new(ErrorProvider),
            Arc::new(SearchLogger::new(log_path.clone())),
        );
        let query = format!("path:\"{}\"", directory.path().display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
        let line = fs::read_to_string(&log_path).unwrap();
        let entry: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(entry["kind"], "error");
        assert_eq!(entry["error"], "backend unavailable");
    }

    #[test]
    fn only_path_shaped_values_touch_the_filesystem() {
        for bare in ["clip", "clip.mp4", "Holiday"] {
            assert!(!is_path_shaped(bare), "{bare}");
        }
        for shaped in [
            "/Videos",
            "./clips",
            "my shoots/clip.mp4",
            "~",
            "~/clips",
            "C:\\Videos",
        ] {
            assert!(is_path_shaped(shaped), "{shaped}");
        }
    }

    #[test]
    fn home_shorthand_expands_to_the_viewers_home() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(expand_location("~/clips"), home.join("clips"));
        assert_eq!(expand_location("~//clips"), home.join("clips"));
        assert_eq!(expand_location("~\\clips"), home.join("clips"));
        assert_eq!(expand_location("~"), home);
        assert_eq!(expand_location("/Videos"), PathBuf::from("/Videos"));
        assert_eq!(
            expand_location("~other/clips"),
            PathBuf::from("~other/clips")
        );
    }

    #[test]
    #[cfg(unix)]
    fn path_walks_follow_a_symlinked_folder_only_once() {
        use std::os::unix::fs::symlink;

        let directory = tempdir().unwrap();
        let shoots = directory.path().join("shoots");
        fs::create_dir(&shoots).unwrap();
        fs::write(shoots.join("clip.mp4"), b"test").unwrap();
        symlink(&shoots, shoots.join("loop")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        let query = format!("path:\"{}\"", shoots.display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    #[cfg(unix)]
    fn path_walks_do_not_follow_a_symlink_to_the_filesystem_root() {
        use std::os::unix::fs::symlink;

        let directory = tempdir().unwrap();
        let shoots = directory.path().join("shoots");
        fs::create_dir(&shoots).unwrap();
        fs::write(shoots.join("clip.mp4"), b"test").unwrap();
        symlink("/", shoots.join("root")).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));
        let query = format!("path:\"{}\"", shoots.display());

        let page = engine.search(request(&query)).unwrap();

        assert_eq!(names(&page), ["clip.mp4"]);
    }

    #[test]
    fn not_binds_tighter_than_and_and_or() {
        let directory = tempdir().unwrap();
        let summer_draft = directory.path().join("summer draft.mp4");
        let winter_final = directory.path().join("winter final.mp4");
        let winter_draft = directory.path().join("winter draft.mp4");
        for path in [&summer_draft, &winter_final, &winter_draft] {
            fs::write(path, b"test").unwrap();
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![
            summer_draft,
            winter_final,
            winter_draft,
        ])));

        let mut found = names(
            &engine
                .search(request(
                    "filename:summer OR filename:winter AND NOT filename:draft",
                ))
                .unwrap(),
        );
        found.sort();
        assert_eq!(found, ["summer draft.mp4", "winter final.mp4"]);
    }

    #[test]
    fn type_extension_and_folder_qualifiers_match_exact_metadata() {
        let directory = tempdir().unwrap();
        let archive = directory.path().join("Family Archive");
        fs::create_dir(&archive).unwrap();
        let photo = archive.join("Trip.JPEG");
        let video = archive.join("Trip.mp4");
        for path in [&photo, &video] {
            fs::write(path, b"test").unwrap();
        }
        let provider = Arc::new(FakeProvider::new(vec![photo, video]));
        let engine = SearchEngine::new(provider.clone());
        let both = |query: &str| SearchRequest {
            media_type: MediaType::Both,
            sort: SearchSort::default(),
            ..request(query)
        };

        assert_eq!(
            names(
                &engine
                    .search(both("type:image extension:jpeg folder:\"Family Archive\"",))
                    .unwrap(),
            ),
            ["Trip.JPEG"]
        );
        assert_eq!(
            names(
                &engine
                    .search(both("type:video extension:mp4 folder:archive"))
                    .unwrap(),
            ),
            ["Trip.mp4"]
        );
        assert_eq!(*provider.whole_path_asks.lock().unwrap(), [true, true]);
    }

    #[test]
    fn quoted_values_keep_spaces_and_escaped_quotes() {
        let directory = tempdir().unwrap();
        let phrase = directory.path().join("Family Trip.mp4");
        let quote = directory.path().join("Family \"Trip\".mp4");
        for path in [&phrase, &quote] {
            fs::write(path, b"test").unwrap();
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![phrase, quote])));

        assert_eq!(
            names(&engine.search(request("filename:\"family trip\"")).unwrap(),),
            ["Family Trip.mp4"]
        );
        assert_eq!(
            names(
                &engine
                    .search(request("filename:\"family \\\"trip\\\"\""))
                    .unwrap(),
            ),
            ["Family \"Trip\".mp4"]
        );
    }

    #[test]
    fn relative_date_thresholds_resolve_once_from_search_start() {
        let now = UNIX_EPOCH + Duration::from_secs(100 * 24 * 60 * 60);

        assert_eq!(
            parse_query_at("modified:>\"3 days ago\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::Greater,
                date: DateThreshold::Timestamp(now - Duration::from_secs(3 * 24 * 60 * 60)),
            })
        );
        assert_eq!(
            parse_query_at("modified:\"3 days ago\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::Equal,
                date: DateThreshold::Calendar(
                    subtract_calendar_days(calendar_date(now).unwrap(), 3).unwrap()
                ),
            })
        );
        assert_eq!(
            parse_query_at("created:>=\"1 week ago\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Created,
                comparison: Comparison::GreaterOrEqual,
                date: DateThreshold::Timestamp(now - Duration::from_secs(7 * 24 * 60 * 60)),
            })
        );
        assert_eq!(
            parse_query_at("created:\">= 1 day ago\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Created,
                comparison: Comparison::GreaterOrEqual,
                date: DateThreshold::Timestamp(now - Duration::from_secs(24 * 60 * 60)),
            })
        );
        assert_eq!(
            parse_query_at("modified:\">= last 30 minutes\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::GreaterOrEqual,
                date: DateThreshold::Timestamp(now - Duration::from_secs(30 * 60)),
            })
        );
        assert_eq!(
            parse_query_at("modified:\">= 30m ago\"", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::GreaterOrEqual,
                date: DateThreshold::Timestamp(now - Duration::from_secs(30 * 60)),
            })
        );
    }

    #[test]
    fn named_days_parse_to_local_calendar_days() {
        let now = UNIX_EPOCH + Duration::from_secs(100 * 24 * 60 * 60);
        let today = calendar_date(now).unwrap();
        let yesterday = subtract_calendar_days(today, 1).unwrap();

        assert_eq!(
            parse_query_at("created:today", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Created,
                comparison: Comparison::Equal,
                date: DateThreshold::Calendar(today),
            })
        );
        assert_eq!(
            parse_query_at("modified:yesterday", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::Equal,
                date: DateThreshold::Calendar(yesterday),
            })
        );
        assert_eq!(
            parse_query_at("modified:>yesterday", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Modified,
                comparison: Comparison::Greater,
                date: DateThreshold::Calendar(yesterday),
            })
        );
        assert_eq!(
            parse_query_at("created:>=TODAY", now).unwrap(),
            QueryExpr::Term(QueryTerm::Date {
                field: DateField::Created,
                comparison: Comparison::GreaterOrEqual,
                date: DateThreshold::Calendar(today),
            })
        );
    }

    #[test]
    fn date_ranges_parse_to_inclusive_calendar_endpoints() {
        let now = UNIX_EPOCH + Duration::from_secs(100 * 24 * 60 * 60);
        let today = calendar_date(now).unwrap();
        let yesterday = subtract_calendar_days(today, 1).unwrap();

        assert_eq!(
            parse_query_at("modified:2026-01-01..2026-03-31", now).unwrap(),
            QueryExpr::Term(QueryTerm::DateRange {
                field: DateField::Modified,
                start: CalendarDate {
                    year: 2026,
                    month: 1,
                    day: 1
                },
                end: CalendarDate {
                    year: 2026,
                    month: 3,
                    day: 31
                },
            })
        );
        assert_eq!(
            parse_query_at("created:yesterday..today", now).unwrap(),
            QueryExpr::Term(QueryTerm::DateRange {
                field: DateField::Created,
                start: yesterday,
                end: today,
            })
        );
        assert_eq!(
            parse_query_at("modified:01-15-1970..today", now).unwrap(),
            QueryExpr::Term(QueryTerm::DateRange {
                field: DateField::Modified,
                start: CalendarDate {
                    year: 1970,
                    month: 1,
                    day: 15
                },
                end: today,
            })
        );
        // A range over one day is a range, not an error.
        assert_eq!(
            parse_query_at("modified:today..today", now).unwrap(),
            QueryExpr::Term(QueryTerm::DateRange {
                field: DateField::Modified,
                start: today,
                end: today,
            })
        );
        for invalid in [
            "modified:2026-03-31..2026-01-01",
            "modified:2026-01-01..",
            "modified:..2026-01-01",
            "modified:>=2026-01-01..2026-03-31",
            "modified:today..soon",
        ] {
            assert!(
                parse_query_at(invalid, now).is_err(),
                "expected {invalid} to be rejected"
            );
        }
    }

    #[test]
    fn path_queries_quote_values_the_tokenizer_would_split() {
        assert_eq!(
            path_query_for(Path::new("/Videos/trip")),
            "path:/Videos/trip"
        );
        assert_eq!(
            path_query_for(Path::new("/My Videos/trip (2024)")),
            "path:\"/My Videos/trip (2024)\""
        );
        assert_eq!(
            path_query_for(Path::new("/Videos/say \"hi\"")),
            "path:\"/Videos/say \\\"hi\\\"\""
        );
        assert_eq!(
            path_query_for(Path::new("/Videos/a\\b \"c\"")),
            "path:\"/Videos/a\\\\b \\\"c\\\"\""
        );
        // And every escaped form parses back to the location it names.
        for location in [
            "/Videos/trip",
            "/My Videos/trip (2024)",
            "/Videos/say \"hi\"",
            "/Videos/a\\b \"c\"",
        ] {
            let query = path_query_for(Path::new(location));
            assert_eq!(
                parse_query(&query).unwrap(),
                QueryExpr::Term(QueryTerm::Text {
                    field: QueryField::Path,
                    value: location.to_owned(),
                }),
                "{query}"
            );
        }
    }

    #[test]
    fn unknown_field_names_remain_plain_text() {
        let directory = tempdir().unwrap();
        let matching = directory.path().join("camera:model.mp4");
        fs::write(&matching, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![matching])));

        assert_eq!(
            names(&engine.search(request("camera:model")).unwrap()),
            ["camera:model.mp4"]
        );
    }

    #[test]
    fn new_operators_reject_missing_or_unknown_values() {
        for invalid in [
            "NOT",
            "type:document",
            "extension:",
            "folder:",
            "modified:\"soon\"",
            "filename:\"unfinished",
        ] {
            assert!(
                parse_query(invalid).is_err(),
                "expected {invalid} to be rejected"
            );
        }
    }

    #[test]
    fn advanced_search_rejects_incomplete_expressions() {
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));

        assert!(matches!(
            engine.search(request("(clip OR movie")),
            Err(SearchError::InvalidQuery)
        ));
        assert!(matches!(
            engine.search(request("clip AND")),
            Err(SearchError::InvalidQuery)
        ));
        assert!(matches!(
            engine.search(request("AND clip")),
            Err(SearchError::InvalidQuery)
        ));
    }

    #[test]
    fn size_predicates_match_exact_sizes_and_ranges() {
        let directory = tempdir().unwrap();
        let small = directory.path().join("small.mp4");
        let target = directory.path().join("target.mp4");
        let huge = directory.path().join("huge.mp4");
        for (path, size) in [
            (&small, 100_000),
            (&target, 36_300_000),
            (&huge, 1_600_000_000),
        ] {
            fs::File::create(path).unwrap().set_len(size).unwrap();
        }
        let mid = directory.path().join("mid.mp4");
        let binary_low = directory.path().join("binary_low.mp4");
        let binary_high = directory.path().join("binary_high.mp4");
        fs::File::create(&binary_low)
            .unwrap()
            .set_len(1126)
            .unwrap();
        fs::File::create(&binary_high)
            .unwrap()
            .set_len(1228)
            .unwrap();
        fs::File::create(&mid).unwrap().set_len(18_500_000).unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![
            small,
            target,
            huge,
            mid,
            binary_low,
            binary_high,
        ])));

        assert_eq!(
            names(&engine.search(request("size:36.3mb")).unwrap()),
            ["target.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("size:18mb")).unwrap()),
            ["mid.mp4"]
        );
        assert!(names(&engine.search(request("size:19mb")).unwrap()).is_empty());
        assert!(names(&engine.search(request("size:18.6mb")).unwrap()).is_empty());
        assert_eq!(
            names(&engine.search(request("size:18.5mb")).unwrap()),
            ["mid.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("size:36mb")).unwrap()),
            ["target.mp4"]
        );
        assert!(names(&engine.search(request("size:36300001")).unwrap()).is_empty());
        // 1.1kib spans [1126.4, 1228.8) bytes: 1127..=1228.
        assert_eq!(
            names(&engine.search(request("size:1.1kib")).unwrap()),
            ["binary_high.mp4"]
        );
        // 1.0005kb spans [1000.5, 1000.6) bytes, which holds no whole byte.
        assert!(names(&engine.search(request("size:1.0005kb")).unwrap()).is_empty());
        // An explicit `=` stays an exact match.
        assert!(names(&engine.search(request("size:=18mb")).unwrap()).is_empty());
        assert_eq!(
            names(&engine.search(request("size:=36.3mb")).unwrap()),
            ["target.mp4"]
        );
        // Operators keep their plain threshold even with a fractional value.
        assert_eq!(
            names(&engine.search(request("size:>=18.5mb")).unwrap()).len(),
            3
        );
        let mut under = names(&engine.search(request("size:<1.5gb")).unwrap());
        under.sort();
        assert_eq!(
            under,
            [
                "binary_high.mp4",
                "binary_low.mp4",
                "mid.mp4",
                "small.mp4",
                "target.mp4"
            ]
        );
        let mut at_least = names(&engine.search(request("size:>=100kb")).unwrap());
        at_least.sort();
        assert_eq!(at_least, ["huge.mp4", "mid.mp4", "small.mp4", "target.mp4"]);
    }

    #[test]
    fn duration_predicates_match_lengths_units_and_ranges() {
        let directory = tempdir().unwrap();
        let short = directory.path().join("short.mp4");
        let medium = directory.path().join("medium.mp4");
        let long = directory.path().join("long.mp4");
        let unknown = directory.path().join("unknown.mp4");
        for path in [&short, &medium, &long, &unknown] {
            fs::write(path, b"test").unwrap();
        }
        let durations: HashMap<PathBuf, u64> = [
            (short.clone(), 45_500),
            (medium.clone(), 150_000),
            (long.clone(), 3_700_000),
        ]
        .into_iter()
        .collect();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(
            vec![short, medium, long, unknown],
            durations,
        )));

        // A bare length covers one step of its last digit: `45s` is the
        // 45th second, `2m` the third minute, `1h` the second hour.
        assert_eq!(
            names(&engine.search(request("duration:45s")).unwrap()),
            ["short.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("duration:2m")).unwrap()),
            ["medium.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("duration:1h")).unwrap()),
            ["long.mp4"]
        );
        assert!(names(&engine.search(request("duration:46s")).unwrap()).is_empty());
        // Bare numbers are seconds.
        assert_eq!(
            names(&engine.search(request("duration:150")).unwrap()),
            ["medium.mp4"]
        );
        // Long unit names read as their short ones do.
        let mut minute = names(&engine.search(request("duration:>1minute")).unwrap());
        minute.sort();
        assert_eq!(minute, ["long.mp4", "medium.mp4"]);
        let mut over = names(&engine.search(request("duration:>1m")).unwrap());
        over.sort();
        assert_eq!(over, ["long.mp4", "medium.mp4"]);
        let mut under = names(&engine.search(request("duration:<1m")).unwrap());
        under.sort();
        assert_eq!(under, ["short.mp4"]);
        let mut at_least = names(&engine.search(request("duration:>=150s")).unwrap());
        at_least.sort();
        assert_eq!(at_least, ["long.mp4", "medium.mp4"]);
        // Long millisecond names read as `ms` does.
        assert_eq!(
            names(
                &engine
                    .search(request("duration:150000milliseconds"))
                    .unwrap()
            ),
            ["medium.mp4"]
        );
        assert_eq!(
            names(
                &engine
                    .search(request("duration:150000millisecond"))
                    .unwrap()
            ),
            ["medium.mp4"]
        );
        // An explicit `=` stays an exact match.
        assert_eq!(
            names(&engine.search(request("duration:=150000ms")).unwrap()),
            ["medium.mp4"]
        );
        assert!(names(&engine.search(request("duration:=151s")).unwrap()).is_empty());
        // Operators keep their plain threshold even with a fraction.
        let mut half = names(&engine.search(request("duration:>=2.5m")).unwrap());
        half.sort();
        assert_eq!(half, ["long.mp4", "medium.mp4"]);
        // The unprobed clip answers to no positive length.
        let mut all = names(&engine.search(request("duration:>1ms")).unwrap());
        all.sort();
        assert_eq!(all, ["long.mp4", "medium.mp4", "short.mp4"]);
    }

    #[test]
    fn unprobed_clips_match_only_a_negated_duration() {
        let directory = tempdir().unwrap();
        let known = directory.path().join("known.mp4");
        let unknown = directory.path().join("unknown.mp4");
        fs::write(&known, b"test").unwrap();
        fs::write(&unknown, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::with_durations(
            vec![known.clone(), unknown.clone()],
            [(known, 61_500)].into_iter().collect(),
        )));

        assert_eq!(
            names(&engine.search(request("duration:>1s")).unwrap()),
            ["known.mp4"]
        );
        assert_eq!(
            names(&engine.search(request("NOT duration:>1s")).unwrap()),
            ["unknown.mp4"]
        );
    }

    #[test]
    fn duration_predicates_reject_garbage() {
        let directory = tempdir().unwrap();
        let paths = clips(directory.path(), 2);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(paths)));

        for query in [
            "duration:",
            "duration:abc",
            "duration:-5",
            "duration:5x",
            "duration:1d",
            "duration:>= ",
            "duration:1.2.3m",
        ] {
            assert!(
                matches!(
                    engine.search(request(query)).unwrap_err(),
                    SearchError::InvalidQuery
                ),
                "{query} should not parse"
            );
        }
    }

    #[test]
    fn date_predicates_match_created_and_modified_dates() {
        let directory = tempdir().unwrap();
        let first = directory.path().join("first.mp4");
        let second = directory.path().join("second.mp4");
        fs::write(&first, b"test").unwrap();
        fs::write(&second, b"test").unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![first, second])));

        let mut modified = names(&engine.search(request("modified:>=01-01-1970")).unwrap());
        modified.sort();
        assert_eq!(modified, ["first.mp4", "second.mp4"]);

        let date = calendar_date(
            fs::metadata(directory.path().join("first.mp4"))
                .unwrap()
                .modified()
                .unwrap(),
        )
        .unwrap();
        let exact_query = format!(
            "modified:{:04}-{:02}-{:02}",
            date.year, date.month, date.day
        );
        let mut exact = names(&engine.search(request(&exact_query)).unwrap());
        exact.sort();
        assert_eq!(exact, ["first.mp4", "second.mp4"]);

        let mut created = names(&engine.search(request("created:>01-01-1970")).unwrap());
        created.sort();
        assert_eq!(created, ["first.mp4", "second.mp4"]);

        assert!(matches!(
            engine.search(request("modified:2026-02-30")),
            Err(SearchError::InvalidQuery)
        ));
    }

    #[test]
    fn modified_relative_times_match_a_rolling_window() {
        let directory = tempdir().unwrap();
        let old = directory.path().join("old.mp4");
        let recent = directory.path().join("recent.mp4");
        fs::write(&old, b"test").unwrap();
        fs::write(&recent, b"test").unwrap();
        let now = SystemTime::now();
        for (path, age) in [
            (&old, Duration::from_secs(2 * 60 * 60)),
            (&recent, Duration::from_secs(20 * 60)),
        ] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(now - age)
                .unwrap();
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![old, recent])));

        assert_eq!(
            names(
                &engine
                    .search(request("modified:\">= 30 minutes ago\""))
                    .unwrap()
            ),
            ["recent.mp4"]
        );
        let mut created = names(&engine.search(request("created:\">= 1 day ago\"")).unwrap());
        created.sort();
        assert_eq!(created, ["old.mp4", "recent.mp4"]);
    }

    #[test]
    fn date_ranges_match_files_on_their_inclusive_boundary_days() {
        let directory = tempdir().unwrap();
        let old = directory.path().join("old.mp4");
        let mid = directory.path().join("mid.mp4");
        let new = directory.path().join("new.mp4");
        for path in [&old, &mid, &new] {
            fs::write(path, b"test").unwrap();
        }
        let now = SystemTime::now();
        for (path, age) in [
            (&old, Duration::from_secs(3 * 24 * 60 * 60)),
            (&mid, Duration::from_secs(24 * 60 * 60)),
            (&new, Duration::from_secs(20 * 60)),
        ] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(now - age)
                .unwrap();
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![
            old.clone(),
            mid.clone(),
            new.clone(),
        ])));
        let day = |path: &Path| {
            let date = calendar_date(fs::metadata(path).unwrap().modified().unwrap()).unwrap();
            format!("{:04}-{:02}-{:02}", date.year, date.month, date.day)
        };

        let mut in_range = names(
            &engine
                .search(request(&format!("modified:{}..{}", day(&mid), day(&new))))
                .unwrap(),
        );
        in_range.sort();
        assert_eq!(in_range, ["mid.mp4", "new.mp4"]);

        assert_eq!(
            names(
                &engine
                    .search(request(&format!("modified:{}..{}", day(&old), day(&old))))
                    .unwrap()
            ),
            ["old.mp4"]
        );
        assert_eq!(
            names(
                &engine
                    .search(request(&format!(
                        "NOT modified:{}..{}",
                        day(&mid),
                        day(&new)
                    )))
                    .unwrap()
            ),
            ["old.mp4"]
        );
    }

    #[test]
    fn named_days_match_the_same_files_as_their_explicit_dates() {
        let directory = tempdir().unwrap();
        let fresh = directory.path().join("fresh.mp4");
        let stale = directory.path().join("stale.mp4");
        fs::write(&fresh, b"test").unwrap();
        fs::write(&stale, b"test").unwrap();
        fs::File::options()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(2 * 24 * 60 * 60))
            .unwrap();
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(vec![fresh, stale])));
        let today = calendar_date(SystemTime::now()).unwrap();
        let yesterday = subtract_calendar_days(today, 1).unwrap();
        let spell =
            |date: CalendarDate| format!("{:04}-{:02}-{:02}", date.year, date.month, date.day);
        let sorted = |page: &SearchPage| {
            let mut found = names(page);
            found.sort();
            found
        };

        assert_eq!(
            sorted(&engine.search(request("modified:today")).unwrap()),
            sorted(
                &engine
                    .search(request(&format!("modified:{}", spell(today))))
                    .unwrap()
            )
        );
        assert_eq!(
            sorted(&engine.search(request("modified:yesterday")).unwrap()),
            sorted(
                &engine
                    .search(request(&format!("modified:{}", spell(yesterday))))
                    .unwrap()
            )
        );
        assert_eq!(
            sorted(&engine.search(request("created:today")).unwrap()),
            sorted(
                &engine
                    .search(request(&format!("created:{}", spell(today))))
                    .unwrap()
            )
        );
    }

    #[test]
    fn date_parser_accepts_the_supported_formats_and_validates_calendar_dates() {
        assert_eq!(
            parse_calendar_date("10-5-2026").unwrap(),
            CalendarDate {
                year: 2026,
                month: 10,
                day: 5,
            }
        );
        assert_eq!(
            parse_calendar_date("10-5-26").unwrap(),
            CalendarDate {
                year: 2026,
                month: 10,
                day: 5,
            }
        );
        assert_eq!(
            parse_calendar_date("2026-10-05").unwrap(),
            CalendarDate {
                year: 2026,
                month: 10,
                day: 5,
            }
        );
        assert!(parse_calendar_date("02-29-2024").is_ok());
        for invalid in ["02-29-2023", "04-31-2026", "13-1-2026", "2026-1-1-1"] {
            assert!(
                parse_calendar_date(invalid).is_err(),
                "expected {invalid} to be rejected"
            );
        }
    }

    #[test]
    fn a_search_with_nothing_selected_is_refused() {
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));

        let error = engine
            .search(SearchRequest {
                fields: SearchFields {
                    tags: false,
                    file_name: false,
                    path: false,
                },
                ..request("clip")
            })
            .unwrap_err();

        assert!(matches!(error, SearchError::NoSearchFields), "{error}");
    }

    #[test]
    fn a_renamed_video_is_found_under_its_new_name_while_the_index_is_stale() {
        let directory = tempdir().unwrap();
        let indexed = directory.path().join("sample1.mp4");
        fs::write(&indexed, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![indexed.clone()]));
        let engine = SearchEngine::new(provider.clone());
        let first = engine.search(request("sample")).unwrap();

        let tagged = directory.path().join("sample1 [home].mp4");
        fs::rename(&indexed, &tagged).unwrap();
        engine
            .update_video_path(&first.results[0].id, tagged.clone())
            .unwrap();

        // The index still lists the name the file had before it was tagged.
        let stale = engine.search(request("sample")).unwrap();
        assert_eq!(stale.total_results, 1);
        assert_eq!(stale.results[0].file_name, "sample1 [home].mp4");
        assert_eq!(stale.results[0].tags, ["home"]);

        // The index has since dropped the name, because the file behind it is
        // gone; the renamed file must not disappear with it.
        provider.paths.lock().unwrap().clear();
        let dropped = engine.search(request("sample")).unwrap();
        assert_eq!(dropped.total_results, 1);
        assert_eq!(dropped.results[0].file_name, "sample1 [home].mp4");

        // Once the index catches up the file is listed once, not twice.
        *provider.paths.lock().unwrap() = vec![tagged];
        let refreshed = engine.search(request("sample")).unwrap();
        assert_eq!(refreshed.total_results, 1);
    }

    #[test]
    fn a_tagged_video_stays_searchable_after_restart_before_the_index_catches_up() {
        let directory = tempdir().unwrap();
        let indexed = directory.path().join("sample1.mp4");
        fs::write(&indexed, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![indexed.clone()]));
        let rename_store = directory.path().join("state/search-renames.json");
        let new_engine = || {
            SearchEngine::new_with_logger_and_rename_store(
                provider.clone(),
                Arc::new(SearchLogger::disabled()),
                Some(rename_store.clone()),
            )
        };
        let engine = new_engine();
        let first = engine.search(request("sample")).unwrap();

        let tagged = tags::add(&indexed, &["home".into()]).unwrap().path;
        engine
            .update_video_path(&first.results[0].id, tagged.clone())
            .unwrap();

        // Model the search provider dropping the stale path until the
        // background indexer has rebuilt its database.
        provider.paths.lock().unwrap().clear();
        drop(engine);

        let restarted = new_engine();
        let page = restarted.search(request("home")).unwrap();

        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].file_name, "sample1 [home].mp4");
    }

    #[test]
    fn open_search_engines_keep_each_others_pending_renames() {
        let directory = tempdir().unwrap();
        let indexed = [
            directory.path().join("clip-one.mp4"),
            directory.path().join("clip-two.mp4"),
        ];
        for path in &indexed {
            fs::write(path, b"test").unwrap();
        }
        let provider_one = Arc::new(FakeProvider::new(indexed.to_vec()));
        let provider_two = Arc::new(FakeProvider::new(indexed.to_vec()));
        let rename_store = directory.path().join("state/search-renames.json");
        let new_engine = |provider| {
            SearchEngine::new_with_logger_and_rename_store(
                provider,
                Arc::new(SearchLogger::disabled()),
                Some(rename_store.clone()),
            )
        };
        let first_engine = new_engine(provider_one.clone());
        let second_engine = new_engine(provider_two.clone());
        let first_ids = first_engine.search(request("clip")).unwrap();
        let second_ids = second_engine.search(request("clip")).unwrap();

        let first_id = first_ids
            .results
            .iter()
            .find(|result| result.file_name == "clip-one.mp4")
            .unwrap()
            .id
            .clone();
        let second_id = second_ids
            .results
            .iter()
            .find(|result| result.file_name == "clip-two.mp4")
            .unwrap()
            .id
            .clone();
        let tagged_one = tags::add(&indexed[0], &["home".into()]).unwrap().path;
        first_engine
            .update_video_path(&first_id, tagged_one)
            .unwrap();
        let tagged_two = tags::add(&indexed[1], &["home".into()]).unwrap().path;
        second_engine
            .update_video_path(&second_id, tagged_two)
            .unwrap();

        provider_one.paths.lock().unwrap().clear();
        provider_two.paths.lock().unwrap().clear();
        let visible_to_first = first_engine.search(request("home")).unwrap();
        assert_eq!(visible_to_first.total_results, 2);

        let restarted = new_engine(provider_one);
        let after_restart = restarted.search(request("home")).unwrap();
        assert_eq!(after_restart.total_results, 2);
    }

    #[cfg(unix)]
    #[test]
    fn rename_overlay_lock_waits_for_another_engine_write() {
        use std::{sync::mpsc, thread, time::Duration};

        let directory = tempdir().unwrap();
        let rename_store = directory.path().join("state/search-renames.json");
        let held_lock = lock_rename_overlay(&rename_store).unwrap();
        let path = rename_store.clone();
        let (started, started_rx) = mpsc::channel();
        let (acquired, acquired_rx) = mpsc::channel();
        let waiter = thread::spawn(move || {
            started.send(()).unwrap();
            let _lock = lock_rename_overlay(&path).unwrap();
            acquired.send(()).unwrap();
        });

        started_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(acquired_rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(held_lock);
        acquired_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        waiter.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn saved_rename_state_preserves_non_unicode_path_bytes() {
        use std::{collections::HashMap, ffi::OsString, os::unix::ffi::OsStringExt};

        let indexed = PathBuf::from(OsString::from_vec(b"/videos-\xff/clip.mp4".to_vec()));
        let current = PathBuf::from(OsString::from_vec(b"/videos-\xff/clip [home].mp4".to_vec()));
        let files = HashMap::from([(indexed, current)]);
        let folders = HashMap::new();
        let overlay = PersistedRenameOverlay::from_maps(&files, &folders);

        let bytes = serde_json::to_vec(&overlay).unwrap();
        let restored: PersistedRenameOverlay = serde_json::from_slice(&bytes).unwrap();

        assert_eq!(restored.into_maps(), (files, folders));
    }

    #[test]
    fn a_renamed_video_is_only_found_by_terms_matching_its_new_name() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("sample1.mp4");
        fs::write(&video, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![video.clone()]));
        let engine = SearchEngine::new(provider.clone());
        let first = engine.search(request("sample")).unwrap();
        let tagged = directory.path().join("sample1 [home].mp4");
        fs::rename(&video, &tagged).unwrap();
        engine
            .update_video_path(&first.results[0].id, tagged)
            .unwrap();
        provider.paths.lock().unwrap().clear();

        let page = engine.search(request("holiday")).unwrap();

        assert_eq!(page.total_results, 0);
    }

    #[test]
    fn a_video_renamed_back_to_its_indexed_name_is_listed_once() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("sample1.mp4");
        fs::write(&video, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![video.clone()]));
        let engine = SearchEngine::new(provider);
        let request = || request("sample");
        let first = engine.search(request()).unwrap();

        let tagged = directory.path().join("sample1 [home].mp4");
        fs::rename(&video, &tagged).unwrap();
        engine
            .update_video_path(&first.results[0].id, tagged.clone())
            .unwrap();
        let tagged_page = engine.search(request()).unwrap();
        fs::rename(&tagged, &video).unwrap();
        engine
            .update_video_path(&tagged_page.results[0].id, video)
            .unwrap();

        let page = engine.search(request()).unwrap();

        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].file_name, "sample1.mp4");
    }

    #[test]
    fn a_renamed_video_that_is_gone_is_not_listed() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("sample1.mp4");
        fs::write(&video, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![video.clone()]));
        let engine = SearchEngine::new(provider.clone());
        let first = engine.search(request("sample")).unwrap();
        let tagged = directory.path().join("sample1 [home].mp4");
        fs::rename(&video, &tagged).unwrap();
        engine
            .update_video_path(&first.results[0].id, tagged.clone())
            .unwrap();
        provider.paths.lock().unwrap().clear();
        fs::remove_file(&tagged).unwrap();

        let page = engine.search(request("sample")).unwrap();

        assert_eq!(page.total_results, 0);
    }

    /// A folder holding `names`, inside `parent`, with every file written.
    fn folder_of(parent: &Path, folder: &str, names: &[&str]) -> Vec<PathBuf> {
        let folder = parent.join(folder);
        fs::create_dir_all(&folder).unwrap();
        names
            .iter()
            .map(|name| {
                let path = folder.join(name);
                fs::write(&path, b"test").unwrap();
                path
            })
            .collect()
    }

    fn id_of(page: &SearchPage, file_name: &str) -> String {
        page.results
            .iter()
            .find(|result| result.file_name == file_name)
            .unwrap()
            .id
            .clone()
    }

    fn file_names(page: &SearchPage) -> Vec<String> {
        let mut names: Vec<String> = page
            .results
            .iter()
            .map(|result| result.file_name.clone())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_result_carries_the_tags_of_its_folder() {
        let directory = tempdir().unwrap();
        let videos = folder_of(directory.path(), "Trip [beach]", &["clip.mp4"]);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(videos)));

        let page = engine.search(request("clip")).unwrap();

        assert_eq!(page.results[0].folder_tags, ["beach"]);
        assert!(page.results[0].tags.is_empty());
    }

    #[test]
    fn a_renamed_folder_moves_every_video_the_engine_knows_in_it() {
        let directory = tempdir().unwrap();
        let mut videos = folder_of(directory.path(), "Trip", &["clip-a.mp4", "clip-b.mp4"]);
        let outside = folder_of(directory.path(), "Other", &["clip-c.mp4"]);
        videos.extend(outside);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(videos)));
        let page = engine.search(request("clip")).unwrap();
        let (a, b, c) = (
            id_of(&page, "clip-a.mp4"),
            id_of(&page, "clip-b.mp4"),
            id_of(&page, "clip-c.mp4"),
        );

        let tagged = directory.path().join("Trip [beach]");
        fs::rename(directory.path().join("Trip"), &tagged).unwrap();
        let mut moved = engine.rename_folder(&directory.path().join("Trip"), tagged.clone());
        moved.sort();

        let mut expected = vec![a.clone(), b.clone()];
        expected.sort();
        assert_eq!(moved, expected);
        assert_eq!(engine.video_path(&a).unwrap(), tagged.join("clip-a.mp4"));
        assert_eq!(engine.video_path(&b).unwrap(), tagged.join("clip-b.mp4"));
        assert!(engine.video_path(&c).is_ok());
    }

    #[test]
    fn videos_in_a_renamed_folder_are_found_while_the_index_is_stale() {
        let directory = tempdir().unwrap();
        let videos = folder_of(directory.path(), "Trip", &["clip-a.mp4", "clip-b.mp4"]);
        let provider = Arc::new(FakeProvider::new(videos));
        let engine = SearchEngine::new(provider.clone());
        engine.search(request("clip")).unwrap();
        let folder = directory.path().join("Trip");
        let tagged = directory.path().join("Trip [beach]");
        fs::rename(&folder, &tagged).unwrap();
        engine.rename_folder(&folder, tagged.clone());

        // The index still lists the videos under the folder's old name.
        let stale = engine.search(request("clip")).unwrap();
        assert_eq!(stale.total_results, 2);
        assert!(stale.results.iter().all(|r| r.folder_tags == ["beach"]));

        // The index has dropped them, because nothing is at the old name now.
        provider.paths.lock().unwrap().clear();
        let dropped = engine.search(request("clip")).unwrap();
        assert_eq!(file_names(&dropped), ["clip-a.mp4", "clip-b.mp4"]);

        // Once it catches up, each video is listed once.
        *provider.paths.lock().unwrap() =
            vec![tagged.join("clip-a.mp4"), tagged.join("clip-b.mp4")];
        let refreshed = engine.search(request("clip")).unwrap();
        assert_eq!(refreshed.total_results, 2);
        // The rename is retired, so later searches stop walking the folder.
        assert!(engine.renamed_folders.lock().unwrap().is_empty());

        // And a folder tag is something a search can find.
        let by_tag = engine.search(request("beach")).unwrap();
        assert_eq!(by_tag.total_results, 2);
    }

    #[test]
    fn a_video_tagged_before_its_folder_follows_the_folder() {
        let directory = tempdir().unwrap();
        let videos = folder_of(directory.path(), "Trip", &["clip.mp4"]);
        let provider = Arc::new(FakeProvider::new(videos.clone()));
        let engine = SearchEngine::new(provider);
        let page = engine.search(request("clip")).unwrap();
        let id = page.results[0].id.clone();
        let folder = directory.path().join("Trip");

        let tagged_video = folder.join("clip [home].mp4");
        fs::rename(&videos[0], &tagged_video).unwrap();
        engine.update_video_path(&id, tagged_video).unwrap();
        let tagged_folder = directory.path().join("Trip [beach]");
        fs::rename(&folder, &tagged_folder).unwrap();
        engine.rename_folder(&folder, tagged_folder.clone());

        let stale = engine.search(request("clip")).unwrap();
        assert_eq!(stale.total_results, 1);
        assert_eq!(stale.results[0].file_name, "clip [home].mp4");
        assert_eq!(stale.results[0].folder_tags, ["beach"]);
        assert_eq!(
            engine.video_path(&id).unwrap(),
            tagged_folder.join("clip [home].mp4")
        );
    }

    #[test]
    fn a_video_tagged_after_its_folder_is_found_under_both_names() {
        let directory = tempdir().unwrap();
        let videos = folder_of(directory.path(), "Trip", &["clip.mp4"]);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(videos)));
        engine.search(request("clip")).unwrap();
        let folder = directory.path().join("Trip");
        let tagged_folder = directory.path().join("Trip [beach]");
        fs::rename(&folder, &tagged_folder).unwrap();
        engine.rename_folder(&folder, tagged_folder.clone());
        let page = engine.search(request("clip")).unwrap();

        let tagged_video = tagged_folder.join("clip [home].mp4");
        fs::rename(tagged_folder.join("clip.mp4"), &tagged_video).unwrap();
        engine
            .update_video_path(&page.results[0].id, tagged_video)
            .unwrap();

        let stale = engine.search(request("clip")).unwrap();
        assert_eq!(stale.total_results, 1);
        assert_eq!(stale.results[0].file_name, "clip [home].mp4");
        assert_eq!(stale.results[0].tags, ["home"]);
        assert_eq!(stale.results[0].folder_tags, ["beach"]);
    }

    #[test]
    fn a_folder_renamed_back_to_its_indexed_name_lists_each_video_once() {
        let directory = tempdir().unwrap();
        let videos = folder_of(directory.path(), "Trip", &["clip.mp4"]);
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(videos)));
        engine.search(request("clip")).unwrap();
        let folder = directory.path().join("Trip");
        let tagged = directory.path().join("Trip [beach]");
        fs::rename(&folder, &tagged).unwrap();
        engine.rename_folder(&folder, tagged.clone());
        fs::rename(&tagged, &folder).unwrap();
        engine.rename_folder(&tagged, folder.clone());

        let page = engine.search(request("clip")).unwrap();

        assert_eq!(page.total_results, 1);
        assert!(page.results[0].folder_tags.is_empty());
    }

    #[test]
    fn videos_handed_to_the_engine_become_a_playable_page_in_the_order_given() {
        let directory = tempdir().unwrap();
        let beach = directory.path().join("Beach day [home].mp4");
        let party = directory.path().join("party.MKV");
        for path in [&beach, &party] {
            fs::write(path, b"test").unwrap();
        }
        let engine = SearchEngine::new(Arc::new(FakeProvider::new(Vec::new())));

        let page = engine.page_of_videos("summer.m3u8".into(), vec![party.clone(), beach.clone()]);

        assert_eq!(page.query, "summer.m3u8");
        assert_eq!(page.total_results, 2);
        assert_eq!(page.total_pages, 1);
        // A playlist's order is the order it asked to be played in, so these
        // are not sorted by name the way a search's results are.
        assert_eq!(page.results[0].file_name, "party.MKV");
        assert_eq!(page.results[0].extension, "mkv");
        assert_eq!(page.results[1].file_name, "Beach day [home].mp4");
        assert_eq!(page.results[1].tags, ["home"]);
        // And each result plays the video it stands for.
        assert_eq!(engine.video_path(&page.results[0].id).unwrap(), party);
        assert_eq!(engine.video_path(&page.results[1].id).unwrap(), beach);
    }

    #[test]
    fn a_result_id_remains_valid_after_a_later_search() {
        let directory = tempdir().unwrap();
        let first_path = directory.path().join("first-clip.mp4");
        let second_path = directory.path().join("second-clip.mp4");
        fs::write(&first_path, b"test").unwrap();
        fs::write(&second_path, b"test").unwrap();
        let provider = Arc::new(FakeProvider::new(vec![first_path.clone()]));
        let engine = SearchEngine::new(provider.clone());

        let first_page = engine.search(request("first")).unwrap();
        *provider.paths.lock().unwrap() = vec![second_path];
        engine.search(request("second")).unwrap();

        assert_eq!(
            engine.video_path(&first_page.results[0].id).unwrap(),
            first_path
        );
    }

    #[test]
    fn search_defaults_to_videos_only() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("sunset.mp4");
        let image = directory.path().join("sunset.jpg");
        for path in [&video, &image] {
            fs::write(path, b"test").unwrap();
        }
        let provider = Arc::new(FakeProvider::new(vec![video.clone(), image.clone()]));
        let engine = SearchEngine::new(provider);
        let page = engine.search(request("sunset")).unwrap();
        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].extension, "mp4");
    }

    #[test]
    fn search_with_images_only_returns_images() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("sunset.mp4");
        let image = directory.path().join("sunset.jpg");
        for path in [&video, &image] {
            fs::write(path, b"test").unwrap();
        }
        let provider = Arc::new(FakeProvider::new(vec![video, image.clone()]));
        let engine = SearchEngine::new(provider);
        let mut req = request("sunset");
        req.media_type = MediaType::Images;
        let page = engine.search(req).unwrap();
        assert_eq!(page.total_results, 1);
        assert_eq!(page.results[0].extension, "jpg");
    }

    #[test]
    fn search_with_both_returns_videos_and_images() {
        let directory = tempdir().unwrap();
        let video = directory.path().join("clip.mp4");
        let image = directory.path().join("clip.jpg");
        for path in [&video, &image] {
            fs::write(path, b"test").unwrap();
        }
        let provider = Arc::new(FakeProvider::new(vec![video, image]));
        let engine = SearchEngine::new(provider);
        let mut req = request("clip");
        req.media_type = MediaType::Both;
        let page = engine.search(req).unwrap();
        assert_eq!(page.total_results, 2);
    }

    #[test]
    fn is_supported_image_recognises_common_extensions() {
        assert!(is_supported_image(Path::new("photo.jpg")));
        assert!(is_supported_image(Path::new("photo.JPEG")));
        assert!(is_supported_image(Path::new("photo.png")));
        assert!(is_supported_image(Path::new("photo.webp")));
        assert!(is_supported_image(Path::new("photo.heic")));
        assert!(!is_supported_image(Path::new("photo.mp4")));
        assert!(!is_supported_image(Path::new("photo.txt")));
    }

    #[test]
    fn is_supported_media_respects_filter() {
        assert!(is_supported_media(Path::new("clip.mp4"), MediaType::Videos));
        assert!(!is_supported_media(
            Path::new("clip.jpg"),
            MediaType::Videos
        ));
        assert!(is_supported_media(Path::new("clip.jpg"), MediaType::Images));
        assert!(!is_supported_media(
            Path::new("clip.mp4"),
            MediaType::Images
        ));
        assert!(is_supported_media(Path::new("clip.mp4"), MediaType::Both));
        assert!(is_supported_media(Path::new("clip.jpg"), MediaType::Both));
    }
}
