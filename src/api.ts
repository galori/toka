import { invoke } from "@tauri-apps/api/core";

export const PAGE_SIZE = 24 as const;

export type VideoResult = {
  id: string;
  fileName: string;
  extension: string;
  thumbnailPath?: string;
  tags?: string[];
  // The tags of the folder the video sits in.
  folderTags?: string[];
  // How long the video runs, in whole milliseconds. Missing while the
  // background probe has not reached the file yet.
  durationMs?: number;
};

export type VideoTagUpdate = Pick<VideoResult, "fileName" | "tags">;

export type SearchPage = {
  searchId?: string;
  query: string;
  page: number;
  pageSize: typeof PAGE_SIZE;
  totalResults: number;
  totalPages: number;
  indexRevision?: number;
  results: VideoResult[];
};

export type AddonAction = {
  addonId: string;
  actionId: string;
  label: string;
  effects: string[];
};

export type AddonMenu = {
  actions: AddonAction[];
  errors: string[];
};

export type AddonSearch = {
  query: string;
  fields: SearchFields;
  mediaType: MediaType;
  addonId: string;
  capture: string;
  value: string;
};

export type LaunchIntent = {
  page: SearchPage;
  addonSearch?: AddonSearch | null;
};

// Which part of a video a query is matched against. The three are separate
// haystacks rather than nested ones: the tag block belongs to the tags, the
// file name is read without it, and the path is the folders above the file.
export type SearchFields = {
  tags: boolean;
  fileName: boolean;
  path: boolean;
};

// What a search covers before the parts can be chosen: tags, the whole file
// name, and the folders above it.
export const DEFAULT_SEARCH_FIELDS: SearchFields = {
  tags: true,
  fileName: true,
  path: true,
};

export type MediaType = "videos" | "images" | "both";
export const DEFAULT_MEDIA_TYPE: MediaType = "videos";

// The order results come back in: shuffled by default, so a broad search
// stays a mix, or one file property in either direction.
export type SortField =
  | "shuffle"
  | "name"
  | "size"
  | "duration"
  | "created"
  | "modified"
  | "accessed";
export type SortDirection = "asc" | "desc";
export type SearchSort = { field: SortField; direction: SortDirection };
export const DEFAULT_SEARCH_SORT: SearchSort = {
  field: "shuffle",
  direction: "desc",
};

// A directory the indexer has visited: shown as scanning while it is being
// read, then with what was found directly in it.
export type ScannedDirectory = {
  path: string;
  scanning: boolean;
  videos: number;
  images: number;
  subfolders: number;
};

export type IndexFolder = {
  id: string;
  path: string;
  status: "pending" | "indexing" | "ready" | "offline" | "error";
  message?: string;
  scannedFiles?: number;
  currentPath?: string;
  recentDirectories?: ScannedDirectory[];
};

export type IndexState = {
  supported: boolean;
  revision: number;
  indexedVideos?: number;
  indexedImages?: number;
  indexingFiles?: number;
  folders: IndexFolder[];
};

export type SearchLogSettings = {
  verbose: boolean;
  path?: string | null;
};

export function indexState(): Promise<IndexState> {
  return invoke<IndexState>("index_state");
}

export function addIndexFolder(path: string): Promise<IndexState> {
  return invoke<IndexState>("add_index_folder", { path });
}

export function removeIndexFolder(id: string): Promise<IndexState> {
  return invoke<IndexState>("remove_index_folder", { id });
}

export function searchLogSettings(): Promise<SearchLogSettings> {
  return invoke<SearchLogSettings>("search_log_settings");
}

export function setSearchLogSettings(
  verbose: boolean,
  path?: string,
): Promise<SearchLogSettings> {
  return invoke<SearchLogSettings>("set_search_log_settings", {
    verbose,
    path,
  });
}

export function searchVideos(
  query: string,
  page: number,
  fields: SearchFields = DEFAULT_SEARCH_FIELDS,
  mediaType: MediaType = DEFAULT_MEDIA_TYPE,
  sort: SearchSort = DEFAULT_SEARCH_SORT,
  addonSearch?: AddonSearch,
  searchId?: string,
): Promise<SearchPage> {
  const request = {
    query,
    page,
    pageSize: PAGE_SIZE,
    fields,
    mediaType,
    sort,
    searchId,
  };
  return invoke<SearchPage>(
    "search_videos",
    addonSearch ? { request, addonSearch } : { request },
  );
}

export function searchMatchCount(
  query: string,
  fields: SearchFields = DEFAULT_SEARCH_FIELDS,
  mediaType: MediaType = DEFAULT_MEDIA_TYPE,
  addonSearch?: AddonSearch,
): Promise<number> {
  const request = { query, page: 1, pageSize: PAGE_SIZE, fields, mediaType };
  return invoke<number>(
    "search_match_count",
    addonSearch ? { request, addonSearch } : { request },
  );
}

// What this Toka process was started with. Add-on searches carry their exact
// capture filter beside the first page so every later page uses the same rule.
export function launchIntent(): Promise<LaunchIntent | null> {
  return invoke<LaunchIntent | null>("launch_intent");
}

// The search field's text for this launch, available before the search runs so
// the window can show it at once.
export type LaunchPreview = {
  query: string;
  addonSearch?: AddonSearch | null;
};

export function launchPreview(): Promise<LaunchPreview | null> {
  return invoke<LaunchPreview | null>("launch_preview");
}

export function videoThumbnail(resultId: string): Promise<string> {
  return invoke<string>("video_thumbnail", { resultId });
}

// Frames sampled across the video, to run through while the pointer rests on a
// result. Asked for on hover rather than with the search: making them is
// several seeks through the file, and most results are never pointed at.
export function videoPreview(resultId: string): Promise<string[]> {
  return invoke<string[]>("video_preview", { resultId });
}

export type SidecarSubtitle = {
  track: number;
  label: string;
  language: string | null;
  webPlayable: boolean;
};

export type PreparedVideo = {
  filePath: string;
  playbackBackend: "native" | "web";
  subtitles?: SidecarSubtitle[];
};

// WebVTT for a sidecar subtitle. Rust reads the file so the frontend never
// handles a filesystem path.
export function subtitleCues(resultId: string, track: number): Promise<string> {
  return invoke("subtitle_cues", { resultId, track });
}

export type NativeSubtitleTrack = {
  id: number;
  label: string;
  external: boolean;
};

export function nativeSubtitleTracks(): Promise<NativeSubtitleTrack[]> {
  return invoke("native_subtitle_tracks");
}

// `null` turns subtitles off.
export function setNativeSubtitle(id: number | null): Promise<void> {
  return invoke("set_native_subtitle", { id });
}

export type PlaybackState = {
  duration: number;
  currentTime: number;
  paused: boolean;
  ended: boolean;
  // How fast the open file's frames run, so a one-frame skip can be a frame
  // rather than a guess. Zero until mpv has read a rate out of the file.
  frameRate?: number;
};

export function prepareVideo(resultId: string): Promise<PreparedVideo> {
  return invoke("prepare_video", { resultId });
}

export function deleteVideo(resultId: string): Promise<void> {
  return invoke("delete_video", { resultId });
}
export function undoDelete(): Promise<void> {
  return invoke("undo_delete");
}

// A video player installed on this computer that a search can be handed to.
export type ExternalPlayer = { command: string; name: string };

export function externalPlayers(): Promise<ExternalPlayer[]> {
  return invoke("external_players");
}

// Writes the results to a playlist file, opens it in `player`, and answers with
// how many videos it handed over.
export function openInExternalPlayer(
  player: string,
  resultIds: string[],
): Promise<number> {
  return invoke("open_in_external_player", { player, resultIds });
}

// Replaces the whole tag set; an empty list clears every tag.
export function setVideoTags(
  resultId: string,
  tags: string[],
): Promise<VideoTagUpdate> {
  return invoke("set_video_tags", { resultId, tags });
}

// A tag many indexed videos carry, for one-gesture tagging.
export type TopTag = { tag: string; count: number };

// The most used tags, most used first; the indexer refreshes them in turn.
export function getTopTags(): Promise<TopTag[]> {
  return invoke("get_top_tags");
}

export function addVideoTags(
  resultId: string,
  tags: string[],
): Promise<VideoTagUpdate> {
  return invoke("add_video_tags", { resultId, tags });
}

// One video out of a page tagged in a single go. Tagging renames the file, so
// the id is what the update is matched back to — never the name.
export type TaggedVideo = VideoTagUpdate & { resultId: string };

export type BulkTagUpdate = {
  tagged: TaggedVideo[];
  failed: number;
  // Why the first video that could not be tagged was left alone.
  problem?: string;
};

// Puts the same tags on every video at once. A page of results is hundreds of
// videos and each tag is a rename, so this is one request rather than one per
// video — and it tags what it can rather than stopping at the first failure.
export function addTagsToVideos(
  resultIds: string[],
  tags: string[],
): Promise<BulkTagUpdate> {
  return invoke("add_tags_to_videos", { resultIds, tags });
}

export function removeVideoTags(
  resultId: string,
  tags: string[],
): Promise<VideoTagUpdate> {
  return invoke("remove_video_tags", { resultId, tags });
}

// Tagging a video's folder renames the folder, which moves every video in it,
// so the update names each result that now carries the new folder tags.
export type FolderTagUpdate = { folderTags: string[]; resultIds: string[] };

export function addFolderTags(
  resultId: string,
  tags: string[],
): Promise<FolderTagUpdate> {
  return invoke("add_folder_tags", { resultId, tags });
}

export function removeFolderTags(
  resultId: string,
  tags: string[],
): Promise<FolderTagUpdate> {
  return invoke("remove_folder_tags", { resultId, tags });
}

export function loadNativeVideo(filePath: string): Promise<void> {
  return invoke("load_native_video", { filePath });
}

export function setNativePaused(paused: boolean): Promise<void> {
  return invoke("set_native_paused", { paused });
}
export function setNativeSpeed(speed: number): Promise<void> {
  return invoke("set_native_speed", { speed });
}

export function setNativeVolume(volume: number): Promise<void> {
  return invoke("set_native_volume", { volume });
}

export function nativeVideoRotation(): Promise<number> {
  return invoke("native_video_rotation");
}

// A negative ratio hands the picture's shape back to mpv.
export function setNativeVideoAspect(ratio: number): Promise<void> {
  return invoke("set_native_video_aspect", { ratio });
}

export function setNativeVideoRotation(degrees: number): Promise<void> {
  return invoke("set_native_video_rotation", { degrees });
}

export function seekNativeVideo(seconds: number): Promise<void> {
  return invoke("seek_native_video", { seconds });
}

export function stepNativeVideo(forward: boolean): Promise<number | null> {
  return invoke("step_native_video", { forward });
}

export function showNativeVideoText(
  message: string,
  durationMs: number,
): Promise<void> {
  return invoke("show_native_video_text", { message, durationMs });
}

export function nativePlaybackState(): Promise<PlaybackState> {
  return invoke("native_playback_state");
}

export function stopNativeVideo(): Promise<void> {
  return invoke("stop_native_video");
}

export function setNativeVideoBounds(bounds: {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}): Promise<void> {
  return invoke("set_native_video_bounds", bounds);
}

export function matchingAddonActions(resultId: string): Promise<AddonMenu> {
  return invoke<AddonMenu>("matching_addon_actions", { resultId });
}

export function runAddonAction(
  resultId: string,
  addonId: string,
  actionId: string,
): Promise<void> {
  return invoke("run_addon_action", { resultId, addonId, actionId });
}

export function openNewWindow(): Promise<void> {
  return invoke("open_new_window");
}

export function openFolderInNewWindow(resultId: string): Promise<void> {
  return invoke("open_folder_in_new_window", { resultId });
}

export function openParentFolderInNewWindow(resultId: string): Promise<void> {
  return invoke("open_parent_folder_in_new_window", { resultId });
}

export function openFolder(path: string): Promise<SearchPage> {
  return invoke<SearchPage>("open_folder", { path });
}

export function openFile(path: string): Promise<SearchPage> {
  return invoke<SearchPage>("open_file", { path });
}
