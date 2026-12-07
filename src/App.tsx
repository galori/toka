import {
  ButtonHTMLAttributes,
  CSSProperties,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  addIndexFolder,
  launchIntent,
  launchPreview,
  loadNativeVideo,
  nativePlaybackState,
  nativeSubtitleTracks,
  nativeVideoRotation,
  prepareVideo,
  searchVideos,
  seekNativeVideo,
  showNativeVideoText,
  stepNativeVideo,
  setNativePaused,
  setNativeSpeed,
  setNativeVolume,
  setNativeSubtitle,
  setNativeVideoRotation,
  setNativeVideoAspect,
  setNativeVideoBounds,
  stopNativeVideo,
  subtitleCues,
  deleteVideo,
  undoDelete,
  externalPlayers,
  indexState,
  removeIndexFolder,
  openInExternalPlayer,
  matchingAddonActions,
  runAddonAction,
  openNewWindow,
  openFolderInNewWindow,
  openParentFolderInNewWindow,
  openFolder,
  openFile,
  searchMatchCount,
  searchLogSettings as loadSearchLogSettings,
  setSearchLogSettings,
  addVideoTags,
  getTopTags,
  type TopTag,
  addTagsToVideos,
  removeVideoTags,
  addFolderTags,
  removeFolderTags,
  videoPreview,
  DEFAULT_SEARCH_FIELDS,
  DEFAULT_MEDIA_TYPE,
  DEFAULT_SEARCH_SORT,
  type AddonMenu,
  type AddonSearch,
  type BulkTagUpdate,
  type ExternalPlayer,
  type FolderTagUpdate,
  type MediaType,
  type PreparedVideo,
  type SearchFields,
  type IndexState,
  type ScannedDirectory,
  type SearchPage,
  type SearchLogSettings,
  type SearchSort,
  type SortDirection,
  type SortField,
  type VideoResult,
  type VideoTagUpdate,
} from "./api";
import { buildInfo } from "./buildInfo";
import { thumbnailQueue } from "./thumbnailQueue";

const IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "bmp",
  "tiff",
  "tif",
  "heic",
  "heif",
  "avif",
]);

export function isImageExtension(extension: string): boolean {
  return IMAGE_EXTENSIONS.has(extension.toLowerCase());
}

export function isImageResult(result: VideoResult): boolean {
  return isImageExtension(result.extension);
}

function matchesMediaType(result: VideoResult, mediaType: MediaType): boolean {
  if (mediaType === "both") return true;
  return isImageResult(result) === (mediaType === "images");
}

// The toggle starts on whatever an opened folder holds, so nothing in it is
// hidden until the viewer asks for that.
function mediaTypeOf(videos: VideoResult[]): MediaType {
  const images = videos.some(isImageResult);
  const files = videos.some((video) => !isImageResult(video));
  return images && files ? "both" : images ? "images" : "videos";
}

// What the file browser offers for "Open file": every extension Toka plays.
const MEDIA_FILE_FILTER = {
  name: "Videos and images",
  extensions: [
    "mp4",
    "mov",
    "mkv",
    "avi",
    "webm",
    "m4v",
    "mpeg",
    "mpg",
    "mpe",
    "jpg",
    "jpeg",
    "png",
    "webp",
    "gif",
    "bmp",
    "tiff",
    "tif",
    "heic",
    "heif",
    "avif",
  ],
};

export const SLIDESHOW_INTERVAL = 3_000;
const DEFAULT_IMAGE_DURATION_SECONDS = SLIDESHOW_INTERVAL / 1_000;
const IMAGE_DURATION_OPTIONS = [1, 3, 5, 10] as const;
const IMAGE_PROGRESS_TICK = 100;

function formatImageDuration(seconds: number): string {
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

const MEDIA_TYPES: { value: MediaType; label: string; shortcut: string }[] = [
  { value: "videos", label: "Videos", shortcut: "Ctrl+1" },
  { value: "images", label: "Images", shortcut: "Ctrl+2" },
  { value: "both", label: "Both", shortcut: "Ctrl+3" },
];

// The order results come back in, in the order the control lists them.
const SORT_FIELDS: { value: SortField; label: string }[] = [
  { value: "shuffle", label: "Shuffle" },
  { value: "name", label: "Name" },
  { value: "size", label: "Size" },
  { value: "duration", label: "Duration" },
  { value: "created", label: "Created" },
  { value: "modified", label: "Modified" },
  { value: "accessed", label: "Accessed" },
];

// The end each field starts from when it is picked: A to Z, biggest first,
// longest first, newest first. Shuffling answers to no direction, so it
// keeps whichever one was there.
const SORT_NATURAL_DIRECTIONS: Partial<Record<SortField, SortDirection>> = {
  name: "asc",
  size: "desc",
  duration: "desc",
  created: "desc",
  modified: "desc",
  accessed: "desc",
};

// A subtitle Toka can turn on, whichever backend supplies it: a sidecar file
// detected by Rust, an mpv track, or a track the web engine found in the file.
type SubtitleOption =
  | { source: "sidecar"; label: string; language: string | null; track: number }
  | { source: "native"; label: string; id: number }
  | { source: "embedded"; label: string; textTrack: TextTrack };

type ParsedCue = { startTime: number; endTime: number; text: string };

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return "Something went wrong while searching for videos.";
}

function pluralize(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function describeScannedDirectory(directory: ScannedDirectory): string {
  return [
    pluralize(directory.videos, "video"),
    pluralize(directory.images, "image"),
    pluralize(directory.subfolders, "subfolder"),
  ].join(" · ");
}

const INDEX_POLL_BUSY_MS = 1_000;
const INDEX_POLL_IDLE_MS = 5_000;

function indexIsActive(index?: IndexState): boolean {
  return Boolean(
    index?.supported &&
    index.folders.some(
      (folder) => folder.status === "pending" || folder.status === "indexing",
    ),
  );
}

function parseWebVttTimestamp(timestamp: string): number | undefined {
  const parts = timestamp.trim().split(":");
  if (parts.length < 2 || parts.length > 3) return undefined;
  const seconds = Number(parts.at(-1));
  const minutes = Number(parts.at(-2));
  const hours = parts.length === 3 ? Number(parts[0]) : 0;
  if (![hours, minutes, seconds].every(Number.isFinite)) return undefined;
  return hours * 3600 + minutes * 60 + seconds;
}

function parseWebVttCues(source: string): ParsedCue[] {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  const cues: ParsedCue[] = [];
  let position = lines[0]?.trim() === "WEBVTT" ? 1 : 0;

  while (position < lines.length) {
    while (position < lines.length && lines[position].trim() === "")
      position += 1;
    if (position >= lines.length) break;

    let timing = lines[position].trim();
    if (!timing.includes("-->")) {
      position += 1;
      timing = lines[position]?.trim() ?? "";
    }

    const [start, endWithSettings] = timing.split(/\s+-->\s+/, 2);
    const end = endWithSettings?.split(/\s+/, 1)[0];
    const startTime = parseWebVttTimestamp(start ?? "");
    const endTime = parseWebVttTimestamp(end ?? "");
    position += 1;

    const text: string[] = [];
    while (position < lines.length && lines[position].trim() !== "") {
      text.push(lines[position]);
      position += 1;
    }

    if (startTime !== undefined && endTime !== undefined && text.length > 0) {
      cues.push({ startTime, endTime, text: text.join("\n") });
    }
  }

  return cues;
}

function VideoIcon() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className="video-icon">
      <rect x="7" y="12" width="50" height="40" rx="8" />
      <path d="m27 23 16 9-16 9Z" />
    </svg>
  );
}

function ImageIcon() {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className="image-icon">
      <rect x="7" y="10" width="50" height="44" rx="8" />
      <circle cx="23" cy="24" r="5" />
      <path d="m12 49 15-16 9 9 6-7 10 14" />
    </svg>
  );
}

// How long the pointer has to rest on a result before its preview is made.
// Sweeping the pointer across a grid of results should not set eight seeks
// through a file going for every tile it happens to cross.
const PREVIEW_DELAY = 350;

// How long each frame of a preview is held. Slow enough to read what is in the
// picture, quick enough that a whole video goes by in a few seconds.
const PREVIEW_FRAME = 450;

function VideoThumbnail({
  video,
  previewing,
}: {
  video: VideoResult;
  previewing: boolean;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [thumbnailPath, setThumbnailPath] = useState(video.thumbnailPath);
  const [thumbnailLoading, setThumbnailLoading] = useState(false);
  const [frames, setFrames] = useState<string[]>();
  const [frame, setFrame] = useState(0);
  const image = isImageResult(video);

  // Asked for once per video and then kept: the frames are files on disk that
  // do not change, so pointing at the same result again costs nothing.
  useEffect(() => {
    if (!previewing || frames) return;
    const timer = setTimeout(() => {
      void videoPreview(video.id)
        .then(setFrames)
        // A video ffmpeg cannot read frames out of keeps its still. There is
        // nothing to tell the viewer here: they pointed at a picture and the
        // picture stayed.
        .catch(() => {});
    }, PREVIEW_DELAY);
    return () => clearTimeout(timer);
  }, [previewing, frames, video.id]);

  useEffect(() => {
    if (!previewing || !frames?.length) return;
    const timer = setInterval(
      () => setFrame((current) => (current + 1) % frames.length),
      PREVIEW_FRAME,
    );
    return () => clearInterval(timer);
  }, [previewing, frames]);

  // Every visit to a result starts its preview from the beginning rather than
  // resuming wherever the last one was interrupted.
  useEffect(() => {
    if (!previewing) setFrame(0);
  }, [previewing]);

  useEffect(() => {
    if (
      thumbnailPath ||
      !container.current ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    // Asked for while the tile is within reach of the viewport, and withdrawn
    // if the viewer scrolls away before it starts: otherwise a long scroll
    // through a big library queues a thumbnail for every tile it passed.
    let requested = false;
    // Whether this tile already gave up its place in the queue, which it may
    // do once: a second release would take another tile's place.
    let released = false;
    let request = 0;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries[entries.length - 1]?.isIntersecting;
        if (visible && !requested) {
          requested = true;
          const current = ++request;
          setThumbnailLoading(true);
          void thumbnailQueue
            .load(video.id)
            .then((path) => {
              if (current === request) setThumbnailPath(path);
            })
            .catch(() => {})
            .finally(() => {
              if (current === request) setThumbnailLoading(false);
            });
        } else if (!visible && requested && !released) {
          if (thumbnailQueue.cancel(video.id)) {
            requested = false;
            request += 1;
            setThumbnailLoading(false);
          } else {
            released = true;
          }
        }
      },
      { rootMargin: "1000px" },
    );
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      request += 1;
      if (requested && !released) thumbnailQueue.cancel(video.id);
    };
  }, [thumbnailPath, video.id]);

  const showing = (previewing ? frames?.[frame] : undefined) ?? thumbnailPath;

  return (
    <span
      ref={container}
      className="video-art"
      style={
        showing
          ? { backgroundImage: `url(${convertFileSrc(showing)})` }
          : undefined
      }
    >
      {showing ? (
        <span className="thumbnail-overlay" aria-hidden="true" />
      ) : thumbnailLoading ? (
        <span className="thumbnail-loading" role="status">
          <span className="thumbnail-spinner" aria-hidden="true" />
          <span>Generating thumbnail…</span>
        </span>
      ) : image ? (
        <ImageIcon />
      ) : (
        <VideoIcon />
      )}
      <span
        className={`media-type-badge ${image ? "image" : "video"}`}
        role="img"
        aria-label={image ? "Image" : "Video"}
      >
        <span className="media-type-badge-icon" aria-hidden="true">
          {image ? <ImageIcon /> : <VideoIcon />}
        </span>
      </span>
      {video.durationMs !== undefined ? (
        <span
          className="duration-badge"
          role="img"
          aria-label={`Duration ${formatTime(video.durationMs / 1000)}`}
        >
          {formatTime(video.durationMs / 1000)}
        </span>
      ) : null}
    </span>
  );
}

// The pointer resting on a result, or the keyboard reaching it, runs a preview
// of the video in place of its still. Both belong to the tile rather than to
// the page: a keystroke among a grid of results cannot say which of them it
// means, which is why there is no shortcut for this — the same reason the tag
// control on a result carries none.
function VideoTile({
  video,
  onPlay,
}: {
  video: VideoResult;
  onPlay: () => void;
}) {
  const [previewing, setPreviewing] = useState(false);
  return (
    <button
      type="button"
      className="video-tile"
      aria-label={`Play ${video.fileName}`}
      title={`Play ${video.fileName}`}
      onClick={onPlay}
      onPointerEnter={() => setPreviewing(true)}
      onPointerLeave={() => setPreviewing(false)}
      onFocus={() => setPreviewing(true)}
      onBlur={() => setPreviewing(false)}
    >
      <VideoThumbnail video={video} previewing={previewing} />
      <span className="video-name">{video.fileName}</span>
    </button>
  );
}

// A drawn cross rather than a "×" character: the glyph sits on the text
// baseline, which left it riding above the middle of the tag beside it, and its
// side bearings are too small to separate it from the name on their own.
function TagRemoveIcon() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className="tag-remove-glyph">
      <path d="M3 3 9 9" />
      <path d="M9 3 3 9" />
    </svg>
  );
}

const FAVORITE_TAG = "fv";
const FAVORITE_LEVELS = [1, 2, 3, 4, 5];

// The level in `fvN` form, if the tags carry one.
function favoriteLevel(tags: string[]): number | undefined {
  return FAVORITE_LEVELS.find((level) => tags.includes(`fv${level}`));
}

// Favorites are `fv`, plus `fvN` for a level. Setting a level replaces any
// other; `null` clears the favorite, `0` favorites without a level.
function isFavoriteTag(tag: string): boolean {
  return tag === FAVORITE_TAG || /^fv[1-5]$/.test(tag);
}

function withFavoriteLevel(tags: string[], level: number | null): string[] {
  const rest = tags.filter((tag) => !isFavoriteTag(tag));
  if (level === null) return rest;
  return level === 0
    ? [...rest, FAVORITE_TAG]
    : [...rest, FAVORITE_TAG, `fv${level}`];
}

function FavoritePicker({
  video,
  open,
  onOpenChange,
  onChoose,
  error,
  shortcut,
}: {
  video: VideoResult;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (level: number | null) => void;
  error?: string;
  shortcut: string;
}) {
  const [hover, setHover] = useState<number>();
  const tags = video.tags ?? [];
  const current = favoriteLevel(tags);
  const favorite = tags.includes(FAVORITE_TAG) || current !== undefined;
  // Unmounted stars never fire mouseleave, so the preview is dropped on close.
  useEffect(() => {
    if (!open) setHover(undefined);
  }, [open]);
  const shown = hover ?? current ?? 0;
  return (
    <div className="favorite-picker">
      <ControlButton
        shortcut={shortcut}
        className={`tag-add favorite-toggle${favorite ? " is-favorite" : ""}`}
        aria-label={`Favorite level for ${video.fileName}`}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <Label>{favorite ? `★${current ?? ""}` : "☆"}</Label>
      </ControlButton>
      {open ? (
        <div
          role="group"
          aria-label="Favorite level"
          className="favorite-levels"
        >
          {FAVORITE_LEVELS.map((level) => (
            <ControlButton
              key={level}
              shortcut={String(level)}
              className={`favorite-star${level <= shown ? " is-lit" : ""}`}
              aria-label={`Level ${level}`}
              aria-pressed={level === current}
              onMouseEnter={() => setHover(level)}
              onMouseLeave={() => setHover(undefined)}
              onClick={() => onChoose(level === current ? null : level)}
            >
              {level <= shown ? "★" : "☆"}
            </ControlButton>
          ))}
          <ControlButton
            shortcut="0"
            className="favorite-clear"
            onClick={() => onChoose(null)}
          >
            Clear
          </ControlButton>
          <ControlButton
            shortcut="Enter"
            className="favorite-clear"
            onClick={() => onChoose(0)}
          >
            No level
          </ControlButton>
        </div>
      ) : null}
      {error ? (
        <p className="tag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Tag names are matched without regard to case: the index lowercases them,
// while a file name may carry its own spelling.
function findTag(tags: string[], tag: string): string | undefined {
  const lower = tag.toLowerCase();
  return tags.find((candidate) => candidate.toLowerCase() === lower);
}

// The digit that picks the n-th common tag: 1-9, then 0 for the tenth.
const QUICK_TAG_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

function QuickTags({
  video,
  topTags,
  open,
  onOpenChange,
  onToggle,
  error,
  shortcut,
}: {
  video: VideoResult;
  topTags: TopTag[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (tag: string) => void;
  error?: string;
  shortcut: string;
}) {
  const tags = video.tags ?? [];
  return (
    <div className="quick-tags">
      <ControlButton
        shortcut={shortcut}
        className="tag-add quick-tags-toggle"
        aria-label={`Common tags for ${video.fileName}`}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <Label>#</Label>
      </ControlButton>
      {open ? (
        <div role="group" aria-label="Common tags" className="quick-tags-list">
          {topTags.length === 0 ? (
            <span className="quick-tags-empty">No common tags yet</span>
          ) : null}
          {topTags.slice(0, QUICK_TAG_KEYS.length).map(({ tag }, index) => (
            <ControlButton
              key={tag}
              shortcut={QUICK_TAG_KEYS[index]}
              className="tag-pill quick-tag"
              aria-label={`Tag ${tag}`}
              aria-pressed={findTag(tags, tag) !== undefined}
              onClick={() => onToggle(tag)}
            >
              <span className="tag-name">{tag}</span>
            </ControlButton>
          ))}
        </div>
      ) : null}
      {error ? (
        <p className="tag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function VideoTags({
  video,
  onChange,
  adding: controlledAdding,
  onAddingChange,
  shortcut,
  suggestions = [],
}: {
  video: VideoResult;
  onChange: (update: Pick<VideoResult, "fileName" | "tags">) => void;
  adding?: boolean;
  onAddingChange?: (adding: boolean) => void;
  shortcut?: string;
  // Common tags offered under the open field.
  suggestions?: TopTag[];
}) {
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [uncontrolledAdding, setUncontrolledAdding] = useState(false);
  const [error, setError] = useState<string>();
  const adding = controlledAdding ?? uncontrolledAdding;
  const setAdding = (next: boolean) => {
    setUncontrolledAdding(next);
    onAddingChange?.(next);
  };
  const tags = video.tags ?? [];
  // Claimed on every open rather than through `autoFocus`, which fires once per
  // mount and so loses the field to whatever the fullscreen transition focuses.
  useEffect(() => {
    if (adding) field.current?.focus();
  }, [adding]);
  const save = async (update: Promise<VideoTagUpdate>) => {
    try {
      onChange(await update);
      setError(undefined);
    } catch (reason) {
      setError(`Could not update tags: ${errorMessage(reason)}`);
    }
  };
  const addSuggested = (tag: string) => {
    void save(addVideoTags(video.id, [tag]));
    setDraft("");
    setAdding(false);
  };
  const add = () => {
    const tag = draft.trim();
    if (!tag || tags.includes(tag)) return;
    void save(addVideoTags(video.id, [tag]));
    setDraft("");
    setAdding(false);
  };
  return (
    <div className="video-tags" aria-label={`Tags for ${video.fileName}`}>
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          className="tag-pill"
          aria-label={`Remove tag ${tag}`}
          onClick={() => void save(removeVideoTags(video.id, [tag]))}
        >
          <span className="tag-name">{tag}</span>
          <TagRemoveIcon />
        </button>
      ))}
      {adding
        ? suggestions
            .filter(({ tag }) => findTag(tags, tag) === undefined)
            .map(({ tag }) => (
              <button
                key={tag}
                type="button"
                className="tag-pill tag-suggestion"
                aria-label={`Add common tag ${tag}`}
                onClick={() => addSuggested(tag)}
              >
                <span className="tag-name">{tag}</span>
              </button>
            ))
        : null}
      {adding ? (
        <input
          ref={field}
          aria-label={`Add tag to ${video.fileName}`}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") add();
            if (event.key === "Escape") setAdding(false);
          }}
        />
      ) : shortcut ? (
        <ControlButton
          shortcut={shortcut}
          className="tag-add"
          aria-label={`Add tag to ${video.fileName}`}
          onClick={() => setAdding(true)}
        >
          <Label>+</Label>
        </ControlButton>
      ) : (
        // No shortcut among the results: a keystroke there cannot say which of
        // the videos on screen it means. The control stays, for the pointer.
        <button
          type="button"
          className="tag-add"
          title={`Add tag to ${video.fileName}`}
          aria-label={`Add tag to ${video.fileName}`}
          onClick={() => setAdding(true)}
        >
          <Label>+</Label>
        </button>
      )}
      {error ? (
        <p className="tag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// What a retag changed about one result: its own name and tags, or the tags
// of the folder it sits in.
type TagChange = Partial<Pick<VideoResult, "fileName" | "tags" | "folderTags">>;

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" />
    </svg>
  );
}

// The folder's tags beside the video's own, marked with the folder glyph so the
// two sets read apart. Tagging the folder renames it, which moves every video
// inside, so the update names each result that changed rather than just this.
function FolderTags({
  video,
  onChange,
  adding,
  onAddingChange,
}: {
  video: VideoResult;
  onChange: (update: FolderTagUpdate) => void;
  adding: boolean;
  onAddingChange: (adding: boolean) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const tags = video.folderTags ?? [];
  const label = `Tag folder of ${video.fileName}`;
  useEffect(() => {
    if (adding) field.current?.focus();
  }, [adding]);
  const save = async (update: Promise<FolderTagUpdate>) => {
    try {
      onChange(await update);
      setError(undefined);
    } catch (reason) {
      setError(`Could not update folder tags: ${errorMessage(reason)}`);
    }
  };
  const add = () => {
    const tag = draft.trim();
    setDraft("");
    onAddingChange(false);
    if (!tag || tags.includes(tag)) return;
    void save(addFolderTags(video.id, [tag]));
  };
  return (
    <div
      className="video-tags folder-tags"
      aria-label={`Folder tags for ${video.fileName}`}
    >
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          className="tag-pill folder-tag-pill"
          aria-label={`Remove folder tag ${tag}`}
          onClick={() => void save(removeFolderTags(video.id, [tag]))}
        >
          <FolderIcon />
          <span className="tag-name">{tag}</span>
          <TagRemoveIcon />
        </button>
      ))}
      {adding ? (
        <input
          ref={field}
          aria-label={label}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") add();
            if (event.key === "Escape") onAddingChange(false);
          }}
        />
      ) : (
        <ControlButton
          shortcut="Shift+T"
          className="tag-add"
          aria-label={label}
          onClick={() => onAddingChange(true)}
        >
          <FolderIcon />
        </ControlButton>
      )}
      {error ? (
        <p className="tag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" className="search-glyph" aria-hidden="true">
      <circle cx="10.75" cy="10.75" r="6.25" />
      <path d="m16 16 4 4" />
    </svg>
  );
}

function ThumbnailSizeIcon({ larger }: { larger: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`control-icon thumbnail-size-icon ${
        larger ? "thumbnail-size-larger" : "thumbnail-size-smaller"
      }`}
    >
      <circle cx="10.5" cy="10.5" r="6.25" />
      <path d="m15.5 15.5 4.5 4.5" />
      <path d="M7.5 10.5h6" />
      {larger ? <path d="M10.5 7.5v6" /> : null}
    </svg>
  );
}

// Text-glyph icons (⏮ ⌕ ↶ …) fall back to whichever font a Linux system has
// installed for that codepoint, which can render far smaller and thinner
// than the same character on macOS. Drawing these as SVG keeps their size
// and weight identical everywhere. The skip icons are filled rather than
// stroked on top of that: a 2-unit stroke in a 24-unit viewBox lands on less
// than a device pixel here, which WebKitGTK renders as a grey smear beside the
// solid triangle it sits next to.
function PreviousIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon solid">
      <polygon points="21 2 8 12 21 22 21 2" />
      <rect x="3" y="2" width="3.4" height="20" rx="1.7" />
    </svg>
  );
}

function NextIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon solid">
      <polygon points="3 2 16 12 3 22 3 2" />
      <rect x="17.6" y="2" width="3.4" height="20" rx="1.7" />
    </svg>
  );
}

// The set reads as one scale rather than unrelated pictures: the same speaker
// throughout, crossed out for silence, carrying one wave for quieter and both
// for louder, so what each button does is legible without reading a word.
function SpeakerIcon({ waves }: { waves: 0 | 1 | 2 }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M3.5 9.5h3.6L11.5 5.6v12.8L7.1 14.5H3.5z" />
      {waves === 0 ? (
        <>
          <path d="m15.6 9.6 5 4.8" />
          <path d="m20.6 9.6-5 4.8" />
        </>
      ) : (
        <path d="M15.4 10.1a4.2 4.2 0 0 1 0 3.8" />
      )}
      {waves === 2 ? <path d="M18.4 7.4a8.6 8.6 0 0 1 0 9.2" /> : null}
    </svg>
  );
}

function RotateLeftIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <polyline points="1 4 1 10 7 10" />
      <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
    </svg>
  );
}

function RotateRightIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
    </svg>
  );
}

function LoopIcon({ single = false }: { single?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <polyline points="17 1 21 5 17 9" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <polyline points="7 23 3 19 7 15" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
      {/* VLC marks "repeat this one video" with a 1 drawn between the arrows.
          Filled rather than stroked: a digit this small stroked at the icon's
          weight closes up, and a thinner stroke lands under a device pixel and
          is resampled into a grey smudge by WebKitGTK. */}
      {single ? (
        <polygon
          className="loop-one"
          points="10.4 9.9 13.2 8.2 14.2 8.2 14.2 15.8 12.4 15.8 12.4 10.5 11.2 11.2"
        />
      ) : null}
    </svg>
  );
}

function FullscreenEnterIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
    </svg>
  );
}

function FullscreenExitIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
    </svg>
  );
}

function PlaylistIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M3 6h13M3 12h13M3 18h7" />
      {/* Filled rather than stroked, for the same reason as the skip icons: a
          triangle this small stroked at the icon's weight closes up. */}
      <polygon className="playlist-cue" points="15.5 13.4 22 17 15.5 20.6" />
    </svg>
  );
}

function BackArrowIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="back-arrow">
      <path d="M10.5 5 3.5 12l7 7" />
      <path d="M3.5 12h17" />
    </svg>
  );
}

// A folder with an arrow leaving it: the folder opens somewhere else.
function FolderWindowIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <path d="M11 19H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v3" />
      <path d="M15 19l6-6M16 13h5v5" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="control-icon">
      <rect x="8.5" y="8.5" width="9" height="11" rx="1.5" />
      <path d="M15 8.5V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2" />
    </svg>
  );
}

// How long the pointer can rest on the video while it is playing before the
// cursor hides. Moving the pointer brings it back.
const CURSOR_IDLE_DELAY = 2_000;

// How near the right-hand edge of the screen the pointer has to come before the
// playlist slides in over the picture, and how long the drawer waits after the
// pointer has left it before sliding back out.
const PLAYLIST_EDGE_MARGIN = 24;
const PLAYLIST_HIDE_DELAY = 800;
// Bringing the pointer this close to the bottom of a fullscreen player slides
// the controls up; they go again this long after the pointer has left them.
const CONTROLS_EDGE_MARGIN = 48;
const CONTROLS_HIDE_DELAY = 1500;

// What the playlist is doing while the player is fullscreen. It starts hidden;
// the right-hand edge of the screen peeks it out for as long as the pointer
// stays with it, and the P key holds it open until the pointer visits and
// leaves, or until P is pressed again.
type FullscreenPlaylist = "hidden" | "peek" | "held";

const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const VOLUME_STEP = 5;

// The whole digit row once stepped the volume, which was a lot of reaching for
// a scale the arrow keys walk in one place. Three of those digits are worth
// keeping, because a preset is pressed once rather than held: each is named by
// the digit its percentage starts with, so 0 is silence, 5 is half and 1 is
// full.
// A preset without a label is drawn as the crossed-out speaker instead, which
// says "silent" without spending the width a written "0%" would.
const VOLUME_PRESETS: {
  key: string;
  volume: number;
  name: string;
  label?: string;
}[] = [
  { key: "0", volume: 0, name: "Mute" },
  { key: "5", volume: 50, name: "Half volume", label: "50%" },
  { key: "1", volume: 100, name: "Full volume", label: "100%" },
];

// The web media API exposes no frame-step command or frame rate. Its fallback
// seeks by one thirtieth of a second and tells the viewer that the estimate is
// approximate. mpv uses its native frame-step commands instead.
const APPROXIMATE_FRAME_SECONDS = 1 / 30;
const SEEK_FEEDBACK_DURATION = 2000;
const SEEK_GUIDE_DURATION = 5000;
const SEEK_GUIDE_TEXT =
  "SEEK SHORTCUTS\n← / →  ±5 seconds\nShift+← / →  ±30 seconds\nAlt/Option+← / →  ±5% of duration\n, / .  Pause and step one frame\nJ  Show this guide";

// The shapes worth cycling between, starting from the one the file itself
// declares. Each is written the way it is spoken and both the number mpv wants
// and the value CSS wants are derived from that, so the two engines cannot be
// given subtly different shapes.
// Ordered from the widest common shape to the squarest and on into the tall
// ones a phone records in, then out to the wide ones a film is cut for, so a
// press moves the picture one step in a direction rather than jumping about.
const ASPECT_RATIOS = [
  "auto",
  "16:9",
  "4:3",
  "1:1",
  "3:4",
  "9:16",
  "21:9",
  "2.39:1",
];

function aspectParts(label: string): [number, number] | undefined {
  const [width, height] = label.split(":").map(Number);
  return width > 0 && height > 0 ? [width, height] : undefined;
}

// What a query is matched against, in the order the controls are read. Each
// part is its own haystack, so turning one off really does stop it being
// searched: a video tagged "home" stops answering to "home" once the tags are
// off, even though the tag is written into its name.
// Bare letters belong to the search field on this screen, so these take Ctrl,
// beside the Ctrl+O that hands a search to another player.
const SEARCH_SCOPES: {
  field: keyof SearchFields;
  key: string;
  name: string;
}[] = [
  { field: "tags", key: "T", name: "tags" },
  { field: "fileName", key: "F", name: "filename" },
  { field: "path", key: "P", name: "path" },
];

// Not Ctrl+F, which a browser reads as "find in page" and which Toka has
// already given to the filename scope above; Ctrl+K is what the rest of the
// world binds "jump to search" to.
const SEARCH_SHORTCUT = "Ctrl+K";

// What the results are sorted by, and which end comes first. Ctrl+S is
// free on the search screen: the player never sees it, and the browser's
// "save page" has nothing to save in an app window.
const SORT_FIELD_SHORTCUT = "Ctrl+S";
// Starting a second Toka pauses the one that started it, which has no handle
// on the player: the player listens for this event instead.
const PAUSE_FOR_NEW_WINDOW = "toka:pause-for-new-window";
const NEW_WINDOW_EFFECT = "New Toka window";
const pauseForNewWindow = () =>
  window.dispatchEvent(new Event(PAUSE_FOR_NEW_WINDOW));
const SORT_DIRECTION_SHORTCUT = "Ctrl+Shift+S";

export const THUMBNAIL_SIZE_DEFAULT = 180;
// Keep three additional 20px steps below the original minimum so large result
// sets can be scanned quickly without making the default thumbnails smaller.
export const THUMBNAIL_SIZE_MIN = 60;
export const THUMBNAIL_SIZE_MAX = 360;
export const THUMBNAIL_SIZE_STEP = 20;

// Every result page is a playlist now, so playback always loops: either the
// whole list or just the current video. The control names the mode it is in and
// the pointer or the L key toggles between the two.
type LoopMode = "playlist" | "one";

const LOOP_MODES: LoopMode[] = ["playlist", "one"];

const LOOP_LABELS: Record<LoopMode, string> = {
  playlist: "Loop: all videos",
  one: "Loop: current video",
};

// DOM key names are what `aria-keyshortcuts` wants; these are what a viewer
// should read on the button itself.
const KEY_GLYPHS: Record<string, string> = {
  Escape: "Esc",
  Space: "Space",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  PageUp: "PgUp",
  PageDown: "PgDn",
};

type HelpSection = {
  title: string;
  entries: { shortcut: string; description: string }[];
};

type SeekOverlay = { kind: "seek" | "guide"; text: string };

// Keep this list short enough to scan, but complete enough that the help pane
// is the place to learn the app rather than a second, partial set of hints.
const HELP_SECTIONS: HelpSection[] = [
  {
    title: "Everywhere",
    entries: [
      { shortcut: "?", description: "Open or close keyboard shortcuts" },
      { shortcut: "Ctrl+W", description: "Close this Toka window" },
      {
        shortcut: "Escape",
        description: "Close help, leave fullscreen, or return to results",
      },
    ],
  },
  {
    title: "Search",
    entries: [
      { shortcut: "Ctrl+K", description: "Focus and select the search field" },
      { shortcut: "Enter", description: "Run the search" },
      { shortcut: "Ctrl+T", description: "Search tags" },
      { shortcut: "Ctrl+F", description: "Search filenames" },
      { shortcut: "Ctrl+P", description: "Search paths" },
      {
        shortcut: "AND OR ( )",
        description: "Combine terms and group them with parentheses",
      },
      {
        shortcut: "tags: filename: path: size: duration: created: modified:",
        description:
          'Limit terms by field, size, length, or date: created:today, modified:yesterday, ranges like modified:2026-01-01..2026-12-31, or quoted windows like created:">= 1 day ago"',
      },
      {
        shortcut: "Ctrl+1 Ctrl+2 Ctrl+3",
        description: "Show videos, images, or both",
      },
      {
        shortcut: "Ctrl+,",
        description:
          "Manage search folders; the ts background service keeps them indexed, and hidden files and folders are skipped",
      },
      {
        shortcut: "Ctrl+Shift+L",
        description: "Configure verbose search logging",
      },
      { shortcut: "Ctrl+N", description: "Open a new Toka window" },
      { shortcut: "Ctrl+O", description: "Open results in another player" },
      { shortcut: "Ctrl+Shift+P", description: "Open a folder to play" },
      {
        shortcut: "Ctrl+Shift+F",
        description: "Open one video or image to play",
      },
      { shortcut: "Ctrl+Shift+T", description: "Tag all results" },
      {
        shortcut: "Ctrl+Shift+R",
        description: "Refresh results after indexing",
      },
      { shortcut: "R", description: "Shuffle results" },
      { shortcut: "Ctrl+S", description: "Change what results are sorted by" },
      {
        shortcut: "Ctrl+Shift+S",
        description: "Toggle ascending or descending sort",
      },
      { shortcut: "- +", description: "Resize thumbnails" },
    ],
  },
  {
    title: "Folder setup",
    entries: [
      { shortcut: "Ctrl+O", description: "Add a folder" },
      { shortcut: "Delete", description: "Remove a folder" },
      { shortcut: "Ctrl+Enter", description: "Start searching" },
      { shortcut: "Escape", description: "Return to search" },
    ],
  },
  {
    title: "Search logging",
    entries: [
      {
        shortcut: "Ctrl+Shift+L",
        description: "Open or toggle verbose logging",
      },
      {
        shortcut: "Ctrl+Shift+O",
        description: "Choose the verbose log folder",
      },
      { shortcut: "Ctrl+Enter", description: "Save logging settings" },
      { shortcut: "Escape", description: "Return to search" },
    ],
  },
  {
    title: "Player",
    entries: [
      {
        shortcut: "Space",
        description: "Play or pause video / slideshow (or click the video)",
      },
      {
        shortcut: "ArrowLeft ArrowRight",
        description: "Seek 5 seconds; move between images",
      },
      {
        shortcut: "Shift+ArrowLeft Shift+ArrowRight",
        description: "Seek 30 seconds backward or forward",
      },
      {
        shortcut: "Alt+ArrowLeft Alt+ArrowRight",
        description: "Seek 5% of the video duration (Option on macOS)",
      },
      {
        shortcut: ", .",
        description:
          "Pause and step one frame backward or forward; web playback uses an approximate time step",
      },
      { shortcut: "PageUp PageDown", description: "Previous or next item" },
      { shortcut: "J", description: "Show the seek shortcut guide" },
      {
        shortcut: "B E",
        description:
          "Mark the start and end of a range to play; either alone runs to the start or end of the video; cleared on the next video",
      },
      { shortcut: "- =", description: "Decrease or increase playback speed" },
      {
        shortcut: "ArrowDown ArrowUp",
        description: "Decrease or increase volume",
      },
      { shortcut: "0 5 1", description: "Mute, half, or full volume" },
      { shortcut: "[ ]", description: "Rotate left or right" },
      { shortcut: "A", description: "Cycle aspect ratio" },
      {
        shortcut: "L",
        description: "Toggle loop: all videos or current video",
      },
      { shortcut: "P", description: "Show or hide the playlist" },
      { shortcut: "R", description: "Shuffle the playlist" },
      { shortcut: "D", description: "Change image display duration" },
      { shortcut: "S", description: "Toggle subtitles or slideshow" },
      { shortcut: "C", description: "Copy the file path" },
      {
        shortcut: "Ctrl+Shift+N",
        description: "Open this file's folder in a new Toka window",
      },
      {
        shortcut: "Ctrl+Shift+P",
        description: "Open this file's parent folder in a new Toka window",
      },
      { shortcut: "T", description: "Edit tags" },
      { shortcut: "Shift+T", description: "Tag the video's folder" },
      {
        shortcut: "Shift+F",
        description:
          "Pick a favorite level: 1-5 sets it, 0 or Backspace clears, Enter favorites with no level",
      },
      {
        shortcut: "Y",
        description: "Pick a common tag: 1-9 and 0 toggle the ten most used",
      },
      {
        shortcut: "Ctrl+Shift+A",
        description:
          "Open actions from add-ons; then 1-9 runs the numbered action",
      },
      {
        shortcut: "F",
        description: "Enter or leave fullscreen",
      },
      { shortcut: "I", description: "Show or hide fullscreen information" },
      {
        shortcut: "V",
        description: "Keep fullscreen controls visible or let them auto-hide",
      },
      { shortcut: "Shift+Delete", description: "Delete the current item" },
      { shortcut: "Ctrl+Shift+Delete", description: "Undo a deletion" },
    ],
  },
];

// Whether a keystroke belongs to the control under it rather than to the app.
// The player's bar is full of form controls — the scrubber, the volume slider,
// the speed and subtitle pickers — and none of them take typed text, so
// treating every one of them as an editor left every shortcut dead for as long
// as one of them held focus. A read-only field (like the selectable path)
// is for selecting, not typing — shortcuts remain active there.
function acceptsTypedText(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest(
    "input, textarea, [contenteditable], [role=textbox]",
  );
  if (!control) return false;
  if (control instanceof HTMLInputElement) {
    if (control.readOnly) return false;
    return ![
      "range",
      "checkbox",
      "radio",
      "button",
      "submit",
      "reset",
    ].includes(control.type);
  }
  if (control instanceof HTMLTextAreaElement && control.readOnly) return false;
  if (
    control.hasAttribute("contenteditable") &&
    control.getAttribute("contenteditable") === "false"
  )
    return false;
  return true;
}

function shortcutLabel(shortcut: string): string {
  return shortcut
    .split(" ")
    .map((combination) =>
      combination
        .split("+")
        .map((key) => KEY_GLYPHS[key] ?? key)
        // "ShiftDelete" read as one key nobody has. Every key in a combination
        // is named, and the "+" says they are pressed together.
        .join("+"),
    )
    .join("/");
}

function KeyHint({ shortcut }: { shortcut: string }) {
  // Assistive technology already gets this from aria-keyshortcuts.
  return (
    <span className="key-hint control-label" aria-hidden="true">
      {shortcutLabel(shortcut)}
    </span>
  );
}

// A label centred beside an icon has to be a box of its own: centring an
// anonymous run of text centres its line box, and the descender space in that
// line box pushes the ink a few pixels above the icon it sits next to.
function Label({ children }: { children: string }) {
  return <span className="control-label">{children}</span>;
}

export function shuffleVideos(videos: VideoResult[]): VideoResult[] {
  const shuffled = [...videos];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [
      shuffled[swapIndex],
      shuffled[index],
    ];
  }
  return shuffled;
}

// What tagging a whole page of results did, in a sentence. A page half tagged
// is the interesting case: it says how many were left, and why the first of
// them was, rather than reporting a flat success over a partial rename.
export function taggingOutcome(update: BulkTagUpdate, entry: string): string {
  const count = update.tagged.length;
  const videos = `${count} ${count === 1 ? "video" : "videos"}`;
  const done = `Tagged ${videos} with ${entry}.`;
  if (!update.failed) return done;
  const problem = update.problem ? ` ${update.problem}` : "";
  return `${done} ${update.failed} could not be tagged.${problem}`;
}

// Pairs the declared shortcut with the one shown on the control, so the two
// cannot drift apart as bindings change.
function ControlButton({
  shortcut,
  className = "transport-button",
  children,
  ...rest
}: { shortcut: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const { title, ...buttonProps } = rest;
  const tooltip =
    title ??
    (typeof buttonProps["aria-label"] === "string"
      ? buttonProps["aria-label"]
      : undefined);
  return (
    <button
      type="button"
      className={className}
      aria-keyshortcuts={shortcut}
      title={tooltip}
      {...buttonProps}
    >
      {children}
      <KeyHint shortcut={shortcut} />
    </button>
  );
}

function HelpPane({ onClose }: { onClose: () => void }) {
  return (
    <div className="help-backdrop">
      <section
        className="help-pane"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
      >
        <div className="help-heading">
          <div>
            <p className="help-kicker">Toka help</p>
            <h1 id="help-title">Keyboard shortcuts</h1>
          </div>
          <ControlButton
            shortcut="Escape"
            className="help-close"
            aria-label="Close keyboard shortcuts"
            autoFocus
            onClick={onClose}
          >
            <Label>Close</Label>
          </ControlButton>
        </div>
        <p className="help-intro">
          Shortcuts depend on whether you are searching or playing. The same
          actions are also available from the controls on screen.
        </p>
        <div className="help-sections">
          {HELP_SECTIONS.map((section) => (
            <section className="help-section" key={section.title}>
              <h2>{section.title}</h2>
              <dl>
                {section.entries.map((entry) => (
                  <div key={`${section.title}-${entry.shortcut}`}>
                    <dt>
                      <kbd>{shortcutLabel(entry.shortcut)}</kbd>
                    </dt>
                    <dd>{entry.description}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </section>
    </div>
  );
}

function HelpButton({
  className = "scope-toggle",
  onClick,
}: {
  className?: string;
  onClick: () => void;
}) {
  return (
    <ControlButton
      shortcut="?"
      className={className}
      aria-label="Keyboard shortcuts"
      title="Keyboard shortcuts"
      onClick={onClick}
    >
      <Label>Help</Label>
    </ControlButton>
  );
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const wholeSeconds = Math.floor(seconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const remainder = String(wholeSeconds % 60).padStart(2, "0");
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${remainder}`;
  return `${minutes}:${remainder}`;
}

export function playbackSource(filePath: string): string {
  // Linux WebKitGTK does not load media from Tauri's custom asset protocol or
  // file URLs in WebDriver. The E2E fixture server provides an HTTP media URL
  // without changing production or macOS behavior.
  if (
    import.meta.env.VITE_E2E === "1" &&
    navigator.userAgent.includes("Linux")
  ) {
    const fileName = filePath.split(/[\\/]/).at(-1) ?? "";
    const fixturePort = import.meta.env.VITE_E2E_FIXTURE_SERVER_PORT ?? "1421";
    return `http://127.0.0.1:${fixturePort}/${encodeURIComponent(fileName)}`;
  }
  return convertFileSrc(filePath);
}

// Which engines are better asked for a fullscreen window than for a fullscreen
// element. WebKitGTK takes keys for itself once an element is fullscreen — `f`
// leaves fullscreen there, before the page is offered the keystroke — so a tag
// with an f in it could not be typed while the player was fullscreen. The
// window is fullscreen either way as far as the viewer can tell, and this way
// every key still belongs to the app.
function prefersWindowFullscreen(): boolean {
  const agent = navigator.userAgent;
  return agent.includes("Mac OS X") || agent.includes("Linux");
}

function Player({
  videos,
  startIndex,
  hasMore = false,
  onLoadMore,
  onBack,
  onHelp,
  onNewWindow,
  helpOpen,
  onTagsChange,
}: {
  videos: VideoResult[];
  startIndex: number;
  hasMore?: boolean;
  onLoadMore?: () => Promise<VideoResult[]>;
  onBack: () => void;
  onHelp: () => void;
  onNewWindow: () => void;
  helpOpen: boolean;
  onTagsChange: (videoId: string, update: TagChange) => void;
}) {
  const element = useRef<HTMLVideoElement>(null);
  const playerShell = useRef<HTMLDivElement>(null);
  const playerControls = useRef<HTMLDivElement>(null);
  const pointerOverControls = useRef(false);
  const controlsLastNear = useRef(0);
  const pointerOverPlaylist = useRef(false);
  const nativeSurface = useRef<HTMLDivElement>(null);
  const playlistDrawer = useRef<HTMLElement>(null);
  const fullscreenInfo = useRef<HTMLDivElement>(null);
  const sidecarTracks = useRef<TextTrack[]>([]);
  const [index, setIndex] = useState(startIndex);
  const [prepared, setPrepared] = useState<PreparedVideo>();
  // The path the player last prepared, mirrored synchronously so a tag
  // refresh can tell a rename from a no-op even while the re-render for
  // an earlier refresh is still queued.
  const preparedPath = useRef<string | undefined>(undefined);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  // Requested positions stay authoritative until the backend reports that it
  // has reached them. This lets consecutive keys build on one another while a
  // native poll or media timeupdate is still catching up.
  const seekPosition = useRef(0);
  const pendingSeek = useRef<
    { target: number; direction: -1 | 1; tolerance: number } | undefined
  >(undefined);
  // A new native session's first position report is its engine starting up,
  // so it is accepted unconditionally: a seek made while the file was still
  // preparing named a position in an engine that did not exist yet.
  const nativeSessionSynced = useRef(true);
  const playbackPositionGeneration = useRef(0);
  const nativeSeekGeneration = useRef(0);
  const frameStepGeneration = useRef(0);
  const [seekOverlay, setSeekOverlay] = useState<SeekOverlay>();
  const seekOverlayTimeout = useRef<number | undefined>(undefined);
  const [error, setError] = useState<string>();
  const [nativeStarted, setNativeStarted] = useState(false);
  const [fullscreenError, setFullscreenError] = useState<string>();
  const [fullscreen, setFullscreen] = useState(false);
  // Numbers each fullscreen request so a slow one that fails late cannot undo
  // or override what a newer keypress asked for.
  const fullscreenRequest = useRef(0);
  const [controlsRevealed, setControlsRevealed] = useState(false);
  const [showFullscreenInfo, setShowFullscreenInfo] = useState(true);
  // Fullscreen shows only the scrubber and clock until the pointer visits the
  // bottom edge, which reveals the complete controls for a little while.
  const [controlsPinned, setControlsPinned] = useState(false);

  const [loop, setLoop] = useState<LoopMode>("playlist");
  const [speed, setSpeed] = useState(1);
  // A new window starts at half volume, so the first video is not full blast.
  const [volume, setVolume] = useState(50);
  const [playingBack, setPlayingBack] = useState(false);
  // Whether the viewer has paused this video. The engine parks on the last
  // frame when a file ends, and the native poll only learns of that a moment
  // later, so a pause that lands in that gap would otherwise be answered by a
  // restart or an advance that starts the video again underneath it.
  const pausedByViewer = useRef(false);
  const reportPlaybackPosition = useCallback(
    (position: number, seekCompleted = false) => {
      if (!Number.isFinite(position)) return false;
      const reported = Math.max(0, position);
      const pending = pendingSeek.current;
      if (pending && !seekCompleted) {
        // Ignore a poll or timeupdate that was already in flight when the seek
        // was requested. A forward seek is acknowledged when the backend reaches
        // or passes its target; backward seeks use the inverse comparison.
        const reached =
          pending.direction > 0
            ? reported >= pending.target - pending.tolerance
            : reported <= pending.target + pending.tolerance;
        if (!reached) return false;
      }
      pendingSeek.current = undefined;
      seekPosition.current = reported;
      setCurrentTime(reported);
      return true;
    },
    [],
  );
  const [rotation, setRotation] = useState(0);
  const [aspectStep, setAspectStep] = useState(0);
  // The stretch of this video the viewer has marked to play on its own, the
  // way VLC's A-B loop works. It belongs to the file on screen and is dropped
  // with it, so nothing about it outlives a move to another video.
  const [rangeStart, setRangeStart] = useState<number>();
  const [rangeEnd, setRangeEnd] = useState<number>();
  // Whatever the backend has been able to say about the open file, so an
  // undefined rate means "nobody knows yet" rather than "no frames".
  const [nativeBaseRotation, setNativeBaseRotation] = useState(0);
  const [playlistOpen, setPlaylistOpen] = useState(true);
  const [fullscreenPlaylist, setFullscreenPlaylist] =
    useState<FullscreenPlaylist>("hidden");
  const [nativeSubtitles, setNativeSubtitles] = useState<SubtitleOption[]>([]);
  const [embeddedSubtitles, setEmbeddedSubtitles] = useState<SubtitleOption[]>(
    [],
  );
  const [subtitleIndex, setSubtitleIndex] = useState(-1);
  const [sidecarTextTrack, setSidecarTextTrack] = useState<TextTrack>();
  const [playlist, setPlaylist] = useState(videos);
  const [loadingMore, setLoadingMore] = useState(false);
  const [playlistExhausted, setPlaylistExhausted] = useState(!hasMore);
  const canLoadMore = Boolean(onLoadMore && hasMore && !playlistExhausted);
  const [deletedVideo, setDeletedVideo] = useState<{
    video: VideoResult;
    index: number;
  }>();
  const [addingTag, setAddingTag] = useState(false);
  const [addingFolderTag, setAddingFolderTag] = useState(false);
  const [pickingFavorite, setPickingFavorite] = useState(false);
  const [pickingQuickTag, setPickingQuickTag] = useState(false);
  const [quickTagError, setQuickTagError] = useState<string>();
  const [topTags, setTopTags] = useState<TopTag[]>([]);
  const [favoriteError, setFavoriteError] = useState<string>();
  const tagFieldOpen =
    addingTag || addingFolderTag || pickingFavorite || pickingQuickTag;
  // An open tag editor keeps the controls up however fullscreen was entered.
  const controlsIdle =
    fullscreen && !controlsRevealed && !controlsPinned && !tagFieldOpen;
  const [copyFeedback, setCopyFeedback] = useState(false);
  const copyTimeout = useRef<number | undefined>(undefined);
  const [cursorHidden, setCursorHidden] = useState(false);
  const pointerOverVideo = useRef(false);
  const cursorTimer = useRef<number | undefined>(undefined);
  // When the pointer or keyboard last woke the cursor. Playback flipping off
  // and on (a short video ending, the next one starting) re-runs the effect
  // below, and the countdown has to carry on from here rather than start over.
  const cursorWoke = useRef(0);
  const imageElapsed = useRef(0);
  const video = playlist[index];
  const [addonMenu, setAddonMenu] = useState<AddonMenu>({
    actions: [],
    errors: [],
  });
  const [addonLoading, setAddonLoading] = useState(true);
  const [addonOpen, setAddonOpen] = useState(false);
  const [addonBusy, setAddonBusy] = useState(false);
  const [addonError, setAddonError] = useState<string>();
  const addonMenuWrap = useRef<HTMLDivElement>(null);
  const addonMenuElement = useRef<HTMLDivElement>(null);
  const addonOpenRef = useRef(false);
  const popoverOpenRef = useRef(false);
  const refreshNativeBounds = useRef<(() => void) | undefined>(undefined);
  const addonVideoGeneration = useRef(0);
  useLayoutEffect(() => {
    addonVideoGeneration.current += 1;
  }, [video.id]);
  // The video on screen right now, read live so a tag refresh started for
  // an older video — its tag command answered after the viewer moved on —
  // never touches the new video's display.
  const currentVideoId = useRef(video.id);
  useLayoutEffect(() => {
    currentVideoId.current = video.id;
  }, [video.id]);
  // Numbers every preparation — the effect's and each tag refresh's — so
  // two of them in flight cannot apply out of order: only the latest one
  // may move the displayed path.
  const prepareSequence = useRef(0);
  // A retag swapped the web source underneath the playing video, and the
  // engine starts the new file at the beginning — so the metadata handler
  // puts the viewer back here instead. Seeks made while the new source
  // loads move it along (timeupdate events must not: the reset clock
  // reports zero before its metadata arrives). A new video clears it.
  const resumeAfterRetag = useRef<
    { time: number; pending: boolean } | undefined
  >(undefined);
  // The scrubber's position, read live so a resume captured for a video
  // that has no element yet — still preparing — does not take a stale
  // render's value.
  const currentTimeRef = useRef(currentTime);
  useEffect(() => {
    currentTimeRef.current = currentTime;
  });
  const focusAddonButton = useCallback(() => {
    const button = addonMenuWrap.current?.firstElementChild;
    if (button instanceof HTMLButtonElement) button.focus();
  }, []);
  const closeAddonMenu = useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus) focusAddonButton();
      setAddonOpen(false);
    },
    [focusAddonButton],
  );
  useEffect(() => {
    if (!addonOpen) return;
    const menu = addonMenuElement.current;
    const firstAction = menu?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    (firstAction ?? menu)?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !addonMenuWrap.current?.contains(event.target)
      )
        setAddonOpen(false);
    };
    window.addEventListener("pointerdown", closeOutside);
    return () => window.removeEventListener("pointerdown", closeOutside);
  }, [addonOpen]);
  // While the menu is open, 1-9 runs the action with that number.
  const runAddonByDigit = (event: {
    key: string;
    repeat?: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    preventDefault: () => void;
  }) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
      return false;
    if (!/^[1-9]$/.test(event.key)) return false;
    if (event.repeat) return true;
    const action = addonMenu.actions[Number(event.key) - 1];
    if (!action) return false;
    event.preventDefault();
    if (!addonBusy) void runSelectedAddon(action.addonId, action.actionId);
    return true;
  };
  // The window listener is not re-subscribed on every render, so it reads
  // the latest closure (and busy state) through this ref.
  const runAddonByDigitRef = useRef(runAddonByDigit);
  useEffect(() => {
    runAddonByDigitRef.current = runAddonByDigit;
  });
  const handleAddonMenuKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    event.stopPropagation();
    const toggleShortcut =
      event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "a";
    if (event.key === "Escape" || toggleShortcut) {
      event.preventDefault();
      closeAddonMenu(true);
      return;
    }
    if (runAddonByDigit(event)) return;
    const actions = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    );
    if (!actions.length) {
      if (event.key === "Tab") closeAddonMenu(false);
      return;
    }
    const current = actions.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    let next: number | undefined;
    if (event.key === "ArrowDown") next = (current + 1) % actions.length;
    else if (event.key === "ArrowUp")
      next = (current - 1 + actions.length) % actions.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = actions.length - 1;
    else if (event.key === "Tab") {
      if (event.shiftKey)
        next = current <= 0 ? actions.length - 1 : current - 1;
      else next = (current + 1) % actions.length;
    }
    if (next === undefined) return;
    event.preventDefault();
    actions[next].focus();
  };
  useEffect(() => {
    let active = true;
    setAddonMenu({ actions: [], errors: [] });
    setAddonLoading(true);
    setAddonOpen(false);
    setAddonBusy(false);
    setAddonError(undefined);
    void matchingAddonActions(video.id)
      .then((menu) => {
        if (active) setAddonMenu(menu);
      })
      .catch((reason: unknown) => {
        if (active)
          setAddonMenu({ actions: [], errors: [errorMessage(reason)] });
      })
      .finally(() => {
        if (active) setAddonLoading(false);
      });
    return () => {
      active = false;
    };
  }, [video.id]);
  const addonAvailable =
    addonMenu.actions.length > 0 || addonMenu.errors.length > 0;
  const runSelectedAddon = async (addonId: string, actionId: string) => {
    const resultId = video.id;
    const generation = addonVideoGeneration.current;
    setAddonBusy(true);
    setAddonError(undefined);
    const opensWindow = addonMenu.actions.some(
      (action) =>
        action.addonId === addonId &&
        action.actionId === actionId &&
        action.effects.includes(NEW_WINDOW_EFFECT),
    );
    try {
      await runAddonAction(resultId, addonId, actionId);
      // Only once the window really started: a failure leaves playback alone.
      if (opensWindow) pauseForNewWindow();
      if (addonVideoGeneration.current !== generation) return;
      setAddonOpen(false);
      focusPlayerShell();
    } catch (reason) {
      if (addonVideoGeneration.current === generation)
        setAddonError(errorMessage(reason));
    } finally {
      if (addonVideoGeneration.current === generation) setAddonBusy(false);
    }
  };
  const isImage = isImageResult(video);
  const [slideshowPlaying, setSlideshowPlaying] = useState(true);
  const [imageDurationSeconds, setImageDurationSeconds] = useState(
    DEFAULT_IMAGE_DURATION_SECONDS,
  );
  useLayoutEffect(() => {
    // Playback is its own mode. Claim the keyboard as soon as the player is
    // mounted so a search field or result control cannot keep swallowing the
    // player's shortcuts after a launch or a result click.
    playerShell.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (isImage) setSlideshowPlaying(true);
  }, [video.id, isImage]);
  // The rest of a video's folder is often what a viewer wants next. A second
  // Toka launched on that folder plays it, leaving this playlist where it was.
  const [folderError, setFolderError] = useState<string>();
  const openFolder = async () => {
    setFolderError(undefined);
    try {
      await openFolderInNewWindow(video.id);
      pauseForNewWindow();
    } catch (reason) {
      setFolderError(errorMessage(reason));
    }
  };
  // Ctrl is held, so the player's single-key handler below ignores it, and
  // Shift is what keeps it apart from the Ctrl+N that opens a blank window.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (helpOpen || event.defaultPrevented) return;
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey)
        return;
      if (event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      void openFolder();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  // One folder up from the video holds the folders around it. A second Toka
  // launched there shows them all, leaving this playlist where it was.
  const [parentFolderError, setParentFolderError] = useState<string>();
  // Which video a parent-folder request was made for: a rejection that lands
  // after playback has moved on belongs to the old video, not the new one.
  const parentFolderVideo = useRef(video.id);
  const openParentFolder = async () => {
    const requested = video.id;
    setParentFolderError(undefined);
    try {
      await openParentFolderInNewWindow(requested);
      pauseForNewWindow();
    } catch (reason) {
      if (parentFolderVideo.current === requested)
        setParentFolderError(errorMessage(reason));
    }
  };
  // Ctrl+Shift+P keeps clear of the Ctrl+P that searches paths and the Ctrl+N
  // that opens a blank window, the way Ctrl+Shift+N does for the folder.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (helpOpen || event.defaultPrevented) return;
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey)
        return;
      if (event.key.toLowerCase() !== "p") return;
      event.preventDefault();
      void openParentFolder();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  // The error names the video that was showing when it failed; a new video
  // starts with a clean slate rather than inheriting it.
  useEffect(() => {
    parentFolderVideo.current = video.id;
    setParentFolderError(undefined);
  }, [video.id]);
  const copyPath = async () => {
    // Without the prepared path only the bare name is known, which is not
    // what "Copy file path" promises; the button is disabled for the same case.
    if (!prepared) return;
    const text = prepared.filePath;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const field = document.createElement("textarea");
        field.value = text;
        field.setAttribute("readonly", "");
        field.style.position = "absolute";
        field.style.left = "-9999px";
        document.body.appendChild(field);
        field.select();
        document.execCommand("copy");
        document.body.removeChild(field);
      }
    } catch {
      // Copy failed silently: the viewer can still select the field manually.
      return;
    }
    setCopyFeedback(true);
    if (copyTimeout.current !== undefined)
      window.clearTimeout(copyTimeout.current);
    copyTimeout.current = window.setTimeout(() => setCopyFeedback(false), 1500);
    focusPlayerShell();
  };
  const copyPathRef = useRef(copyPath);
  useEffect(() => {
    copyPathRef.current = copyPath;
  });
  // Retagging renames the file on disk, but `prepared` still carries the
  // path it was read from — the windowed path field and the fullscreen
  // overlay would keep showing the old name. Re-reading the prepared video
  // brings every display up to date, and re-allows the new file for the web
  // engine. Native playback and images are untouched by the swap; the web
  // engine reloads the new source, so it resumes where the rename found it.
  // Installs a preparation both the effect and a tag refresh can supply.
  // Whoever first shows this video also starts its slideshow clock; a
  // superseded answer must neither start it twice nor reset progress made.
  const applyPrepared = (result: PreparedVideo, image: boolean) => {
    const first = preparedPath.current === undefined;
    setPrepared(result);
    preparedPath.current = result.filePath;
    if (first && image) {
      imageElapsed.current = 0;
      setCurrentTime(0);
      setDuration(imageDurationSeconds);
      setPlayingBack(true);
    }
  };
  // A seek the viewer makes while a swapped source loads moves the pending
  // resume along with it; the clock's own reports must not (see the ref).
  const noteSeek = (next: number) => {
    const pending = resumeAfterRetag.current;
    if (pending?.pending) resumeAfterRetag.current = { ...pending, time: next };
  };
  const refreshPreparedAfterRetag = async (id: string) => {
    // A tag command that answered after the viewer moved on still updates
    // its own video's tags — but the display belongs to the new video now.
    if (currentVideoId.current !== id) return;
    // Looked up, not closed over: a folder tag that answered late refreshes
    // the current video rather than the one it started from. The extension
    // never changes under a rename, so the retained list answers truly.
    const target = playlist.find((item) => item.id === id);
    const targetIsImage = target !== undefined && isImageResult(target);
    const webVideo =
      target !== undefined &&
      !targetIsImage &&
      prepared?.playbackBackend !== "native";
    // Captured once the new path is accepted, so a seek made while it was
    // loading is the position kept. While a previous swap is still loading,
    // the element's clock is the new source's reset one rather than the
    // viewer's position, so the pending resume carries forward instead.
    const captureResume = () => {
      const pending = resumeAfterRetag.current;
      resumeAfterRetag.current = {
        time:
          pending?.pending === true
            ? pending.time
            : (element.current?.currentTime ?? currentTimeRef.current),
        pending: true,
      };
    };
    const applyRefresh = (next: PreparedVideo, sequence: number) => {
      // A newer preparation, or a newer video, owns the display now.
      if (currentVideoId.current !== id || sequence !== prepareSequence.current)
        return;
      // A tag the name already carried renames nothing: the source stays,
      // so there is no new beginning to resume from.
      if (next.filePath === preparedPath.current) return;
      if (webVideo) captureResume();
      applyPrepared(next, targetIsImage);
    };
    prepareSequence.current += 1;
    const sequence = prepareSequence.current;
    try {
      applyRefresh(await prepareVideo(id), sequence);
    } catch {
      // The tags themselves were saved. If nothing usable is on screen, a
      // failed refresh must not strand the player preparing forever, so it
      // retries once for the current path — only a second failure errors.
      // A newer preparation owns recovery now, so a superseded failure
      // stays silent.
      if (currentVideoId.current !== id || sequence !== prepareSequence.current)
        return;
      prepareSequence.current += 1;
      const retry = prepareSequence.current;
      try {
        applyRefresh(await prepareVideo(id), retry);
      } catch (reason: unknown) {
        if (currentVideoId.current === id && retry === prepareSequence.current)
          setError(errorMessage(reason));
      }
    }
  };
  const updateVideoTags = (update: Pick<VideoResult, "fileName" | "tags">) => {
    setPlaylist((current) =>
      current.map((item) =>
        item.id === video.id ? { ...item, ...update } : item,
      ),
    );
    onTagsChange(video.id, update);
    void refreshPreparedAfterRetag(video.id);
  };
  // Every video in the renamed folder carries its new tags, not just this one.
  const updateFolderTags = ({ folderTags, resultIds }: FolderTagUpdate) => {
    const moved = new Set(resultIds);
    setPlaylist((current) =>
      current.map((item) =>
        moved.has(item.id) ? { ...item, folderTags } : item,
      ),
    );
    for (const id of resultIds) onTagsChange(id, { folderTags });
    // The display belongs to the current video: if the rename moved it too
    // — including when the command started from another video in the same
    // folder — its path is the one that is now stale.
    const current = currentVideoId.current;
    if (moved.has(current)) void refreshPreparedAfterRetag(current);
  };
  useEffect(() => {
    if (!deletedVideo) return;
    const timeout = window.setTimeout(() => setDeletedVideo(undefined), 5000);
    return () => window.clearTimeout(timeout);
  }, [deletedVideo]);
  // Speed is a choice about the sitting rather than about one file, so it
  // outlives each video. Read through a ref so loading the next one does not
  // have to depend on it and restart playback whenever it changes.
  const chosenSpeed = useRef(speed);
  const chosenVolume = useRef(volume);
  useEffect(() => {
    chosenSpeed.current = speed;
  }, [speed]);
  useEffect(() => {
    chosenVolume.current = volume;
  }, [volume]);

  useEffect(() => {
    let active = true;
    let nativeActive = false;
    prepareSequence.current += 1;
    const sequence = prepareSequence.current;
    setPrepared(undefined);
    preparedPath.current = undefined;
    setDuration(0);
    setCurrentTime(0);
    seekPosition.current = 0;
    pendingSeek.current = undefined;
    nativeSessionSynced.current = false;
    playbackPositionGeneration.current += 1;
    nativeSeekGeneration.current += 1;
    frameStepGeneration.current += 1;
    if (seekOverlayTimeout.current !== undefined)
      window.clearTimeout(seekOverlayTimeout.current);
    seekOverlayTimeout.current = undefined;
    setSeekOverlay(undefined);
    imageElapsed.current = 0;
    resumeAfterRetag.current = undefined;
    setError(undefined);
    setNativeStarted(false);
    setFullscreenError(undefined);
    setPlayingBack(false);
    pausedByViewer.current = false;
    setRotation(0);
    setAspectStep(0);
    setRangeStart(undefined);
    setRangeEnd(undefined);
    setNativeBaseRotation(0);
    setNativeSubtitles([]);
    setEmbeddedSubtitles([]);
    setSubtitleIndex(-1);
    setSidecarTextTrack(undefined);
    sidecarTracks.current = [];
    prepareVideo(video.id)
      .then(async (result) => {
        if (!active) return;
        if (!isImage && result.playbackBackend === "native") {
          nativeActive = true;
          setNativeStarted(true);
          await loadNativeVideo(result.filePath);
          const baseRotation = await nativeVideoRotation();
          if (active) setNativeBaseRotation(baseRotation);
          // mpv keeps `video-aspect-override` across files, unlike the speed
          // it does reset, so a shape chosen for the last video would carry
          // silently into this one while the control read "auto".
          await setNativeVideoAspect(-1);
          // mpv starts every file at 1x.
          if (chosenSpeed.current !== 1)
            await setNativeSpeed(chosenSpeed.current);
          if (chosenVolume.current !== 100)
            await setNativeVolume(chosenVolume.current);
          // A pause asked for while this loaded stands: start paused.
          if (pausedByViewer.current) await setNativePaused(true);
          else {
            await setNativePaused(false);
            if (active) setPlayingBack(true);
          }
        }
        // A tag refresh that started after this effect owns the path now —
        // typically a folder tag that answered while its video was still
        // preparing — so this older answer must not overwrite it.
        if (active && sequence === prepareSequence.current)
          applyPrepared(result, isImage);
      })
      .catch((reason: unknown) => {
        if (active) setError(errorMessage(reason));
      });
    return () => {
      active = false;
      frameStepGeneration.current += 1;
      if (seekOverlayTimeout.current !== undefined)
        window.clearTimeout(seekOverlayTimeout.current);
      seekOverlayTimeout.current = undefined;
      if (nativeActive) {
        void showNativeVideoText("", 1).catch(() => {});
        void setNativeVideoBounds({
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          visible: false,
        }).catch(() => {});
        void stopNativeVideo().catch(() => {});
      }
    };
  }, [video.id]);

  const native = !isImage && prepared?.playbackBackend === "native";
  // GTK composites the native surface above the WebView. An invalid file can
  // fail after that surface has been started, so an error view alone is not
  // enough: the native layer must be hidden before it can cover the view (or
  // the search results shown after Back) at its previous cropped bounds.
  useEffect(() => {
    if (!error || !nativeStarted) return;
    void setNativeVideoBounds({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      visible: false,
    }).catch(() => {});
    void stopNativeVideo().catch(() => {});
  }, [error, nativeStarted]);
  // Windowed playback keeps the drawer permanently; fullscreen is for watching,
  // so there it starts hidden and is summoned instead.
  const drawerOpen = fullscreen
    ? fullscreenPlaylist !== "hidden"
    : playlistOpen;

  const togglePlaylist = () => {
    if (fullscreen)
      setFullscreenPlaylist((state) =>
        state === "hidden" ? "held" : "hidden",
      );
    else setPlaylistOpen((open) => !open);
  };

  // How far through the video the scrubber is, as the sliver it collapses to in
  // fullscreen has to paint its own fill.
  const timelineShare = (time: number) =>
    duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;
  const elapsedShare = timelineShare(currentTime);
  // Each end is marked as soon as it is set: a range with only one end runs to
  // the start or the end of the file, and the marker shows where it begins.
  const rangeMarkers =
    !isImage && duration > 0
      ? [
          rangeStart !== undefined && {
            label: "Range start marker",
            share: timelineShare(rangeStart),
          },
          rangeEnd !== undefined && {
            label: "Range end marker",
            share: timelineShare(rangeEnd),
          },
        ].filter((marker) => marker !== false)
      : [];

  const subtitles = useMemo<SubtitleOption[]>(() => {
    if (native) return nativeSubtitles;
    const sidecars = (prepared?.subtitles ?? [])
      .filter((subtitle) => subtitle.webPlayable)
      .map<SubtitleOption>((subtitle) => ({
        source: "sidecar",
        label: subtitle.label,
        language: subtitle.language,
        track: subtitle.track,
      }));
    return [...sidecars, ...embeddedSubtitles];
  }, [embeddedSubtitles, native, nativeSubtitles, prepared]);

  const selectedSubtitle = subtitles[subtitleIndex];

  // Opening or closing the menu only changes visibility. It must not restart
  // the effect below, whose locals (an ended video already advancing, the
  // subtitle lookup budget) belong to the current playback.
  useEffect(() => {
    addonOpenRef.current = addonOpen;
    refreshNativeBounds.current?.();
  }, [addonOpen]);
  // The native picture paints above the page, so a popover that reaches into
  // the video area would sit behind it; the picture waits while one is open.
  useEffect(() => {
    popoverOpenRef.current = pickingFavorite || pickingQuickTag;
    refreshNativeBounds.current?.();
  }, [pickingFavorite, pickingQuickTag]);
  useEffect(() => {
    // The error view replaces the surface these measurements come from, so the
    // watchers have to go with it: left running, the next resize would measure
    // a view that no longer has a picture in it and put the hidden layer back
    // over whatever is on screen, and the poll would keep asking an engine that
    // has already been stopped how far along it is.
    if (!native || error || !nativeSurface.current) return;
    const surface = nativeSurface.current;
    let advancing = false;
    // mpv only knows the file's subtitle tracks once it has finished loading,
    // so the playback poll also asks for them — until it finds some, or until
    // the file has clearly had long enough to report that it has none.
    let subtitleLookupsLeft = 20;
    const updateBounds = () => {
      const bounds = surface.getBoundingClientRect();
      const controls = playerControls.current?.getBoundingClientRect();
      const drawer = playlistDrawer.current?.getBoundingClientRect();
      const info = fullscreenInfo.current?.getBoundingClientRect();
      // GTK renders the native GL area above the opaque WebView. Trim its
      // bounds around WebView controls and the playlist so the real decoded
      // picture remains visible without covering those interactive elements.
      // The fullscreen overlay is trimmed around for the same reason: it is
      // read over the picture everywhere else, but on Linux the picture would
      // simply be painted on top of it.
      // The path and the clock share one row along the bottom, so the overlay
      // costs the picture a single strip instead of one at either end — and
      // while the controls are up that strip is inside the one they already
      // reserve, so showing the overlay then costs nothing at all.
      const floors = [bounds.bottom];
      if (controls && !controlsIdle) floors.push(controls.top);
      if (info) floors.push(info.top);
      const visibleHeight = Math.max(1, Math.min(...floors) - bounds.top);
      const visibleWidth = drawer
        ? Math.max(1, Math.min(bounds.width, drawer.left - bounds.left))
        : bounds.width;
      void setNativeVideoBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.top),
        width: Math.round(visibleWidth),
        height: Math.round(visibleHeight),
        // The Add-ons menu drops over the picture, and GTK paints the native
        // surface above it, so the picture steps aside while the menu is open.
        visible:
          !addonOpenRef.current &&
          !popoverOpenRef.current &&
          visibleWidth > 0 &&
          visibleHeight > 0,
      }).catch((reason: unknown) => setError(errorMessage(reason)));
    };
    updateBounds();
    refreshNativeBounds.current = updateBounds;
    const observer = new ResizeObserver(updateBounds);
    observer.observe(surface);
    window.addEventListener("resize", updateBounds);
    const poll = window.setInterval(() => {
      const generation = playbackPositionGeneration.current;
      void nativePlaybackState()
        .then((state) => {
          if (generation !== playbackPositionGeneration.current) return;
          setDuration(state.duration);
          reportPlaybackPosition(
            state.currentTime,
            !nativeSessionSynced.current,
          );
          nativeSessionSynced.current = true;
          if (!state.ended) advancing = false;
          if (state.ended && !advancing && !pausedByViewer.current) {
            advancing = true;
            finishVideo.current(state.duration);
          }
        })
        .catch((reason: unknown) => setError(errorMessage(reason)));
      if (subtitleLookupsLeft > 0) {
        subtitleLookupsLeft -= 1;
        void nativeSubtitleTracks()
          .then((tracks) => {
            if (tracks.length === 0) return;
            subtitleLookupsLeft = 0;
            setNativeSubtitles(
              tracks.map((track) => ({
                source: "native",
                label: track.label,
                id: track.id,
              })),
            );
          })
          .catch(() => {});
      }
    }, 250);
    return () => {
      refreshNativeBounds.current = undefined;
      observer.disconnect();
      window.removeEventListener("resize", updateBounds);
      window.clearInterval(poll);
    };
  }, [
    controlsIdle,
    drawerOpen,
    error,
    fullscreen,
    index,
    native,
    reportPlaybackPosition,
    showFullscreenInfo,
  ]);

  const play = () => {
    pausedByViewer.current = false;
    if (native) {
      void setNativePaused(false)
        .then(() => setPlayingBack(true))
        .catch((reason: unknown) => setError(errorMessage(reason)));
      return;
    }
    void element.current
      ?.play()
      .then(() => setPlayingBack(true))
      .catch((reason: unknown) => {
        // An AbortError means a pause, seek or new source overruled this
        // request, which says nothing about whether the file can play.
        if (reason instanceof DOMException && reason.name === "AbortError")
          return;
        setError("This video could not be played by the system media engine.");
      });
  };

  const pause = () => {
    pausedByViewer.current = true;
    if (native) {
      void setNativePaused(true)
        .then(() => setPlayingBack(false))
        .catch((reason: unknown) => setError(errorMessage(reason)));
    } else {
      element.current?.pause();
      setPlayingBack(false);
    }
  };

  // A click on the picture does what the play button does, as in most players.
  const togglePlayback = () => (playingBack ? pause() : play());
  // Another Toka is about to take the viewer's attention: stop this one.
  const pauseIfPlayingRef = useRef(() => {});
  useEffect(() => {
    pauseIfPlayingRef.current = () => {
      if (isImage) {
        if (slideshowPlaying) setSlideshowPlaying(false);
      } else if (playingBack) pause();
      // Still loading: remember the pause so playback starts paused.
      else pausedByViewer.current = true;
    };
  });
  useEffect(() => {
    const onPause = () => pauseIfPlayingRef.current();
    window.addEventListener(PAUSE_FOR_NEW_WINDOW, onPause);
    return () => window.removeEventListener(PAUSE_FOR_NEW_WINDOW, onPause);
  }, []);
  // Linux paints the picture in a native surface above the page, where a
  // click can stop before it reaches the player. The backend forwards that
  // click as an event so it still runs the toggle above.
  const togglePlaybackRef = useRef(togglePlayback);
  useEffect(() => {
    togglePlaybackRef.current = togglePlayback;
  });
  useEffect(() => {
    let stop: (() => void) | undefined;
    let active = true;
    void listen("native-video-click", () => {
      togglePlaybackRef.current();
    }).then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      stop?.();
    };
  }, []);

  // Typing a tag needs the viewer's attention, so the picture waits for them.
  const openTagField = (folder = false) => {
    // The tag editor lives in the controls row, which fullscreen hides down to
    // the scrubber, so opening the editor reveals the controls at the same time
    // or the focused field is invisible.
    if (fullscreen) {
      controlsLastNear.current = Date.now();
      setControlsRevealed(true);
    }
    if (playingBack) pause();
    setPickingFavorite(false);
    setPickingQuickTag(false);
    // One field at a time: both claim every keystroke while open.
    setAddingTag(!folder);
    setAddingFolderTag(folder);
  };

  const toggleFavoritePicker = () => {
    if (pickingFavorite) {
      setPickingFavorite(false);
      return;
    }
    setFavoriteError(undefined);
    if (fullscreen) {
      controlsLastNear.current = Date.now();
      setControlsRevealed(true);
    }
    setAddingTag(false);
    setAddingFolderTag(false);
    setPickingQuickTag(false);
    setPickingFavorite(true);
  };

  const toggleQuickTags = () => {
    if (pickingQuickTag) {
      setPickingQuickTag(false);
      return;
    }
    setQuickTagError(undefined);
    if (fullscreen) {
      controlsLastNear.current = Date.now();
      setControlsRevealed(true);
    }
    setAddingTag(false);
    setAddingFolderTag(false);
    setPickingFavorite(false);
    setPickingQuickTag(true);
  };
  // One quick-tag save at a time, decided from the newest known tags: a
  // second toggle deciding from stale tags could add what it meant to remove.
  const quickTagBusy = useRef(false);
  const toggleQuickTag = async (tag: string) => {
    setPickingQuickTag(false);
    if (quickTagBusy.current || favoriteBusy.current) return;
    quickTagBusy.current = true;
    const videoId = video.id;
    try {
      const applied = findTag(knownTags.current, tag);
      const update = await (applied
        ? removeVideoTags(videoId, [applied])
        : addVideoTags(videoId, [tag]));
      if (videoIdRef.current === videoId) knownTags.current = update.tags ?? [];
      updateVideoTags(update);
      setQuickTagError(undefined);
    } catch (reason) {
      if (videoIdRef.current === videoId)
        setQuickTagError(`Could not update tags: ${errorMessage(reason)}`);
    } finally {
      quickTagBusy.current = false;
    }
  };
  // The list is fetched fresh whenever a control that offers it opens.
  useEffect(() => {
    if (!pickingQuickTag && !addingTag) return;
    let current = true;
    getTopTags()
      .then((tags) => {
        if (current && Array.isArray(tags)) setTopTags(tags);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [pickingQuickTag, addingTag]);
  // One favorite change at a time: a second built from the same old tags
  // could land first and be overwritten by the slower reply.
  const favoriteBusy = useRef(false);
  const favoriteQueued = useRef<
    { level: number | null; videoId: string } | undefined
  >(undefined);
  // The newest tags this video is known to have, saves in flight included, so
  // a choice queued behind a save diffs against that save's result.
  const knownTags = useRef(video.tags ?? []);
  const videoIdRef = useRef(video.id);
  useEffect(() => {
    knownTags.current = video.tags ?? [];
    videoIdRef.current = video.id;
  }, [video.id, video.tags]);
  const chooseFavorite = async (level: number | null) => {
    setPickingFavorite(false);
    const videoId = video.id;
    if (favoriteBusy.current) {
      // The latest choice wins once the save in flight lands.
      favoriteQueued.current = { level, videoId };
      return;
    }
    favoriteBusy.current = true;
    try {
      // Only the favorite tags change: sending the whole tag list could
      // overwrite a tag edit that is still saving. Each step is applied as it
      // lands, so a failure in the second leaves the display true to the file.
      const old = knownTags.current.filter(isFavoriteTag);
      const next = withFavoriteLevel([], level);
      const remove = old.filter((tag) => !next.includes(tag));
      const add = next.filter((tag) => !old.includes(tag));
      const apply = (update: VideoTagUpdate) => {
        // A late reply for another video is not this one's baseline.
        if (videoIdRef.current === videoId)
          knownTags.current = update.tags ?? [];
        updateVideoTags(update);
      };
      if (remove.length) apply(await removeVideoTags(videoId, remove));
      if (add.length) apply(await addVideoTags(videoId, add));
      if (videoIdRef.current === videoId) setFavoriteError(undefined);
    } catch (reason) {
      if (videoIdRef.current === videoId)
        setFavoriteError(`Could not update favorite: ${errorMessage(reason)}`);
    } finally {
      favoriteBusy.current = false;
      const queued = favoriteQueued.current;
      favoriteQueued.current = undefined;
      if (queued && queued.videoId === videoIdRef.current)
        void chooseFavoriteRef.current(queued.level);
    }
  };
  const chooseFavoriteRef = useRef(chooseFavorite);
  useEffect(() => {
    chooseFavoriteRef.current = chooseFavorite;
  });
  // A picker or error from one video must not carry over to the next.
  useEffect(() => {
    setPickingFavorite(false);
    setFavoriteError(undefined);
    setPickingQuickTag(false);
    setQuickTagError(undefined);
  }, [video.id]);
  useEffect(() => {
    if (addonOpen) {
      setPickingFavorite(false);
      setPickingQuickTag(false);
    }
  }, [addonOpen]);

  const restart = (from = 0) => {
    const target = clampSeekPosition(from);
    const previous = seekPosition.current;
    const direction: -1 | 1 | undefined =
      target > previous ? 1 : target < previous ? -1 : undefined;
    pendingSeek.current = direction
      ? {
          target,
          direction,
          tolerance: Math.min(0.05, Math.abs(target - from) / 2),
        }
      : undefined;
    seekPosition.current = target;
    if (native) {
      const generation = ++nativeSeekGeneration.current;
      const restartedVideo = currentVideoId.current;
      // A scrub that lands while the restart seek is in flight moves the
      // position but keeps the loop's intent to play, so the resume below is
      // cancelled only by a pause or a move to another video — not by a
      // newer seek the way the pending position above is.
      const resumeCancelled = () =>
        currentVideoId.current !== restartedVideo || pausedByViewer.current;
      playbackPositionGeneration.current += 1;
      void seekNativeVideo(target)
        .then(() => {
          if (generation === nativeSeekGeneration.current) {
            playbackPositionGeneration.current += 1;
            pendingSeek.current = undefined;
          }
          if (!resumeCancelled()) return setNativePaused(false);
        })
        .then(() => {
          if (!resumeCancelled()) setPlayingBack(true);
        })
        .catch((reason: unknown) => {
          if (generation !== nativeSeekGeneration.current) return;
          setError(errorMessage(reason));
        });
    } else if (element.current) {
      element.current.currentTime = target;
      play();
    }
    setCurrentTime(target);
    noteSeek(target);
  };

  // Search playlists start with the results already on screen. Fetching the
  // next page only when playback reaches it keeps a large search from opening
  // hundreds of backend requests and thousands of drawer rows at once.
  const loadMoreAndAdvance = useCallback(async () => {
    if (!canLoadMore || !onLoadMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const nextVideos = await onLoadMore();
      if (!nextVideos.length) {
        setPlaylistExhausted(true);
        return;
      }
      setPlaylist((current) => [...current, ...nextVideos]);
      setIndex((current) => current + 1);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoadingMore(false);
    }
  }, [canLoadMore, loadingMore, onLoadMore]);

  // What happens when the current video runs out. Both backends end a video the
  // same way, but the native one only finds out by polling, so the poll reaches
  // this through a ref rather than rebuilding its interval whenever the loop
  // mode or the position in the playlist changes.
  const endOfVideo = (endTime: number) => {
    // Neither engine reports a final time that quite reaches the duration, so
    // the scrubber stopped five to ten percent short and made every video look
    // as though its ending had been skipped.
    if (endTime > 0) {
      seekPosition.current = endTime;
      pendingSeek.current = undefined;
      setCurrentTime(endTime);
    }
    // A marked range that runs to the end of the file can reach it before the
    // range's own end is seen, and it still has to start over rather than
    // hand playback to the next entry.
    if (rangeStart !== undefined || rangeEnd !== undefined) {
      restart(rangeStart ?? 0);
      return;
    }
    if (loop === "one") {
      restart();
      return;
    }
    const next = index < playlist.length - 1 ? index + 1 : 0;
    if (index === playlist.length - 1 && canLoadMore) {
      void loadMoreAndAdvance();
      return;
    }
    // Wrapping a one-entry playlist lands back on the video that just ended,
    // and React drops a state change that changes nothing, so that entry has to
    // be started again rather than waited on.
    if (next === index) restart();
    else setIndex(next);
  };
  const finishVideo = useRef(endOfVideo);
  useEffect(() => {
    finishVideo.current = endOfVideo;
  });

  const cycleLoop = () =>
    setLoop(
      (mode) => LOOP_MODES[(LOOP_MODES.indexOf(mode) + 1) % LOOP_MODES.length],
    );

  const rotate = (amount: number) => {
    setRotation((current) => {
      const next = (current + amount + 360) % 360;
      if (native) {
        const degrees = (nativeBaseRotation + next) % 360;
        void setNativeVideoRotation(degrees).catch((reason: unknown) =>
          setError(errorMessage(reason)),
        );
      }
      return next;
    });
  };

  const aspect = ASPECT_RATIOS[aspectStep];
  const aspectSides = aspectParts(aspect);

  // Deliberately independent of rotation. Some players apply an override
  // sideways once a video is turned, which makes the control unguessable; here
  // a CSS aspect-ratio is a layout property while `rotate()` is a post-layout
  // transform, and mpv applies `video-aspect-override` to the source before
  // `video-rotate`. Both paths therefore act as if the video were upright.
  const cycleAspect = () => {
    setAspectStep((current) => {
      const next = (current + 1) % ASPECT_RATIOS.length;
      const sides = aspectParts(ASPECT_RATIOS[next]);
      if (native)
        // A negative ratio is what hands the shape back to mpv, rather than
        // pinning it to whatever was chosen last.
        void setNativeVideoAspect(sides ? sides[0] / sides[1] : -1).catch(
          (reason: unknown) => setError(errorMessage(reason)),
        );
      return next;
    });
  };

  const showSeekOverlay = (overlay: SeekOverlay, delay: number) => {
    if (seekOverlayTimeout.current !== undefined)
      window.clearTimeout(seekOverlayTimeout.current);
    setSeekOverlay(overlay);
    // Feedback text is cosmetic: a failure to show it must not stop the
    // video the way a failed seek does.
    if (native) void showNativeVideoText(overlay.text, delay).catch(() => {});
    seekOverlayTimeout.current = window.setTimeout(() => {
      seekOverlayTimeout.current = undefined;
      setSeekOverlay(undefined);
    }, delay);
  };

  const clampSeekPosition = (position: number) => {
    let target = Math.max(0, Number.isFinite(position) ? position : 0);
    if (duration > 0) target = Math.min(duration, target);
    // A marked end wraps manual seeks the same way the existing range
    // enforcement wraps playback when it reaches that end.
    if (rangeEnd !== undefined && target >= rangeEnd) target = rangeStart ?? 0;
    return target;
  };

  const seekTo = (next: number) => {
    const from = seekPosition.current;
    const target = clampSeekPosition(next);
    const direction: -1 | 1 | undefined =
      target > from ? 1 : target < from ? -1 : undefined;
    pendingSeek.current = direction
      ? {
          target,
          direction,
          tolerance: Math.min(0.05, Math.abs(target - from) / 2),
        }
      : undefined;
    seekPosition.current = target;
    if (native) {
      const generation = ++nativeSeekGeneration.current;
      playbackPositionGeneration.current += 1;
      void seekNativeVideo(target)
        .then(() => {
          if (generation !== nativeSeekGeneration.current) return;
          playbackPositionGeneration.current += 1;
          pendingSeek.current = undefined;
        })
        .catch((reason: unknown) => {
          // A seek superseded by a newer one, or left behind by a move to
          // another video, must not fail the playback that replaced it.
          if (generation !== nativeSeekGeneration.current) return;
          setError(errorMessage(reason));
        });
    } else if (element.current) element.current.currentTime = target;
    setCurrentTime(target);
    noteSeek(target);
    return target;
  };

  const formatSeekDistance = (distance: number) => {
    const absolute = Math.round(Math.abs(distance) * 10) / 10;
    if (absolute < 60) return `${Number(absolute.toFixed(1))}s`;
    const total = Math.round(absolute);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours && minutes) return `${hours}h ${minutes}m`;
    if (hours) return `${hours}h`;
    if (minutes && seconds) return `${minutes}m ${seconds}s`;
    if (minutes) return `${minutes}m`;
    return `${seconds}s`;
  };

  const seekRelative = (amount: number, percentage?: number) => {
    if (
      percentage !== undefined &&
      (!Number.isFinite(duration) || duration <= 0)
    ) {
      showSeekOverlay(
        { kind: "seek", text: "Duration unavailable · position unchanged" },
        SEEK_FEEDBACK_DURATION,
      );
      return;
    }
    const from = seekPosition.current;
    const target = seekTo(from + amount);
    // A press clamped to a standstill still names the direction it tried.
    const sign =
      target < from ? "−" : target > from ? "+" : amount < 0 ? "−" : "+";
    const percentageLabel = percentage === undefined ? "" : ` (${percentage}%)`;
    showSeekOverlay(
      {
        kind: "seek",
        text: `${sign}${formatSeekDistance(target - from)}${percentageLabel} · ${formatTime(target)}`,
      },
      SEEK_FEEDBACK_DURATION,
    );
  };

  const showSeekGuide = () =>
    showSeekOverlay(
      { kind: "guide", text: SEEK_GUIDE_TEXT },
      SEEK_GUIDE_DURATION,
    );

  const stepFrame = (direction: -1 | 1) => {
    pausedByViewer.current = true;
    setPlayingBack(false);
    if (native) {
      const estimated = clampSeekPosition(
        seekPosition.current + direction * APPROXIMATE_FRAME_SECONDS,
      );
      const from = seekPosition.current;
      seekPosition.current = estimated;
      pendingSeek.current =
        estimated === from
          ? undefined
          : { target: estimated, direction, tolerance: 0.000001 };
      setCurrentTime(estimated);
      const generation = ++frameStepGeneration.current;
      const seekGeneration = ++nativeSeekGeneration.current;
      playbackPositionGeneration.current += 1;
      void stepNativeVideo(direction > 0)
        .then((actual) => {
          if (
            generation !== frameStepGeneration.current ||
            seekGeneration !== nativeSeekGeneration.current
          )
            return;
          playbackPositionGeneration.current += 1;
          const measured =
            typeof actual === "number" && Number.isFinite(actual);
          const reached = measured ? clampSeekPosition(actual) : estimated;
          const fromPosition = seekPosition.current;
          seekPosition.current = reached;
          // Without a measurement the estimate above must not stay pending:
          // the true frame sits a fraction off it, and a paused backend
          // would report that same true position forever without reaching it.
          if (!measured) pendingSeek.current = undefined;
          if (measured)
            pendingSeek.current =
              reached === fromPosition
                ? undefined
                : {
                    target: reached,
                    direction,
                    tolerance: 0.000001,
                  };
          setCurrentTime(reached);
          const sign = direction < 0 ? "−" : "+";
          showSeekOverlay(
            {
              kind: "seek",
              text: `${sign}1 frame${measured ? "" : " (approx.)"} · ${formatTime(reached)}`,
            },
            SEEK_FEEDBACK_DURATION,
          );
        })
        .catch((reason: unknown) => {
          // A step left behind by a move to another video, or superseded by
          // a newer seek, must not fail the playback that replaced it.
          if (
            generation !== frameStepGeneration.current ||
            seekGeneration !== nativeSeekGeneration.current
          )
            return;
          setError(errorMessage(reason));
        });
      return;
    }

    pause();
    const from = seekPosition.current;
    const target = seekTo(from + direction * APPROXIMATE_FRAME_SECONDS);
    const sign = direction < 0 ? "−" : "+";
    showSeekOverlay(
      {
        kind: "seek",
        text: `${sign}1 frame (approx.) · ${formatTime(target)}`,
      },
      SEEK_FEEDBACK_DURATION,
    );
  };

  // A new start past the end would leave a range that runs backwards, so it
  // drops the end and waits for a new one.
  const markRangeStart = () => {
    setRangeStart(currentTime);
    if (rangeEnd !== undefined && rangeEnd <= currentTime)
      setRangeEnd(undefined);
  };

  // With no start marked the range runs from the beginning of the file. An end
  // at or before the start is not a range, so that press is ignored.
  const markRangeEnd = () => {
    const from = rangeStart ?? 0;
    if (currentTime <= from) return;
    setRangeEnd(currentTime);
    seekTo(from);
  };

  // Only the end is enforced. Holding playback above the start as well would
  // fight an engine whose seek lands on a keyframe just before it, and a
  // viewer who scrubs back before the start is still carried into the range.
  useEffect(() => {
    if (rangeEnd === undefined) return;
    if (currentTime >= rangeEnd) seekTo(rangeStart ?? 0);
  }, [currentTime, rangeEnd, rangeStart]);

  const selectVideo = (nextIndex: number) => {
    if (nextIndex >= 0 && nextIndex < playlist.length) setIndex(nextIndex);
  };

  const shufflePlaylist = () => {
    setPlaylist((current) => shuffleVideos(current));
    setIndex(0);
  };

  const moveVideo = (direction: -1 | 1) => {
    if (playlist.length === 0) return;
    if (direction === 1 && index === playlist.length - 1 && canLoadMore) {
      void loadMoreAndAdvance();
      return;
    }
    setIndex(
      (current) => (current + direction + playlist.length) % playlist.length,
    );
  };

  const toggleSlideshow = () => setSlideshowPlaying((playing) => !playing);

  const cycleImageDuration = () => {
    const currentIndex = IMAGE_DURATION_OPTIONS.findIndex(
      (option) => option === imageDurationSeconds,
    );
    const nextDuration =
      IMAGE_DURATION_OPTIONS[
        (currentIndex + 1) % IMAGE_DURATION_OPTIONS.length
      ];
    setImageDurationSeconds(nextDuration);
    imageElapsed.current = 0;
    setCurrentTime(0);
    setDuration(nextDuration);
  };

  useEffect(() => {
    if (!isImage || !slideshowPlaying) return;
    const timer = window.setInterval(() => {
      imageElapsed.current = Math.min(
        imageDurationSeconds,
        Math.round(
          (imageElapsed.current + IMAGE_PROGRESS_TICK / 1_000) * 1_000,
        ) / 1_000,
      );
      setCurrentTime(imageElapsed.current);
      if (imageElapsed.current < imageDurationSeconds) return;
      if (playlist.length <= 1 && loop === "one") {
        imageElapsed.current = 0;
        setCurrentTime(0);
        return;
      }
      imageElapsed.current = 0;
      setCurrentTime(0);
      if (index === playlist.length - 1 && canLoadMore && !loadingMore) {
        void loadMoreAndAdvance();
        return;
      }
      setIndex((current) => {
        return (current + 1) % playlist.length;
      });
    }, IMAGE_PROGRESS_TICK);
    return () => window.clearInterval(timer);
  }, [
    canLoadMore,
    index,
    isImage,
    loadMoreAndAdvance,
    loadingMore,
    loop,
    imageDurationSeconds,
    playlist.length,
    slideshowPlaying,
  ]);

  const removeCurrentVideo = async () => {
    const removed = playlist[index];
    try {
      await deleteVideo(removed.id);
      setDeletedVideo({ video: removed, index });
      if (playlist.length === 1) {
        onBack();
        return;
      }
      setPlaylist((current) =>
        current.filter((item) => item.id !== removed.id),
      );
      setIndex((current) =>
        Math.min(current, Math.max(0, playlist.length - 2)),
      );
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };

  const restoreDeletedVideo = async () => {
    if (!deletedVideo) return;
    try {
      await undoDelete();
      setPlaylist((current) => [
        ...current.slice(0, deletedVideo.index),
        deletedVideo.video,
        ...current.slice(deletedVideo.index),
      ]);
      setIndex(deletedVideo.index);
      setDeletedVideo(undefined);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };

  const applySpeed = (next: number) => {
    setSpeed(next);
    if (native)
      void setNativeSpeed(next).catch((reason: unknown) =>
        setError(errorMessage(reason)),
      );
    else if (element.current) element.current.playbackRate = next;
  };

  const applyVolume = (next: number) => {
    const clamped = Math.max(0, Math.min(100, next));
    setVolume(clamped);
    if (native)
      void setNativeVolume(clamped).catch((reason: unknown) =>
        setError(errorMessage(reason)),
      );
    else if (element.current) element.current.volume = clamped / 100;
  };

  // Holds at the ends of the range rather than wrapping, so holding the key
  // down cannot jump from slowest straight back to fastest.
  const stepSpeed = (direction: number) => {
    const at = SPEEDS.indexOf(speed);
    const next =
      SPEEDS[
        Math.min(
          SPEEDS.length - 1,
          Math.max(0, (at < 0 ? SPEEDS.indexOf(1) : at) + direction),
        )
      ];
    if (next !== speed) applySpeed(next);
  };

  const selectSubtitle = (nextIndex: number) => {
    const option = subtitles[nextIndex];
    setSubtitleIndex(option ? nextIndex : -1);
    if (native) {
      void setNativeSubtitle(
        option?.source === "native" ? option.id : null,
      ).catch((reason: unknown) => setError(errorMessage(reason)));
      return;
    }
    if (option?.source !== "sidecar") {
      setSidecarTextTrack(undefined);
      return;
    }
    setSidecarTextTrack(undefined);
    void subtitleCues(video.id, option.track)
      .then((cues) => {
        const media = element.current;
        if (!media) return;
        const textTrack = media.addTextTrack(
          "subtitles",
          option.label,
          option.language ?? "",
        );
        sidecarTracks.current.push(textTrack);
        for (const cue of parseWebVttCues(cues)) {
          textTrack.addCue(new VTTCue(cue.startTime, cue.endTime, cue.text));
        }
        setSidecarTextTrack(textTrack);
      })
      .catch((reason: unknown) => setError(errorMessage(reason)));
  };

  const toggleSubtitles = () => selectSubtitle(subtitleIndex >= 0 ? -1 : 0);

  // The web engine surfaces tracks carried inside the file itself; they join
  // the list beside the sidecar files Rust found.
  useEffect(() => {
    const media = element.current;
    if (native || !media?.textTracks) return;
    const sync = () => {
      const own = media.querySelector("track")?.track;
      const found: SubtitleOption[] = [];
      for (
        let position = 0;
        position < media.textTracks.length;
        position += 1
      ) {
        const textTrack = media.textTracks[position];
        if (
          textTrack === own ||
          sidecarTracks.current.includes(textTrack) ||
          (textTrack.kind !== "subtitles" && textTrack.kind !== "captions")
        ) {
          continue;
        }
        found.push({
          source: "embedded",
          label:
            textTrack.label ||
            textTrack.language.toUpperCase() ||
            `Track ${position + 1}`,
          textTrack,
        });
      }
      setEmbeddedSubtitles((current) =>
        current.length === found.length &&
        current.every((option, at) => option.label === found[at].label)
          ? current
          : found,
      );
    };
    sync();
    media.textTracks.addEventListener?.("addtrack", sync);
    media.textTracks.addEventListener?.("removetrack", sync);
    return () => {
      media.textTracks.removeEventListener?.("addtrack", sync);
      media.textTracks.removeEventListener?.("removetrack", sync);
    };
  }, [native, prepared]);

  // A text track stays invisible until its mode is "showing".
  useEffect(() => {
    const media = element.current;
    if (native || !media?.textTracks) return;
    const own = media.querySelector("track")?.track;
    for (let position = 0; position < media.textTracks.length; position += 1) {
      const textTrack = media.textTracks[position];
      const showing =
        selectedSubtitle?.source === "sidecar"
          ? textTrack === sidecarTextTrack || textTrack === own
          : selectedSubtitle?.source === "embedded" &&
            selectedSubtitle.textTrack === textTrack;
      textTrack.mode = showing ? "showing" : "disabled";
    }
  }, [native, selectedSubtitle, sidecarTextTrack]);

  useEffect(() => {
    const updateFullscreen = () =>
      setFullscreen(document.fullscreenElement === playerShell.current);
    document.addEventListener("fullscreenchange", updateFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", updateFullscreen);
  }, []);

  // Fullscreen owns a transient playlist drawer; windowed playback uses the
  // permanent drawer instead.
  useEffect(() => {
    if (fullscreen) return;
    setFullscreenPlaylist("hidden");
    pointerOverPlaylist.current = false;
  }, [fullscreen]);

  // Bringing the pointer all the way to the right-hand edge of the screen slides
  // the playlist out over the picture; it stays for as long as the pointer is on
  // it and goes again shortly after the pointer leaves.
  useEffect(() => {
    if (!fullscreen) return;
    let lastNearPlaylist = 0;
    const follow = (event: MouseEvent) => {
      if (event.clientX < window.innerWidth - PLAYLIST_EDGE_MARGIN) return;
      lastNearPlaylist = Date.now();
      setFullscreenPlaylist((state) => (state === "hidden" ? "peek" : state));
    };
    // Polling lets the pointer rest on the drawer to hold it open without
    // re-arming a one-shot timer on every movement.
    const tick = window.setInterval(() => {
      if (pointerOverPlaylist.current) {
        lastNearPlaylist = Date.now();
        return;
      }
      if (Date.now() - lastNearPlaylist >= PLAYLIST_HIDE_DELAY) {
        setFullscreenPlaylist((state) => (state === "peek" ? "hidden" : state));
      }
    }, 100);
    window.addEventListener("mousemove", follow);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("mousemove", follow);
    };
  }, [fullscreen]);

  // Fullscreen hides the controls until the pointer is brought to the bottom
  // edge (or focus reaches them, or V pins them). They stay while the pointer
  // is on them, focus is in them or a tag is being typed, and go again shortly
  // after.
  useEffect(() => {
    if (!fullscreen) {
      setControlsRevealed(false);
      setControlsPinned(false);
      return;
    }
    // Entering fullscreen starts from a clean slate, however it was entered;
    // the idle controls ignore the pointer, so no mouseleave can be trusted.
    pointerOverControls.current = false;
    const follow = (event: MouseEvent) => {
      if (event.clientY < window.innerHeight - CONTROLS_EDGE_MARGIN) return;
      controlsLastNear.current = Date.now();
      setControlsRevealed(true);
    };
    window.addEventListener("mousemove", follow);
    return () => window.removeEventListener("mousemove", follow);
  }, [fullscreen]);

  // The pointer is on the controls or focus is in them. Focus is read from the
  // document, not tracked: a removed tag input never reports its own blur.
  const controlsHeld = () =>
    pointerOverControls.current ||
    Boolean(playerControls.current?.contains(document.activeElement));

  const toggleControlsPinned = () => {
    // Letting go of the pin must not hide controls the viewer is still using.
    if (controlsPinned && controlsHeld()) {
      controlsLastNear.current = Date.now();
      setControlsRevealed(true);
    }
    setControlsPinned(!controlsPinned);
  };

  // While revealed, a single timer waits out the hide delay, measured from the
  // last time the controls were wanted, and checks again if they still are.
  useEffect(() => {
    if (!fullscreen || !controlsRevealed) return;
    let timer: number;
    const check = () => {
      if (controlsHeld() || tagFieldOpen) controlsLastNear.current = Date.now();
      const remaining =
        CONTROLS_HIDE_DELAY - (Date.now() - controlsLastNear.current);
      if (remaining > 0) {
        timer = window.setTimeout(check, remaining);
        return;
      }
      pointerOverControls.current = false;
      setControlsRevealed(false);
    };
    timer = window.setTimeout(
      check,
      Math.max(
        0,
        CONTROLS_HIDE_DELAY - (Date.now() - controlsLastNear.current),
      ),
    );
    return () => window.clearTimeout(timer);
  }, [fullscreen, controlsRevealed, tagFieldOpen]);

  // Hide the cursor while it rests on the picture during playback. It shows
  // again at once on movement and whenever it is not over the picture, so it
  // never gets lost on the controls or the rest of the page.
  useEffect(() => {
    const clearTimer = () => {
      if (cursorTimer.current !== undefined) {
        window.clearTimeout(cursorTimer.current);
        cursorTimer.current = undefined;
      }
    };
    const scheduleHide = () => {
      clearTimer();
      if (
        !playingBack ||
        !pointerOverVideo.current ||
        pointerOverControls.current
      )
        return;
      cursorTimer.current = window.setTimeout(
        () => setCursorHidden(true),
        Math.max(0, CURSOR_IDLE_DELAY - (Date.now() - cursorWoke.current)),
      );
    };
    const isOverVideo = (target: EventTarget | null) => {
      if (!(target instanceof Element)) return false;
      // The picture is the video, the native surface or the image; the shell
      // itself counts too, since a letterboxed picture leaves bare shell.
      return (
        target === playerShell.current ||
        target.closest("video, .native-video, .slideshow-image") !== null
      );
    };
    if (!playingBack) {
      clearTimer();
      setCursorHidden(false);
      return;
    }
    scheduleHide();
    const onPointerMove = (event: MouseEvent | PointerEvent) => {
      const over = isOverVideo(event.target);
      pointerOverVideo.current = over;
      cursorWoke.current = Date.now();
      // Moving anywhere brings the cursor back; if it is still over the
      // picture a new idle countdown begins.
      setCursorHidden(false);
      if (over) scheduleHide();
      else clearTimer();
    };
    const onLeaveVideo = () => {
      pointerOverVideo.current = false;
      setCursorHidden(false);
      clearTimer();
    };
    const onKeyDown = () => {
      cursorWoke.current = Date.now();
      setCursorHidden(false);
      scheduleHide();
    };
    window.addEventListener("mousemove", onPointerMove);
    window.addEventListener("pointermove", onPointerMove);
    const onMouseOut = (event: MouseEvent) => {
      // Leaving the video element fires mouseout with relatedTarget outside.
      if (
        isOverVideo(event.target) &&
        !isOverVideo(event.relatedTarget as EventTarget)
      ) {
        onLeaveVideo();
      }
    };
    window.addEventListener("mouseout", onMouseOut);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimer();
      window.removeEventListener("mousemove", onPointerMove);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("mouseout", onMouseOut);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [playingBack]);

  useEffect(() => {
    return () => {
      if (cursorTimer.current !== undefined)
        window.clearTimeout(cursorTimer.current);
    };
  }, []);

  const focusPlayerShell = () => {
    playerShell.current?.focus({ preventScroll: true });
  };

  // No control in the bar keeps the keyboard once it has been used: a button
  // that held focus after a click kept a focus ring lit long after it had
  // stopped doing anything, and the player is what the next keystroke is meant
  // for. A dropdown is left alone here because its list needs the keyboard
  // while it is open — it hands focus back from its own change handler — and so
  // is the tag field, which exists to be typed into.
  const releaseFocus = (event: { target: EventTarget }) => {
    if (
      event.target instanceof Element &&
      event.target.closest("select, textarea, [contenteditable]")
    )
      return;
    if (acceptsTypedText(event.target)) return;
    focusPlayerShell();
  };

  const leaveFullscreen = () => {
    setFullscreenError(undefined);
    if (document.fullscreenElement) {
      const request = ++fullscreenRequest.current;
      const exiting = document.exitFullscreen?.();
      if (exiting) {
        void exiting
          .then(focusPlayerShell)
          .catch(() => {
            if (request !== fullscreenRequest.current) return;
            return getCurrentWindow()
              .setFullscreen(false)
              .then(() => {
                setFullscreen(false);
                focusPlayerShell();
              });
          })
          .catch((reason: unknown) => {
            if (request === fullscreenRequest.current)
              setFullscreenError(errorMessage(reason));
          });
      }
      return;
    }
    if (fullscreen) {
      // Switch the layout first: the window can take seconds to answer while a
      // long video plays, and the layout must not lag behind the keypress.
      const request = ++fullscreenRequest.current;
      setFullscreen(false);
      focusPlayerShell();
      void getCurrentWindow()
        .setFullscreen(false)
        .catch(async (reason: unknown) => {
          if (request !== fullscreenRequest.current) return;
          // Only put the fullscreen layout back over a window that really is
          // fullscreen; a refused entry leaves nothing to restore.
          const stillFullscreen = await getCurrentWindow()
            .isFullscreen()
            .catch(() => false);
          if (request !== fullscreenRequest.current) return;
          if (stillFullscreen) setFullscreen(true);
          setFullscreenError(errorMessage(reason));
        });
      return;
    }
  };

  const toggleFullscreen = () => {
    if (fullscreen) {
      leaveFullscreen();
      return;
    }
    setShowFullscreenInfo(true);
    setFullscreenError(undefined);
    const shell = playerShell.current;
    // The layout switches at once; see leaveFullscreen. If the window refuses,
    // the layout goes back and the document API gets its turn.
    const request = ++fullscreenRequest.current;
    const superseded = () => request !== fullscreenRequest.current;
    const enterWindowFullscreen = () => {
      setFullscreen(true);
      focusPlayerShell();
      return getCurrentWindow()
        .setFullscreen(true)
        .catch((reason: unknown) => {
          if (superseded()) return;
          setFullscreen(false);
          throw reason;
        });
    };
    const enterDocumentFullscreen = () => {
      if (superseded()) return Promise.resolve();
      if (!shell?.requestFullscreen)
        return Promise.reject(
          new Error("Fullscreen mode is not supported by this system."),
        );
      return shell.requestFullscreen();
    };
    const entering = prefersWindowFullscreen()
      ? enterWindowFullscreen().catch(enterDocumentFullscreen)
      : enterDocumentFullscreen().catch(enterWindowFullscreen);
    void entering
      .then(() => {
        if (!superseded()) focusPlayerShell();
      })
      .catch((reason: unknown) => {
        if (!superseded()) setFullscreenError(errorMessage(reason));
      });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (helpOpen) return;
      const target = event.target;
      // Alt video arrows are handled below; every other Alt combination keeps
      // the old behavior of being ignored, so the gates between here and
      // there say no to Alt before matching their own keys.
      const addonShortcut =
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "a";
      if (
        event.defaultPrevented ||
        (event.ctrlKey &&
          !(event.shiftKey && event.key === "Delete") &&
          !addonShortcut) ||
        event.metaKey ||
        acceptsTypedText(target)
      )
        return;

      const run = (action: () => void) => {
        event.preventDefault();
        action();
      };

      if (
        target instanceof HTMLInputElement &&
        target.classList.contains("player-timeline") &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      )
        return;

      const volumePreset = VOLUME_PRESETS.find(
        (preset) => preset.key === event.key,
      );
      // Every keystroke belongs to the open tag field: binding them here would
      // hijack the letters being typed, and Escape has to close the field
      // rather than leave fullscreen. Reached only when the field does not hold
      // focus itself, which the check above already returns on.
      // Every keystroke belongs to the open tag field: binding them here would
      // hijack the letters being typed, and Escape has to close the field
      // rather than leave fullscreen. Reached only when the field does not hold
      // focus itself, which the check above already returns on.
      if (addonShortcut) {
        if (!addonLoading && addonAvailable)
          run(() => (addonOpen ? closeAddonMenu(true) : setAddonOpen(true)));
        return;
      }
      if (addonOpen) {
        if (event.altKey) return;
        if (event.key === "Escape") run(() => closeAddonMenu(true));
        else runAddonByDigitRef.current(event);
        return;
      }
      if (pickingFavorite) {
        if (event.altKey) return;
        const current = favoriteLevel(video.tags ?? []);
        if (event.shiftKey && event.key.toLowerCase() === "f") {
          run(toggleFavoritePicker);
        } else if (/^[1-5]$/.test(event.key)) {
          const level = Number(event.key);
          run(() => void chooseFavorite(level === current ? null : level));
        } else if (event.key === "0" || event.key === "Backspace") {
          run(() => void chooseFavorite(null));
        } else if (
          event.key === "Enter" &&
          !(event.target instanceof HTMLButtonElement)
        ) {
          // A focused level button takes Enter as its own click.
          run(() => void chooseFavorite(0));
        } else if (event.key === "Escape") {
          run(() => setPickingFavorite(false));
        }
        return;
      }
      if (pickingQuickTag) {
        if (event.altKey) return;
        const index = QUICK_TAG_KEYS.indexOf(event.key);
        if (event.key.toLowerCase() === "y" && !event.shiftKey) {
          run(toggleQuickTags);
        } else if (index >= 0 && index < topTags.length) {
          const { tag } = topTags[index];
          run(() => void toggleQuickTag(tag));
        } else if (event.key === "Escape") {
          run(() => setPickingQuickTag(false));
        }
        return;
      }
      if (addingTag || addingFolderTag) {
        if (event.altKey) return;
        if (event.key === "Escape")
          run(() => {
            setAddingTag(false);
            setAddingFolderTag(false);
          });
        return;
      }
      if (event.altKey) {
        if (
          isImage ||
          (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
        )
          return;
        const direction = event.key === "ArrowLeft" ? -1 : 1;
        run(() => seekRelative(direction * duration * 0.05, 5));
        return;
      }
      if (event.key === " " || event.key === "Spacebar") {
        run(isImage ? toggleSlideshow : playingBack ? pause : play);
      } else if (event.key === "[") {
        run(() => rotate(-90));
      } else if (event.key === "]") {
        run(() => rotate(90));
      } else if (event.key === "ArrowLeft") {
        run(() =>
          isImage ? moveVideo(-1) : seekRelative(event.shiftKey ? -30 : -5),
        );
      } else if (event.key === "ArrowRight") {
        run(() =>
          isImage ? moveVideo(1) : seekRelative(event.shiftKey ? 30 : 5),
        );
      } else if (event.key === "," && !isImage) {
        run(() => stepFrame(-1));
      } else if (event.key === "." && !isImage) {
        run(() => stepFrame(1));
      } else if (event.key.toLowerCase() === "j") {
        if (!isImage) run(showSeekGuide);
        else return;
      } else if (event.key.toLowerCase() === "b") {
        if (!isImage) run(markRangeStart);
      } else if (event.key.toLowerCase() === "e") {
        if (!isImage) run(markRangeEnd);
      } else if (event.key === "PageUp") {
        run(() => moveVideo(-1));
      } else if (event.key === "PageDown") {
        run(() => moveVideo(1));
      } else if (event.key === "Delete" && event.shiftKey && event.ctrlKey) {
        run(() => void restoreDeletedVideo());
      } else if (event.key === "Delete" && event.shiftKey) {
        run(() => void removeCurrentVideo());
      } else if (event.key.toLowerCase() === "r") {
        run(shufflePlaylist);
      } else if (event.key === "-" && !isImage) {
        run(() => stepSpeed(-1));
      } else if ((event.key === "=" || event.key === "+") && !isImage) {
        run(() => stepSpeed(1));
      } else if (event.key === "ArrowDown" && !isImage) {
        run(() => applyVolume(volume - VOLUME_STEP));
      } else if (event.key === "ArrowUp" && !isImage) {
        run(() => applyVolume(volume + VOLUME_STEP));
      } else if (volumePreset && !isImage) {
        run(() => applyVolume(volumePreset.volume));
      } else if (event.key.toLowerCase() === "a") {
        run(cycleAspect);
      } else if (event.key.toLowerCase() === "c") {
        run(() => void copyPathRef.current());
      } else if (event.key.toLowerCase() === "f" && event.shiftKey) {
        run(toggleFavoritePicker);
      } else if (event.key.toLowerCase() === "y" && !event.shiftKey) {
        run(toggleQuickTags);
      } else if (event.key.toLowerCase() === "t" && event.shiftKey) {
        run(() => openTagField(true));
      } else if (event.key.toLowerCase() === "t") {
        run(openTagField);
      } else if (event.key.toLowerCase() === "s") {
        if (isImage) run(toggleSlideshow);
        else if (subtitles.length > 0) run(toggleSubtitles);
      } else if (event.key.toLowerCase() === "d") {
        if (isImage) run(cycleImageDuration);
      } else if (event.key.toLowerCase() === "l") {
        run(cycleLoop);
      } else if (event.key.toLowerCase() === "p") {
        run(togglePlaylist);
      } else if (event.key.toLowerCase() === "f") {
        run(toggleFullscreen);
      } else if (event.key.toLowerCase() === "v" && fullscreen) {
        run(toggleControlsPinned);
      } else if (event.key.toLowerCase() === "i" && fullscreen) {
        run(() => setShowFullscreenInfo((visible) => !visible));
      } else if (event.key === "Escape") {
        run(fullscreen ? leaveFullscreen : onBack);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addonAvailable,
    addonLoading,
    addonOpen,
    closeAddonMenu,
    controlsPinned,
    currentTime,
    duration,
    fullscreen,
    helpOpen,
    imageDurationSeconds,
    index,
    isImage,
    native,
    nativeBaseRotation,
    onBack,
    addingTag,
    addingFolderTag,
    pickingFavorite,
    pickingQuickTag,
    topTags,
    toggleQuickTags,
    toggleQuickTag,
    video,
    toggleFavoritePicker,
    chooseFavorite,
    playingBack,
    playlist.length,
    rangeEnd,
    rangeStart,
    seekRelative,
    showSeekGuide,
    slideshowPlaying,
    stepFrame,
    speed,
    subtitleIndex,
    subtitles,
    videos.length,
    volume,
  ]);

  if (error) {
    const unsupported = error.includes("format") || error.includes("codec");
    return (
      <section
        className="player-error-state"
        aria-label={`Unable to play ${video.fileName}`}
      >
        <div className="unsupported-icon" aria-hidden="true">
          <span />
        </div>
        <h1>
          {unsupported
            ? "This video format isn't supported on your computer"
            : "This video could not be played"}
        </h1>
        <p>{video.fileName}</p>
        <p role="alert" className="sr-only">
          {error}
        </p>
        <div className="error-actions">
          <ControlButton
            shortcut="Escape"
            className="back-button"
            onClick={onBack}
            aria-label="Back to results"
          >
            <BackArrowIcon />
            <Label>Back to results</Label>
          </ControlButton>
          {index < playlist.length - 1 || canLoadMore ? (
            <ControlButton
              shortcut="PageDown"
              className="playlist-button"
              aria-label="Skip to next video"
              title="Skip to next video"
              disabled={loadingMore}
              onClick={() =>
                index < playlist.length - 1
                  ? setIndex((current) => current + 1)
                  : void loadMoreAndAdvance()
              }
            >
              <Label>Skip to next</Label>
            </ControlButton>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <section
      className="player-view"
      aria-label={`Player for ${video.fileName}`}
    >
      <div className="player-heading">
        <ControlButton
          shortcut="Escape"
          className="back-button"
          onClick={onBack}
          aria-label="Back to results"
        >
          <BackArrowIcon />
          <Label>Back</Label>
        </ControlButton>
        {/* The name is what a viewer looks for; the folder it came from is
            what tells two identically named files apart. Fullscreen has no
            room for either, which is what the overlay is for. */}
        <div className="player-title">
          <h1 title={prepared?.filePath ?? video.fileName}>{video.fileName}</h1>
          {prepared ? (
            <div className="player-path-row">
              <input
                className="player-file-path"
                title={prepared.filePath}
                value={prepared.filePath}
                readOnly
                onFocus={(event) => event.currentTarget.select()}
                onClick={(event) => event.currentTarget.select()}
                aria-label="File path"
              />
            </div>
          ) : null}
        </div>
        <ControlButton
          shortcut="C"
          className="copy-button"
          aria-label={copyFeedback ? "Copied" : "Copy file path"}
          disabled={!prepared}
          onClick={() => void copyPath()}
        >
          {copyFeedback ? (
            <Label>Copied</Label>
          ) : (
            <>
              <CopyIcon />
              <Label>Copy</Label>
            </>
          )}
        </ControlButton>
        <HelpButton className="player-help-toggle" onClick={onHelp} />
        <ControlButton
          shortcut="Ctrl+N"
          className="player-help-toggle"
          aria-label="New window"
          onClick={onNewWindow}
        >
          <Label>New window</Label>
        </ControlButton>
        <div className="addon-menu-wrap" ref={addonMenuWrap}>
          <ControlButton
            shortcut="Ctrl+Shift+A"
            className="player-help-toggle"
            aria-label="Add-ons"
            aria-expanded={addonOpen}
            disabled={addonLoading || !addonAvailable}
            onClick={() =>
              addonOpen ? closeAddonMenu(false) : setAddonOpen(true)
            }
          >
            <Label>Add-ons</Label>
          </ControlButton>
          {addonOpen ? (
            <div
              className="addon-menu"
              role="menu"
              aria-label="Add-ons"
              ref={addonMenuElement}
              tabIndex={-1}
              onKeyDown={handleAddonMenuKeyDown}
            >
              {addonMenu.actions.map((action, index) => {
                const content = (
                  <>
                    <strong>{action.label}</strong>
                    <span>{action.effects.join(" · ")}</span>
                  </>
                );
                const run = () =>
                  void runSelectedAddon(action.addonId, action.actionId);
                const key = `${action.addonId}:${action.actionId}`;
                // Only the first nine actions have a number key.
                return index < 9 ? (
                  <ControlButton
                    shortcut={String(index + 1)}
                    className="addon-menu-item"
                    role="menuitem"
                    key={key}
                    disabled={addonBusy}
                    onClick={run}
                  >
                    {content}
                  </ControlButton>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    key={key}
                    disabled={addonBusy}
                    onClick={run}
                  >
                    {content}
                  </button>
                );
              })}
              {addonMenu.errors.map((message) => (
                <p role="alert" className="addon-error" key={message}>
                  {message}
                </p>
              ))}
              {addonError ? (
                <p role="alert" className="addon-error">
                  {addonError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
        <ControlButton
          shortcut="Ctrl+Shift+N"
          className="player-help-toggle"
          aria-label="Open folder in new window"
          title="Open this file's folder in a new Toka window"
          onClick={() => void openFolder()}
        >
          <FolderWindowIcon />
        </ControlButton>
        <ControlButton
          shortcut="Ctrl+Shift+P"
          className="player-help-toggle"
          aria-label="Open parent folder in new window"
          title="Open this file's parent folder in a new Toka window"
          onClick={() => void openParentFolder()}
        >
          <FolderWindowIcon />
        </ControlButton>
        <ControlButton
          shortcut="P"
          className="playlist-toggle"
          aria-expanded={drawerOpen}
          title="Toggle playlist"
          onClick={togglePlaylist}
        >
          <Label>Playlist</Label>
          <span className="playlist-count">
            <Label>{String(playlist.length)}</Label>
          </span>
        </ControlButton>
      </div>

      {fullscreenError ? (
        <p role="alert" className="message error">
          {fullscreenError}
        </p>
      ) : null}
      {folderError ? (
        <p role="alert" className="message error">
          {folderError}
        </p>
      ) : null}
      {parentFolderError ? (
        <p role="alert" className="message error">
          {parentFolderError}
        </p>
      ) : null}
      {/* The shell outlives each video: it is the element the browser promotes
          to fullscreen, and unmounting it between playlist items dropped the
          window back out of fullscreen. */}
      {/* The `fullscreen` class carries the same rules as `:fullscreen`, so the
          layout can be driven and measured without asking an engine that may
          refuse the request to grant it. */}
      <div
        ref={playerShell}
        className={`player-shell${isImage ? " image-player" : ""}${fullscreen ? " fullscreen" : ""}${controlsIdle ? " idle" : ""}${cursorHidden ? " cursor-hidden" : ""}`}
        tabIndex={-1}
        onMouseMove={() => {
          if (cursorHidden) setCursorHidden(false);
        }}
      >
        {!prepared ? (
          <p className="message preparing-video">Preparing video…</p>
        ) : isImage ? (
          <img
            src={playbackSource(prepared.filePath)}
            alt={`Playing ${video.fileName}`}
            aria-label={`Playing ${video.fileName}`}
            className="slideshow-image"
            style={{
              transform: `rotate(${rotation}deg)`,
              ...(aspectSides
                ? {
                    aspectRatio: `${aspectSides[0]} / ${aspectSides[1]}`,
                    objectFit: "contain" as const,
                  }
                : {}),
            }}
          />
        ) : native ? (
          <div
            ref={nativeSurface}
            className="native-video"
            aria-label={`Playing ${video.fileName}`}
            onClick={togglePlayback}
          />
        ) : (
          <video
            ref={element}
            src={playbackSource(prepared.filePath)}
            aria-label={`Playing ${video.fileName}`}
            style={{
              transform: `rotate(${rotation}deg)`,
              // `fill` matters as much as the ratio: left on `contain` the
              // picture is letterboxed back into its original shape inside the
              // new box, and nothing appears to have changed.
              ...(aspectSides
                ? {
                    aspectRatio: `${aspectSides[0]} / ${aspectSides[1]}`,
                    objectFit: "fill" as const,
                  }
                : {}),
            }}
            onLoadedMetadata={(event) => {
              const media = event.currentTarget;
              setDuration(Number.isFinite(media.duration) ? media.duration : 0);
              media.playbackRate = speed;
              media.volume = volume / 100;
              // A retag swapped the source under the playing video, and the
              // engine starts the new file at the beginning — so the player
              // puts the viewer back at the saved position. The record
              // outlives this event for a retag that lands while this swap
              // is still loading, which carries it forward; a new video
              // clears it. Whether playback resumes follows the viewer's
              // latest intent, not the state the retag found, which a pause,
              // a resume, or the video's own ending since has overruled.
              const resume = resumeAfterRetag.current;
              if (resume) {
                resumeAfterRetag.current = {
                  time: resume.time,
                  pending: false,
                };
                media.currentTime = resume.time;
              }
              // A seek made while this source was still preparing named a
              // position in an engine that did not exist yet, so the clock it
              // starts from wins and any such target is dropped.
              seekPosition.current = media.currentTime;
              pendingSeek.current = undefined;
              if (pausedByViewer.current) {
                media.pause();
                setPlayingBack(false);
                return;
              }
              play();
            }}
            onClick={togglePlayback}
            onPlay={() => setPlayingBack(true)}
            onPause={() => setPlayingBack(false)}
            onTimeUpdate={(event) => {
              // A swapped source reports its reset clock before its metadata
              // arrives; that zero is the load talking, not the viewer, so
              // it must not overwrite the position being resumed to.
              if (resumeAfterRetag.current?.pending) return;
              reportPlaybackPosition(event.currentTarget.currentTime);
            }}
            onSeeked={(event) => {
              // Same swapped-source guard as the timeupdate above: a seeked
              // report from the reset clock must not overwrite the resume.
              if (resumeAfterRetag.current?.pending) return;
              reportPlaybackPosition(event.currentTarget.currentTime, true);
            }}
            onEnded={(event) =>
              endOfVideo(duration || event.currentTarget.duration || 0)
            }
            onError={() =>
              setError(
                "This video format or codec is not supported on this computer.",
              )
            }
          ></video>
        )}
        {seekOverlay ? (
          native ? (
            <div className="sr-only" role="status" aria-live="polite">
              {seekOverlay.text}
            </div>
          ) : seekOverlay.kind === "seek" ? (
            <div className="seek-feedback" role="status" aria-live="polite">
              {seekOverlay.text}
            </div>
          ) : (
            <div
              className="seek-guide"
              role="region"
              aria-label="Seek shortcut guide"
            >
              <h2>Seek shortcuts</h2>
              <dl>
                <div>
                  <dt>
                    <kbd>← / →</kbd>
                  </dt>
                  <dd>Seek 5 seconds</dd>
                </div>
                <div>
                  <dt>
                    <kbd>Shift + ← / →</kbd>
                  </dt>
                  <dd>Seek 30 seconds</dd>
                </div>
                <div>
                  <dt>
                    <kbd>Alt / Option + ← / →</kbd>
                  </dt>
                  <dd>Seek 5% of the video duration</dd>
                </div>
                <div>
                  <dt>
                    <kbd>, / .</kbd>
                  </dt>
                  <dd>Pause and step one frame</dd>
                </div>
                <div>
                  <dt>
                    <kbd>J</kbd>
                  </dt>
                  <dd>Show this guide</dd>
                </div>
              </dl>
            </div>
          )
        ) : null}
        {fullscreen && showFullscreenInfo ? (
          <div
            ref={fullscreenInfo}
            className="fullscreen-info"
            role="region"
            aria-label="Fullscreen video information"
          >
            <div className="fullscreen-file-path">
              {prepared?.filePath ?? video.fileName}
            </div>
            <div className="fullscreen-time">
              {formatTime(currentTime)} / {formatTime(duration)}
            </div>
          </div>
        ) : null}
        <div
          ref={playerControls}
          className={controlsIdle ? "player-controls idle" : "player-controls"}
          aria-label="Video controls"
          onClick={releaseFocus}
          onMouseEnter={() => {
            pointerOverControls.current = true;
          }}
          onMouseLeave={() => {
            pointerOverControls.current = false;
            controlsLastNear.current = Date.now();
          }}
          onFocus={() => {
            if (fullscreen) {
              controlsLastNear.current = Date.now();
              setControlsRevealed(true);
            }
          }}
        >
          <div className="player-scrubber">
            <input
              className="player-timeline"
              aria-label={isImage ? "Image timeline" : "Video timeline"}
              title={isImage ? "Image timeline" : "Video timeline"}
              type="range"
              min="0"
              max={duration || 0}
              step="0.1"
              value={Math.min(currentTime, duration || 0)}
              // The sliver the bar collapses to in fullscreen paints its own fill:
              // a range input's track and thumb cannot be drawn legibly at six
              // pixels, so the progress is handed to the stylesheet instead.
              style={{ "--progress": `${elapsedShare}%` } as CSSProperties}
              onChange={(event) => {
                const nextTime = Number(event.currentTarget.value);
                if (isImage) {
                  imageElapsed.current = nextTime;
                  seekPosition.current = nextTime;
                  setCurrentTime(nextTime);
                  return;
                }
                seekTo(nextTime);
              }}
            />
            {rangeMarkers.map((marker) => (
              <span
                key={marker.label}
                className="player-range-marker"
                aria-label={marker.label}
                style={{ left: `${marker.share}%` }}
              />
            ))}
          </div>
          <div className="player-transport">
            <ControlButton
              shortcut="PageUp"
              onClick={() => moveVideo(-1)}
              aria-label="Previous video"
            >
              <PreviousIcon />
            </ControlButton>
            <ControlButton
              shortcut={
                isImage
                  ? "ArrowLeft"
                  : "ArrowLeft Shift+ArrowLeft Alt+ArrowLeft"
              }
              onClick={() => (isImage ? moveVideo(-1) : seekRelative(-5))}
              aria-label={
                isImage
                  ? "Previous image"
                  : "Skip back 5 seconds; Shift+Left 30 seconds; Alt+Left 5 percent of duration"
              }
              disabled={isImage ? false : undefined}
            >
              <Label>{isImage ? "←" : "−5s"}</Label>
            </ControlButton>
            {!isImage ? (
              <ControlButton
                shortcut=","
                onClick={() => stepFrame(-1)}
                aria-label="Step backward one frame (approximate in web playback)"
                title="Step backward one frame; approximate in web playback"
              >
                <Label>−1f</Label>
              </ControlButton>
            ) : null}
            {/* Playing and pausing are one action whose meaning follows the
                state, so they are one control rather than two, the way every
                other player draws them. */}
            <ControlButton
              shortcut="Space"
              className="play-button"
              onClick={isImage ? toggleSlideshow : playingBack ? pause : play}
              aria-label={
                isImage
                  ? slideshowPlaying
                    ? "Pause"
                    : "Play"
                  : playingBack
                    ? "Pause"
                    : "Play"
              }
            >
              <span
                className={
                  (isImage ? slideshowPlaying : playingBack)
                    ? "pause-glyph"
                    : "play-glyph"
                }
                aria-hidden="true"
              />
            </ControlButton>
            <ControlButton
              shortcut={
                isImage
                  ? "ArrowRight"
                  : "ArrowRight Shift+ArrowRight Alt+ArrowRight"
              }
              onClick={() => (isImage ? moveVideo(1) : seekRelative(5))}
              aria-label={
                isImage
                  ? "Next image"
                  : "Skip forward 5 seconds; Shift+Right 30 seconds; Alt+Right 5 percent of duration"
              }
            >
              <Label>{isImage ? "→" : "+5s"}</Label>
            </ControlButton>
            {!isImage ? (
              <ControlButton
                shortcut="."
                onClick={() => stepFrame(1)}
                aria-label="Step forward one frame (approximate in web playback)"
                title="Step forward one frame; approximate in web playback"
              >
                <Label>+1f</Label>
              </ControlButton>
            ) : null}
            <ControlButton
              shortcut="PageDown"
              onClick={() => moveVideo(1)}
              aria-label="Next video"
              disabled={loadingMore}
            >
              <NextIcon />
            </ControlButton>
            <span className="time-display control-label">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
            <div className="player-utilities">
              <VideoTags
                video={video}
                shortcut="T"
                onChange={updateVideoTags}
                adding={addingTag}
                onAddingChange={(adding) =>
                  adding ? openTagField() : setAddingTag(false)
                }
                suggestions={topTags}
              />
              <QuickTags
                video={video}
                shortcut="Y"
                topTags={topTags}
                open={pickingQuickTag}
                onOpenChange={(open) =>
                  open ? toggleQuickTags() : setPickingQuickTag(false)
                }
                onToggle={(tag) => void toggleQuickTag(tag)}
                error={quickTagError}
              />
              <FavoritePicker
                video={video}
                shortcut="Shift+F"
                open={pickingFavorite}
                onOpenChange={(open) =>
                  open ? toggleFavoritePicker() : setPickingFavorite(false)
                }
                onChoose={(level) => void chooseFavorite(level)}
                error={favoriteError}
              />
              <FolderTags
                video={video}
                onChange={updateFolderTags}
                adding={addingFolderTag}
                onAddingChange={(adding) =>
                  adding ? openTagField(true) : setAddingFolderTag(false)
                }
              />
              {isImage ? (
                <>
                  <ControlButton
                    shortcut="D"
                    onClick={cycleImageDuration}
                    aria-label={`Image duration: ${formatImageDuration(imageDurationSeconds)}`}
                    title="Change image display duration"
                  >
                    <Label>{`${imageDurationSeconds}s`}</Label>
                  </ControlButton>
                  <ControlButton
                    shortcut="S"
                    onClick={toggleSlideshow}
                    aria-label={
                      slideshowPlaying ? "Pause slideshow" : "Play slideshow"
                    }
                    aria-pressed={slideshowPlaying}
                  >
                    <Label>{slideshowPlaying ? "Pause" : "Play"}</Label>
                  </ControlButton>
                </>
              ) : (
                <ControlButton
                  shortcut="S"
                  onClick={toggleSubtitles}
                  disabled={subtitles.length === 0}
                  aria-label="Subtitles"
                  aria-pressed={subtitleIndex >= 0}
                >
                  <Label>CC</Label>
                </ControlButton>
              )}
              {!isImage && subtitles.length > 1 ? (
                <select
                  aria-label="Subtitle track"
                  title="Subtitle track"
                  value={subtitleIndex}
                  onChange={(event) => {
                    selectSubtitle(Number(event.currentTarget.value));
                    focusPlayerShell();
                  }}
                >
                  <option value={-1}>Off</option>
                  {subtitles.map((option, position) => (
                    <option key={option.label + position} value={position}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : null}
              {!isImage ? (
                <>
                  <ControlButton
                    shortcut="J"
                    onClick={showSeekGuide}
                    aria-label="Show seek shortcut guide"
                  >
                    <Label>Guide</Label>
                  </ControlButton>
                  <ControlButton
                    shortcut="B"
                    onClick={markRangeStart}
                    aria-label={
                      rangeStart === undefined
                        ? "Mark range start"
                        : `Range start: ${formatTime(rangeStart)}`
                    }
                    aria-pressed={rangeStart !== undefined}
                  >
                    <Label>
                      {rangeStart === undefined
                        ? "From"
                        : `From ${formatTime(rangeStart)}`}
                    </Label>
                  </ControlButton>
                  <ControlButton
                    shortcut="E"
                    onClick={markRangeEnd}
                    aria-label={
                      rangeEnd === undefined
                        ? "Mark range end"
                        : `Range end: ${formatTime(rangeEnd)}`
                    }
                    aria-pressed={rangeEnd !== undefined}
                  >
                    <Label>
                      {rangeEnd === undefined
                        ? "To"
                        : `To ${formatTime(rangeEnd)}`}
                    </Label>
                  </ControlButton>
                  <span className="labelled-control">
                    <select
                      aria-label="Playback speed"
                      aria-keyshortcuts="- ="
                      title="Playback speed"
                      value={speed}
                      onChange={(event) => {
                        applySpeed(Number(event.currentTarget.value));
                        focusPlayerShell();
                      }}
                    >
                      {SPEEDS.map((value) => (
                        <option key={value} value={value}>
                          {value}×
                        </option>
                      ))}
                    </select>
                    <KeyHint shortcut="- =" />
                  </span>
                  <ControlButton
                    shortcut="ArrowDown"
                    onClick={() => applyVolume(volume - VOLUME_STEP)}
                    aria-label="Decrease volume"
                  >
                    <SpeakerIcon waves={1} />
                  </ControlButton>
                  <input
                    className="volume-slider"
                    aria-label="Volume"
                    type="range"
                    min="0"
                    max="100"
                    step="5"
                    value={volume}
                    onChange={(event) =>
                      applyVolume(Number(event.currentTarget.value))
                    }
                  />
                  <ControlButton
                    shortcut="ArrowUp"
                    onClick={() => applyVolume(volume + VOLUME_STEP)}
                    aria-label="Increase volume"
                  >
                    <SpeakerIcon waves={2} />
                  </ControlButton>
                  {/* The volumes worth going straight to, each pressed rather
                      than stepped towards, and each lit while the volume is
                      sitting on it. */}
                  {VOLUME_PRESETS.map((preset) => (
                    <ControlButton
                      key={preset.key}
                      shortcut={preset.key}
                      onClick={() => applyVolume(preset.volume)}
                      aria-label={preset.name}
                      aria-pressed={volume === preset.volume}
                    >
                      {preset.label ? (
                        <Label>{preset.label}</Label>
                      ) : (
                        <SpeakerIcon waves={0} />
                      )}
                    </ControlButton>
                  ))}
                </>
              ) : null}
              <ControlButton
                shortcut="["
                onClick={() => rotate(-90)}
                aria-label="Rotate left"
              >
                <RotateLeftIcon />
              </ControlButton>
              <ControlButton
                shortcut="]"
                onClick={() => rotate(90)}
                aria-label="Rotate right"
              >
                <RotateRightIcon />
              </ControlButton>
              {/* Named after the shape it is currently in, the way the loop
                  control is named after its mode, so the control says what it
                  did as well as what it will do next. The shape is written out
                  rather than drawn: an icon can say that the picture has been
                  reshaped, but only the numbers say which of eight shapes it
                  landed on, which is the whole question while cycling. */}
              <ControlButton
                shortcut="A"
                className={
                  aspectSides
                    ? "transport-button aspect-button on"
                    : "transport-button aspect-button"
                }
                onClick={cycleAspect}
                aria-label={`Aspect ratio: ${aspect}`}
              >
                <Label>{aspect}</Label>
              </ControlButton>
              <ControlButton
                shortcut="L"
                className="transport-button loop-button on"
                onClick={cycleLoop}
                aria-label={LOOP_LABELS[loop]}
              >
                <LoopIcon single={loop === "one"} />
              </ControlButton>
              {/* The heading's playlist toggle is out of reach in fullscreen,
                  which is exactly where the drawer has to be summoned, so the
                  overlay carries the control and its shortcut too. */}
              <ControlButton
                shortcut="P"
                onClick={togglePlaylist}
                aria-label="Playlist"
                aria-expanded={drawerOpen}
              >
                <PlaylistIcon />
              </ControlButton>
              <ControlButton
                shortcut="R"
                className="transport-button playlist-button"
                onClick={shufflePlaylist}
                aria-label="Shuffle playlist"
              >
                <Label>Shuffle</Label>
              </ControlButton>
              <ControlButton
                shortcut="F"
                onClick={toggleFullscreen}
                aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              >
                {fullscreen ? <FullscreenExitIcon /> : <FullscreenEnterIcon />}
              </ControlButton>
              {/* Windowed, the heading already names the file and its folder
                  and the transport already shows the clock, so the toggle has
                  nothing left to reveal. */}
              {fullscreen ? (
                <ControlButton
                  shortcut="I"
                  onClick={() => setShowFullscreenInfo((visible) => !visible)}
                  aria-label={
                    showFullscreenInfo
                      ? "Hide fullscreen information"
                      : "Show fullscreen information"
                  }
                  aria-pressed={showFullscreenInfo}
                >
                  <Label>Info</Label>
                </ControlButton>
              ) : null}
              {fullscreen ? (
                <ControlButton
                  shortcut="V"
                  onClick={toggleControlsPinned}
                  aria-label={
                    controlsPinned
                      ? "Auto-hide fullscreen controls"
                      : "Keep fullscreen controls visible"
                  }
                  aria-pressed={controlsPinned}
                >
                  <Label>Controls</Label>
                </ControlButton>
              ) : null}
              <ControlButton
                shortcut="Shift+Delete"
                onClick={() => void removeCurrentVideo()}
                aria-label="Delete video"
              >
                <Label>Delete</Label>
              </ControlButton>
              {deletedVideo ? (
                <ControlButton
                  shortcut="Ctrl+Shift+Delete"
                  onClick={() => void restoreDeletedVideo()}
                  aria-label="Undo delete"
                >
                  <Label>Undo</Label>
                </ControlButton>
              ) : null}
            </div>
          </div>
        </div>
        {drawerOpen ? (
          <aside
            ref={playlistDrawer}
            className="playlist-drawer"
            aria-label="Playlist"
            onMouseEnter={() => {
              pointerOverPlaylist.current = true;
            }}
            onMouseLeave={() => {
              pointerOverPlaylist.current = false;
              // A drawer the keyboard held open goes back to behaving like one
              // the pointer summoned once the pointer has actually visited it,
              // so walking away from it is enough to dismiss it.
              setFullscreenPlaylist((state) =>
                state === "held" ? "peek" : state,
              );
            }}
          >
            <h2>Up next</h2>
            <ol>
              {playlist.map((item, itemIndex) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={itemIndex === index ? "active" : undefined}
                    aria-current={itemIndex === index ? "true" : undefined}
                    title={`Play ${item.fileName}`}
                    onClick={() => selectVideo(itemIndex)}
                  >
                    <span className="playlist-marker" />
                    <span>{item.fileName}</span>
                  </button>
                </li>
              ))}
            </ol>
          </aside>
        ) : null}
      </div>
      <p className="playlist-status" aria-live="polite">
        Playlist {isImage ? "image" : "video"} {index + 1} of {playlist.length}
        {canLoadMore ? "+" : ""}
      </p>
      {loadingMore ? (
        <p className="message" aria-live="polite">
          Loading next video…
        </p>
      ) : null}
    </section>
  );
}

const RESULT_PAGE_CONCURRENCY = 4;

async function loadResultPages(
  query: string,
  firstPage: number,
  lastPage: number,
  fields: SearchFields,
  mediaType: MediaType,
  sort: SearchSort,
  addonSearch?: AddonSearch,
  searchId?: string,
): Promise<VideoResult[][]> {
  const pages = Array.from(
    { length: Math.max(0, lastPage - firstPage + 1) },
    () => [] as VideoResult[],
  );
  let nextPage = 0;
  const loadWorker = async () => {
    while (nextPage < pages.length) {
      const pageIndex = nextPage++;
      const response = await searchVideos(
        query,
        firstPage + pageIndex,
        fields,
        mediaType,
        sort,
        addonSearch,
        searchId,
      );
      pages[pageIndex] = response.results;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(RESULT_PAGE_CONCURRENCY, pages.length) },
      loadWorker,
    ),
  );
  return pages;
}

export default function App() {
  const [showFolderSetup, setShowFolderSetup] = useState(false);
  const [showSearchLogSettings, setShowSearchLogSettings] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [managedIndex, setManagedIndex] = useState<IndexState>();
  const [logSettings, setLogSettings] = useState<SearchLogSettings>({
    verbose: false,
  });
  const [logVerboseDraft, setLogVerboseDraft] = useState(false);
  const [logPathDraft, setLogPathDraft] = useState("");
  const [logError, setLogError] = useState<string>();
  const [logBusy, setLogBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [fields, setFields] = useState<SearchFields>(DEFAULT_SEARCH_FIELDS);
  const [mediaType, setMediaType] = useState<MediaType>(DEFAULT_MEDIA_TYPE);
  const [sort, setSort] = useState<SearchSort>(DEFAULT_SEARCH_SORT);
  const [page, setPage] = useState<SearchPage>();
  const [addonSearch, setAddonSearch] = useState<AddonSearch>();
  // Playback is always a playlist: choosing one result starts the whole page of
  // them, positioned at the one that was chosen.
  const [playing, setPlaying] = useState<{
    videos: VideoResult[];
    startIndex: number;
  }>();
  const [players, setPlayers] = useState<ExternalPlayer[]>([]);
  const [chosenPlayer, setChosenPlayer] = useState<string>();
  const searchField = useRef<HTMLInputElement>(null);
  // `autoFocus` fires once per mount, and this form is mounted for the whole
  // session — the player renders beside it rather than in its place. Claiming
  // the field whenever no video is playing covers the first paint and every
  // return from one alike, so the next thing typed is always a search.
  //
  // Without `preventScroll` this focus scrolls the field into view, and the
  // field sits above everything a viewer coming back to a long list of results
  // had scrolled past — it would drag them to the top of the page again.
  useEffect(() => {
    if (!playing) searchField.current?.focus({ preventScroll: true });
  }, [playing]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [folderError, setFolderError] = useState<string>();
  // Tagging the whole page of results: whether its field is open, what has been
  // typed into it, whether the renames are still running, and what they did.
  const [taggingAll, setTaggingAll] = useState(false);
  const [tagAllDraft, setTagAllDraft] = useState("");
  const [tagAllBusy, setTagAllBusy] = useState(false);
  const [tagAllOutcome, setTagAllOutcome] = useState<string>();
  const tagAllField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (taggingAll) tagAllField.current?.focus();
  }, [taggingAll]);
  const requestNumber = useRef(0);
  // Set once the viewer edits the query or its controls, so a late launch
  // preview does not overwrite what they chose.
  const viewerEdited = useRef(false);
  const previewShown = useRef(false);
  const indexRefreshCheckRevision = useRef<number | undefined>(undefined);
  const [indexRefreshAvailable, setIndexRefreshAvailable] = useState(false);
  // State, not a ref: the results list unmounts for as long as a video plays,
  // so coming back puts a brand new marker on screen. A ref would leave the
  // observer watching the detached original — which can never intersect again —
  // and infinite scroll would quietly stop after the first video. Holding the
  // node in state re-runs the effect for whichever marker is really rendered.
  const [loadMoreMarker, setLoadMoreMarker] = useState<HTMLDivElement | null>(
    null,
  );
  const [thumbnailSize, setThumbnailSize] = useState(THUMBNAIL_SIZE_DEFAULT);
  const increaseThumbnailSize = () =>
    setThumbnailSize((size) =>
      Math.min(THUMBNAIL_SIZE_MAX, size + THUMBNAIL_SIZE_STEP),
    );
  const decreaseThumbnailSize = () =>
    setThumbnailSize((size) =>
      Math.max(THUMBNAIL_SIZE_MIN, size - THUMBNAIL_SIZE_STEP),
    );

  // Playing a video takes the results off screen, so the page is left only as
  // tall as the player and a deep scroll offset has nowhere to survive: coming
  // back rendered the list from the top, however far into it the viewer had got.
  // The offset is read while the list is still on screen and put back once it
  // returns. Every page the viewer had loaded is still in `page`, so the list
  // comes back the same height it went away — and where it cannot, `scrollTo`
  // clamps to whatever is really rendered rather than scrolling past the end.
  const resultsScrollOffset = useRef(0);
  // Only a viewer coming back from a video is put back where they were. A fresh
  // search answers a new question, and belongs at the top of its own results.
  const restoreResultsScroll = useRef(false);
  // Held in state for the same reason as the marker above: the list unmounts
  // while a video plays, so the offset has to be restored on whichever list
  // node is really rendered, in a layout effect that runs before it is painted.
  const [resultsList, setResultsList] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!resultsList || !restoreResultsScroll.current) return;
    restoreResultsScroll.current = false;
    // A list left at the top is already where it belongs.
    if (resultsScrollOffset.current)
      window.scrollTo({ top: resultsScrollOffset.current });
  }, [resultsList]);

  // The query the results on screen answer to, which is not always what the
  // field holds: changing what is searched has to search for that again rather
  // than for whatever has been typed since.
  const searchedQuery = useRef<string | undefined>(undefined);
  // Everything Toka was launched with, while the list on screen is still that
  // launch rather than a search.
  const launchedResults = useRef<VideoResult[] | undefined>(undefined);

  const runSearch = async (
    submittedQuery: string,
    requestedPage: number,
    nextAddonSearch?: AddonSearch,
  ) => {
    const trimmed = submittedQuery.trim();
    if (!trimmed) return;
    searchedQuery.current = trimmed;
    launchedResults.current = undefined;
    setAddonSearch(nextAddonSearch);
    const currentRequest = ++requestNumber.current;
    if (page) indexRefreshCheckRevision.current = managedIndex?.revision;
    setIndexRefreshAvailable(false);
    setLoading(true);
    setError(undefined);
    setPlaying(undefined);
    try {
      const response = await searchVideos(
        trimmed,
        requestedPage,
        fields,
        mediaType,
        sort,
        nextAddonSearch,
      );
      if (currentRequest === requestNumber.current) setPage(response);
    } catch (reason) {
      if (currentRequest === requestNumber.current) {
        setPage(undefined);
        setError(errorMessage(reason));
      }
    } finally {
      if (currentRequest === requestNumber.current) setLoading(false);
    }
  };

  const loadMore = async () => {
    if (!page || loadingMore || page.results.length >= page.totalResults)
      return;
    const loadedPages = page.page;
    if (loadedPages >= page.totalPages) return;
    const generation = requestNumber.current;
    setLoadingMore(true);
    try {
      const next = await searchVideos(
        page.query,
        loadedPages + 1,
        fields,
        mediaType,
        sort,
        addonSearch,
        page.searchId,
      );
      setPage((current) =>
        current &&
        current.query === next.query &&
        current.searchId === page.searchId &&
        current.page === loadedPages
          ? { ...next, results: [...current.results, ...next.results] }
          : current,
      );
    } catch (reason) {
      // A search cleared or replaced meanwhile must not bring an error back.
      if (generation === requestNumber.current) setError(errorMessage(reason));
    } finally {
      setLoadingMore(false);
    }
  };

  const loadMorePlaylist = async (): Promise<VideoResult[]> => {
    if (!page || page.results.length >= page.totalResults) return [];
    const loadedPage = Math.max(1, page.page);
    if (loadedPage >= Math.max(1, page.totalPages || 1)) return [];
    const next = await searchVideos(
      page.query,
      loadedPage + 1,
      fields,
      mediaType,
      sort,
      addonSearch,
      page.searchId,
    );
    setPage((current) =>
      current &&
      current.query === next.query &&
      current.searchId === page.searchId &&
      current.page === loadedPage
        ? { ...next, results: [...current.results, ...next.results] }
        : current,
    );
    return next.results;
  };

  useEffect(() => {
    if (!page || !loadMoreMarker || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "400px" },
    );
    observer.observe(loadMoreMarker);
    return () => observer.disconnect();
  }, [page, loadingMore, loadMoreMarker]);

  // Asked once: which players are installed does not change while Toka runs,
  // and a computer with none should never be offered the control at all.
  useEffect(() => {
    void externalPlayers()
      .then(setPlayers)
      .catch(() => setPlayers([]));
  }, []);

  // Whichever player is picked, or the first Toka found if the viewer has not
  // picked one.
  const activePlayer = chosenPlayer ?? players[0]?.command;

  // Ctrl+W is the window manager's close gesture, but the webview owns the
  // keyboard before the native window does. Handle it at the app boundary so
  // it works from search, folder setup, help, and playback alike.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "w"
      )
        return;
      event.preventDefault();
      void getCurrentWindow()
        .close()
        .catch((reason: unknown) => setError(errorMessage(reason)));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A question mark is valid search text, so the global shortcut yields to
      // an editor just as the player's letter shortcuts do.
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        acceptsTypedText(event.target)
      )
        return;
      if (event.key === "?") {
        event.preventDefault();
        setShowHelp((open) => !open);
      } else if (showHelp && event.key === "Escape") {
        event.preventDefault();
        setShowHelp(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showHelp]);

  // The desktop launcher raises the Toka that is already running rather than
  // starting a second one, so watching two things at once has to be asked for
  // from inside the first.
  const startNewWindow = async () => {
    setError(undefined);
    try {
      await openNewWindow();
      pauseForNewWindow();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };

  const openInPlayer = async () => {
    if (!page || !activePlayer) return;
    setError(undefined);
    try {
      await openInExternalPlayer(
        activePlayer,
        page.results.map((video) => video.id),
      );
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };

  // The last field left on stays on: a search with nothing to match against
  // could only ever answer "no videos", which reads as a broken search rather
  // than as a setting.
  const onlySearchedField = (field: keyof SearchFields) =>
    fields[field] &&
    SEARCH_SCOPES.every(
      (scope) => scope.field === field || !fields[scope.field],
    );

  const toggleField = (field: keyof SearchFields) => {
    if (onlySearchedField(field)) return;
    viewerEdited.current = true;
    setFields((current) => ({ ...current, [field]: !current[field] }));
  };

  // Picking a field starts it at its natural end — A to Z, biggest first,
  // longest first, newest first — and the direction toggle turns it around
  // from there.
  // Picking the field that is already picked changes nothing, so the
  // search below does not run again for it.
  const setSortField = (field: SortField) => {
    setSort((current) => {
      if (current.field === field) return current;
      return {
        field,
        direction: SORT_NATURAL_DIRECTIONS[field] ?? current.direction,
      };
    });
  };

  // Steps through the orders the select lists, for the keyboard: shuffle,
  // name, size, duration, and the three dates, each at its natural end.
  const cycleSortField = () => {
    const current = SORT_FIELDS.findIndex(
      (field) => field.value === sort.field,
    );
    const next = SORT_FIELDS[(current + 1) % SORT_FIELDS.length];
    setSortField(next.value);
  };

  // Shuffling an ordered search returns it to a shuffled search: the whole
  // set is dealt again rather than only the page on screen. An
  // already-shuffled search, or a launched folder that was never searched,
  // just re-deals the page it shows.
  const shuffleResults = () => {
    if (searchedQuery.current && sort.field !== "shuffle") {
      setSortField("shuffle");
      return;
    }
    setPage((current) =>
      current
        ? { ...current, results: shuffleVideos(current.results) }
        : current,
    );
  };

  // Turns the order around: A to Z becomes Z to A, newest first becomes
  // oldest first. Shuffling answers to no direction, so the shortcut and
  // the disabled toggle both leave it alone.
  const toggleSortDirection = () => {
    if (sort.field === "shuffle") return;
    setSort((current) => ({
      ...current,
      direction: current.direction === "asc" ? "desc" : "asc",
    }));
  };

  // Results on screen were found by looking at particular parts of a video, so
  // changing which parts those are asks the question again rather than leaving
  // an answer that no longer matches the controls.
  const searchedFields = useRef(fields);
  useEffect(() => {
    if (searchedFields.current === fields) return;
    searchedFields.current = fields;
    if (searchedQuery.current)
      void runSearch(searchedQuery.current, 1, addonSearch);
  });

  // Results on screen arrived in a particular order, so changing the order
  // asks the question again rather than leaving them unsorted. A launched
  // folder was never searched for, so the choice waits for the next search
  // instead, the way the search fields do.
  const searchedSort = useRef(sort);
  useEffect(() => {
    if (searchedSort.current === sort) return;
    searchedSort.current = sort;
    if (searchedQuery.current)
      void runSearch(searchedQuery.current, 1, addonSearch);
  });
  const searchedMediaType = useRef(mediaType);
  useEffect(() => {
    if (searchedMediaType.current === mediaType) return;
    const previous = searchedMediaType.current;
    searchedMediaType.current = mediaType;
    if (searchedQuery.current) {
      void runSearch(searchedQuery.current, 1, addonSearch);
      return;
    }
    // A launched folder was never searched for, so there is nothing to ask
    // again: the toggle filters the whole folder it came with instead.
    const launched = launchedResults.current;
    if (!launched || !page) return;
    const current = new Map(page.results.map((video) => [video.id, video]));
    // Entries the old filter showed carry whatever was changed on screen —
    // tags, renames — and the rest come back as they were launched.
    const merged = launched.map((video) =>
      matchesMediaType(video, previous)
        ? (current.get(video.id) ?? video)
        : video,
    );
    launchedResults.current = merged;
    const results = merged.filter((video) =>
      matchesMediaType(video, mediaType),
    );
    setPage({
      ...page,
      results,
      totalResults: results.length,
    });
  });

  // Focus starts in the search field and is put back there on the way out of a
  // video, but anything clicked in between — a tile, a tag, a scope switch —
  // takes it away, and a long page of results leaves the field scrolled off the
  // top. This is the way back to it from wherever the keyboard has ended up.
  useEffect(() => {
    if (playing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      if (event.key.toLowerCase() !== "k") return;
      // WebKit reads Ctrl+K in a text field as "delete to end of line".
      event.preventDefault();
      const field = searchField.current;
      if (!field) return;
      // Scrolling to the field is the point here, unlike the focus that
      // follows a video: someone reaching for the search box wants to see it.
      field.focus();
      // Selected rather than merely focused, so the next thing typed asks a
      // new question instead of being appended to the old one.
      field.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // The search field holds the keyboard on this screen, so a bare letter would
  // be typed into it rather than reaching the app; Ctrl is what gets a shortcut
  // through, beside the Ctrl+O that hands a search to another player.
  useEffect(() => {
    if (playing || showFolderSetup || showSearchLogSettings || showHelp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      const scope = SEARCH_SCOPES.find(
        (candidate) => candidate.key.toLowerCase() === event.key.toLowerCase(),
      );
      if (!scope) return;
      event.preventDefault();
      toggleField(scope.field);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    // Ctrl+O is "Add folder" on the setup screen, so it must not also launch
    // a player while another screen is in front of the results.
    if (playing || !activePlayer) return;
    if (showFolderSetup || showSearchLogSettings || showHelp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.toLowerCase() !== "o") return;
      event.preventDefault();
      void openInPlayer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      if (event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      void startNewWindow();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Shift separates these from the Ctrl+P and Ctrl+F that choose what a search
  // looks at: one asks about paths and names, the other opens them to play.
  useEffect(() => {
    if (playing || showFolderSetup || showSearchLogSettings || showHelp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey)
        return;
      if (event.key.toLowerCase() === "p") {
        event.preventDefault();
        void openFolderToPlay();
      } else if (event.key.toLowerCase() === "f") {
        event.preventDefault();
        void openFileToPlay();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Shift is what separates this from the Ctrl+T that chooses whether tags are
  // searched: one asks a question about tags, the other writes them.
  useEffect(() => {
    if (playing || !page?.results.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey)
        return;
      if (event.key.toLowerCase() !== "t") return;
      event.preventDefault();
      setTaggingAll(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Shift is what keeps this apart from the Ctrl+S that picks what the
  // results are sorted by: one chooses the order, the other turns it around.
  useEffect(() => {
    if (playing || showFolderSetup || showSearchLogSettings || showHelp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.metaKey || event.altKey)
        return;
      if (event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      toggleSortDirection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Steps through what the results are sorted by. Bare letters would be
  // typed into the search field instead, so this takes Ctrl like the
  // search scopes do.
  useEffect(() => {
    if (playing || showFolderSetup || showSearchLogSettings || showHelp) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      if (event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      cycleSortField();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Thumbnail size: the grid fills the width with as many minmax columns as fit.
  // Larger thumbs mean fewer per row, smaller mean more. Ctrl with the window's
  // zoom keys also works, so a viewer reaching for the browser's zoom gets this
  // instead while results are showing.
  useEffect(() => {
    if (playing || !page?.results.length) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (acceptsTypedText(event.target)) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        increaseThumbnailSize();
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        decreaseThumbnailSize();
        return;
      }
      // Ctrl and Cmd variants: the key is still + / - / = while the modifier is
      // held, so the handlers above already cover them; no separate branch is
      // needed except to stop the browser's own zoom.
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key === "Add" || event.key === "Subtract")
      ) {
        event.preventDefault();
        if (event.key === "Add") increaseThumbnailSize();
        else decreaseThumbnailSize();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    if (playing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
        return;
      if (event.key === "1") {
        event.preventDefault();
        viewerEdited.current = true;
        setMediaType("videos");
      } else if (event.key === "2") {
        event.preventDefault();
        viewerEdited.current = true;
        setMediaType("images");
      } else if (event.key === "3") {
        event.preventDefault();
        viewerEdited.current = true;
        setMediaType("both");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Every video the search matched, not only the pages scrolled to so far:
  // "tag all" means all of them, however far down the list the viewer has got.
  // Playback stays lazy so a large result set does not have to be materialized
  // before the first video can start.
  const everyResult = async (): Promise<VideoResult[]> => {
    if (!page) return [];
    const totalPages = Math.max(1, page.totalPages || 1);
    const loadedPages = Math.max(1, page.page);
    const needsAdditionalPages =
      page.results.length < page.totalResults && totalPages > loadedPages;
    const pages = needsAdditionalPages
      ? await loadResultPages(
          page.query,
          loadedPages + 1,
          totalPages,
          fields,
          mediaType,
          sort,
          addonSearch,
          page.searchId,
        )
      : [];
    return [page.results, ...pages].flat();
  };

  const playSearchResults = (position: number) => {
    if (!page) return;
    resultsScrollOffset.current = window.scrollY;
    setError(undefined);
    setPlaying({ videos: page.results, startIndex: position });
  };

  // One entry, every result. The videos off the bottom of the list are tagged
  // too, so what comes back matches what the summary above the grid claims was
  // found — and the results on screen carry the new names, because a tag is a
  // rename.
  const tagEveryResult = async () => {
    const entry = tagAllDraft.trim();
    if (!page || !entry) return;
    setTaggingAll(false);
    setTagAllDraft("");
    setTagAllOutcome(undefined);
    setTagAllBusy(true);
    setError(undefined);
    try {
      const videos = await everyResult();
      const update = await addTagsToVideos(
        videos.map((video) => video.id),
        [entry],
      );
      const tagged = new Map(
        update.tagged.map((video) => [video.resultId, video]),
      );
      setPage((current) =>
        current
          ? {
              ...current,
              results: current.results.map((video) => {
                const change = tagged.get(video.id);
                return change
                  ? { ...video, fileName: change.fileName, tags: change.tags }
                  : video;
              }),
            }
          : current,
      );
      setTagAllOutcome(taggingOutcome(update, entry));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setTagAllBusy(false);
    }
  };

  // Media launch intents play at once. Add-on search intents open their exact
  // result list, ready to browse, without inventing a second search path.
  useEffect(() => {
    let cancelled = false;
    // Fill the search field before the search finishes, so the viewer sees at
    // once that the launch worked. A search typed meanwhile wins.
    void launchPreview()
      .then((preview) => {
        if (
          cancelled ||
          !preview ||
          requestNumber.current ||
          viewerEdited.current
        )
          return;
        setQuery(preview.query);
        previewShown.current = true;
        if (preview.addonSearch) {
          setFields(preview.addonSearch.fields);
          setMediaType(preview.addonSearch.mediaType);
        }
      })
      .catch(() => {});
    void Promise.allSettled([
      launchIntent(),
      indexState(),
      loadSearchLogSettings(),
    ]).then(([launchResult, indexResult, logResult]) => {
      if (cancelled) return;
      const launched =
        launchResult.status === "fulfilled" ? launchResult.value : null;
      const launchedPage = launched?.page;
      if (launchResult.status === "rejected")
        setError(errorMessage(launchResult.reason));
      // A missing or broken `ts` helper rejects here: say so on screen
      // instead of leaving an empty window. The 1 s poll below stays
      // silent — a transient failure mid-session must not flash.
      if (indexResult.status === "rejected")
        setError(errorMessage(indexResult.reason));
      if (indexResult.status === "fulfilled") {
        setManagedIndex(indexResult.value);
        if (
          !launchedPage?.results.length &&
          indexResult.value.supported &&
          indexResult.value.folders.length === 0
        )
          setShowFolderSetup(true);
      }
      if (logResult.status === "fulfilled") {
        setLogSettings(logResult.value);
        setLogVerboseDraft(logResult.value.verbose);
        setLogPathDraft(logResult.value.path ?? "");
      }
      // A viewer who got a search in first has asked for something newer than
      // the command line did, and keeps it.
      if (!launchedPage?.results.length || requestNumber.current) {
        // The launch gave nothing to show, so the preview would name a search
        // that never ran: take it back, unless the viewer has taken over.
        if (previewShown.current && !viewerEdited.current) {
          setQuery("");
          setFields(DEFAULT_SEARCH_FIELDS);
          setMediaType(DEFAULT_MEDIA_TYPE);
        }
        return;
      }
      setPage(launchedPage);
      if (launched?.addonSearch) {
        searchedQuery.current = launched.addonSearch.query;
        searchedFields.current = launched.addonSearch.fields;
        searchedMediaType.current = launched.addonSearch.mediaType;
        setQuery(launched.addonSearch.query);
        setFields(launched.addonSearch.fields);
        setMediaType(launched.addonSearch.mediaType);
        setAddonSearch(launched.addonSearch);
        setPlaying(undefined);
      } else if (launchedPage.query.startsWith("path:")) {
        // A folder or file launch is a search for that location: the field
        // shows the query, so asking again finds the same files. Playlists
        // carry an empty query, so this prefix is unambiguous.
        setQuery(launchedPage.query);
        setAddonSearch(undefined);
        searchedQuery.current = launchedPage.query;
        launchedResults.current = undefined;
        const launchedType = mediaTypeOf(launchedPage.results);
        searchedMediaType.current = launchedType;
        setMediaType(launchedType);
        setPlaying({ videos: launchedPage.results, startIndex: 0 });
      } else {
        setQuery("");
        setAddonSearch(undefined);
        launchedResults.current = launchedPage.results;
        const launchedType = mediaTypeOf(launchedPage.results);
        searchedMediaType.current = launchedType;
        setMediaType(launchedType);
        setPlaying({ videos: launchedPage.results, startIndex: 0 });
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Each read starts helper processes and walks the index, so it pauses
  // while a video plays, quickly while folders are
  // being scanned and slowly otherwise, and never two at once. A folder added
  // from the command line is noticed within one idle interval.
  const indexSupported = managedIndex?.supported === true;
  const indexBusy = indexIsActive(managedIndex);
  const indexPollInFlight = useRef(false);
  // Bumped by every folder change, so a poll that started before the change
  // cannot overwrite the newer state with its older answer.
  const indexGeneration = useRef(0);
  const indexPollPaused = useRef(false);
  useEffect(() => {
    if (!indexSupported) return;
    if (playing) {
      indexPollPaused.current = true;
      return;
    }
    const poll = () => {
      if (indexPollInFlight.current) return;
      indexPollInFlight.current = true;
      const generation = indexGeneration.current;
      void indexState()
        .then((next) => {
          if (generation !== indexGeneration.current) return;
          setManagedIndex((current) =>
            JSON.stringify(current) === JSON.stringify(next) ? current : next,
          );
        })
        .catch(() => {})
        .finally(() => {
          indexPollInFlight.current = false;
        });
    };
    // Whatever changed while a video played is read as soon as it ends.
    if (indexPollPaused.current) {
      indexPollPaused.current = false;
      poll();
    }
    const timer = window.setInterval(
      poll,
      indexBusy ? INDEX_POLL_BUSY_MS : INDEX_POLL_IDLE_MS,
    );
    return () => window.clearInterval(timer);
  }, [indexSupported, indexBusy, playing]);

  const managedIndexIsActive = indexIsActive(managedIndex);
  const managedIndexActiveFolderCount =
    managedIndex?.folders.filter(
      (folder) => folder.status === "pending" || folder.status === "indexing",
    ).length ?? 0;

  const managedIndexScanningPath = managedIndex?.folders.find(
    (folder) => folder.status === "indexing" && folder.currentPath,
  )?.currentPath;

  const managedIndexRecentDirectories =
    managedIndex?.folders.find(
      (folder) =>
        folder.status === "indexing" && folder.recentDirectories?.length,
    )?.recentDirectories ?? [];

  const chooseIndexFolder = async () => {
    setFolderError(undefined);
    try {
      const path = await open({ directory: true, multiple: false });
      if (typeof path === "string") {
        indexGeneration.current += 1;
        setManagedIndex(await addIndexFolder(path));
        indexGeneration.current += 1;
      }
    } catch (reason) {
      setFolderError(errorMessage(reason));
    }
  };

  const forgetIndexFolder = async (id: string) => {
    setFolderError(undefined);
    try {
      indexGeneration.current += 1;
      setManagedIndex(await removeIndexFolder(id));
      indexGeneration.current += 1;
    } catch (reason) {
      setFolderError(errorMessage(reason));
    }
  };

  const openSearchLogSettings = () => {
    setLogError(undefined);
    setLogVerboseDraft(logSettings.verbose);
    setLogPathDraft(logSettings.path ?? "");
    setShowSearchLogSettings(true);
  };

  const chooseSearchLogPath = async () => {
    setLogError(undefined);
    try {
      const path = await open({ directory: true, multiple: false });
      if (typeof path === "string") setLogPathDraft(path);
    } catch (reason) {
      setLogError(errorMessage(reason));
    }
  };

  // A folder or file picked from the browser plays at once, the way a launch
  // with it would — and leaves its `path:` query behind, so the results stay
  // a search that can be asked again.
  const playOpenedPage = (opened: SearchPage) => {
    searchedQuery.current = opened.query;
    launchedResults.current = undefined;
    setAddonSearch(undefined);
    // Fresh results start at the top: the old search's scrolled offset must
    // not follow into them when playback ends.
    resultsScrollOffset.current = 0;
    // A search still in flight answers an older question than this one.
    requestNumber.current += 1;
    setIndexRefreshAvailable(false);
    setLoading(false);
    setQuery(opened.query);
    setPage(opened);
    const openedType = mediaTypeOf(opened.results);
    searchedMediaType.current = openedType;
    setMediaType(openedType);
    setPlaying({ videos: opened.results, startIndex: 0 });
  };

  const openFolderToPlay = async () => {
    setError(undefined);
    let ticket = requestNumber.current;
    try {
      const path = await open({ directory: true, multiple: false });
      if (typeof path !== "string") return;
      // Reserved after the dialog: a search typed while the disk is busy
      // answers a newer question than this open.
      ticket = ++requestNumber.current;
      const opened = await openFolder(path);
      if (ticket !== requestNumber.current) return;
      playOpenedPage(opened);
    } catch (reason) {
      if (ticket !== requestNumber.current) return;
      // The ticket already took loading away from any pending search, so a
      // failed open has to release it — otherwise "Searching…" sticks.
      setLoading(false);
      setError(errorMessage(reason));
    }
  };

  const openFileToPlay = async () => {
    setError(undefined);
    let ticket = requestNumber.current;
    try {
      const path = await open({
        multiple: false,
        filters: [MEDIA_FILE_FILTER],
      });
      if (typeof path !== "string") return;
      ticket = ++requestNumber.current;
      const opened = await openFile(path);
      if (ticket !== requestNumber.current) return;
      playOpenedPage(opened);
    } catch (reason) {
      if (ticket !== requestNumber.current) return;
      setLoading(false);
      setError(errorMessage(reason));
    }
  };

  const saveSearchLogSettings = async () => {
    setLogError(undefined);
    setLogBusy(true);
    try {
      const next = await setSearchLogSettings(
        logVerboseDraft,
        logPathDraft.trim() || undefined,
      );
      setLogSettings(next);
      setLogVerboseDraft(next.verbose);
      setLogPathDraft(next.path ?? "");
      setShowSearchLogSettings(false);
    } catch (reason) {
      setLogError(errorMessage(reason));
    } finally {
      setLogBusy(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (playing || showHelp || event.metaKey || event.altKey) return;
      if (showSearchLogSettings) {
        if (!event.ctrlKey && !event.shiftKey && event.key === "Escape") {
          event.preventDefault();
          setShowSearchLogSettings(false);
        } else if (
          event.ctrlKey &&
          event.shiftKey &&
          event.key.toLowerCase() === "l"
        ) {
          event.preventDefault();
          setLogVerboseDraft((verbose) => !verbose);
        } else if (
          event.ctrlKey &&
          event.shiftKey &&
          event.key.toLowerCase() === "o"
        ) {
          event.preventDefault();
          void chooseSearchLogPath();
        } else if (event.ctrlKey && !event.shiftKey && event.key === "Enter") {
          event.preventDefault();
          void saveSearchLogSettings();
        }
        return;
      }
      if (
        showFolderSetup &&
        !event.ctrlKey &&
        !event.shiftKey &&
        event.key === "Escape"
      ) {
        event.preventDefault();
        setShowFolderSetup(false);
      } else if (
        showFolderSetup &&
        event.ctrlKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "o"
      ) {
        event.preventDefault();
        void chooseIndexFolder();
      } else if (
        showFolderSetup &&
        managedIndex?.folders.length &&
        event.ctrlKey &&
        !event.shiftKey &&
        event.key === "Enter"
      ) {
        event.preventDefault();
        setShowFolderSetup(false);
      } else if (
        !showFolderSetup &&
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "l"
      ) {
        event.preventDefault();
        openSearchLogSettings();
      } else if (
        managedIndex?.supported &&
        event.ctrlKey &&
        !event.shiftKey &&
        event.key === ","
      ) {
        event.preventDefault();
        setShowFolderSetup(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    if (
      playing ||
      !page ||
      !managedIndex?.supported ||
      managedIndexIsActive ||
      page.indexRevision === undefined ||
      managedIndex.revision <= page.indexRevision
    ) {
      if (managedIndexIsActive) setIndexRefreshAvailable(false);
      return;
    }
    const revision = managedIndex.revision;
    if (indexRefreshCheckRevision.current === revision) return;
    indexRefreshCheckRevision.current = revision;
    let cancelled = false;
    void searchMatchCount(page.query, fields, mediaType, addonSearch)
      .then((totalResults) => {
        if (!cancelled)
          setIndexRefreshAvailable(totalResults > page.totalResults);
      })
      .catch(() => {
        if (!cancelled) setIndexRefreshAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    addonSearch,
    fields,
    managedIndex?.revision,
    managedIndex?.supported,
    managedIndexIsActive,
    mediaType,
    page,
    playing,
  ]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void runSearch(query, 1);
  };

  const updateTags = (videoId: string, update: TagChange) => {
    setPage((current) =>
      current
        ? {
            ...current,
            results: current.results.map((video) =>
              video.id === videoId ? { ...video, ...update } : video,
            ),
          }
        : current,
    );
  };

  const hasSubmitted =
    loading || Boolean(page) || Boolean(error) || Boolean(playing);

  useEffect(() => {
    if (!indexRefreshAvailable || playing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.ctrlKey ||
        !event.shiftKey ||
        event.metaKey ||
        event.altKey ||
        event.key.toLowerCase() !== "r"
      )
        return;
      event.preventDefault();
      if (page) void runSearch(page.query, 1, addonSearch);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  // The same name on the control and on the field it opens, so a viewer who
  // reached one by keyboard is still in the same place after it opens.
  const tagAllLabel = `Tag all ${page?.totalResults ?? 0} videos`;
  const resultNoun =
    mediaType === "images"
      ? "image"
      : mediaType === "videos"
        ? "video"
        : "result";

  if (showSearchLogSettings && !playing) {
    return (
      <main className="app folder-setup">
        {showHelp ? <HelpPane onClose={() => setShowHelp(false)} /> : null}
        <section aria-label="Search logging settings">
          <h1>Search logging</h1>
          <p>
            The normal search log records each command as JSON. Turn on verbose
            logging when you need one readable file for each search, including
            provider results and the files Toka filtered out.
          </p>
          <ControlButton
            shortcut="Ctrl+Shift+L"
            className="scope-toggle"
            aria-label="Verbose search logging"
            aria-pressed={logVerboseDraft}
            onClick={() => setLogVerboseDraft((verbose) => !verbose)}
          >
            <Label>
              {logVerboseDraft ? "Verbose logging on" : "Verbose logging off"}
            </Label>
          </ControlButton>
          <div className="log-settings-field">
            <label htmlFor="verbose-log-path">Verbose log folder</label>
            <div className="log-settings-path">
              <input
                id="verbose-log-path"
                type="text"
                value={logPathDraft}
                onChange={(event) => setLogPathDraft(event.currentTarget.value)}
                placeholder="Choose a folder"
                aria-describedby="verbose-log-help"
              />
              <ControlButton
                shortcut="Ctrl+Shift+O"
                className="scope-toggle"
                aria-label="Choose verbose log folder"
                onClick={() => void chooseSearchLogPath()}
              >
                <Label>Choose</Label>
              </ControlButton>
            </div>
            <p id="verbose-log-help" className="settings-help">
              Required while verbose logging is on. The folder must already
              exist and be writable.
            </p>
          </div>
          {logError ? (
            <p role="alert" className="message error">
              {logError}
            </p>
          ) : null}
          <div className="folder-actions">
            <ControlButton
              shortcut="Escape"
              className="scope-toggle"
              aria-label="Back to search"
              onClick={() => setShowSearchLogSettings(false)}
            >
              <Label>Back</Label>
            </ControlButton>
            <ControlButton
              shortcut="Ctrl+Enter"
              className="scope-toggle"
              aria-label="Save search logging settings"
              disabled={logBusy}
              onClick={() => void saveSearchLogSettings()}
            >
              <Label>{logBusy ? "Saving…" : "Save"}</Label>
            </ControlButton>
          </div>
          <HelpButton onClick={() => setShowHelp(true)} />
        </section>
      </main>
    );
  }

  if (showFolderSetup && !playing) {
    return (
      <main className="app folder-setup">
        {showHelp ? <HelpPane onClose={() => setShowHelp(false)} /> : null}
        <section aria-label="Search folder setup">
          <h1>Choose where Toka searches</h1>
          <p>
            Add the folders that contain your videos and images. Toka keeps
            their search indexes up to date in the background.
          </p>
          <p>
            Indexing runs as a ts background service, so it continues while Toka
            is closed. Run ts status to see what it is doing; ts uninstall
            removes the service.
          </p>
          <p>
            Files and folders whose names start with a dot are skipped. On
            macOS, folders with the hidden flag are also skipped.
          </p>
          <ControlButton
            shortcut="Ctrl+O"
            className="scope-toggle"
            aria-label="Add folder"
            onClick={() => void chooseIndexFolder()}
          >
            <Label>Add folder</Label>
          </ControlButton>
          {managedIndex?.folders.length ? (
            <ul className="folder-list">
              {managedIndex.folders.map((folder) => (
                <li key={folder.id}>
                  <span className="folder-path">{folder.path}</span>
                  <span className={`folder-status ${folder.status}`}>
                    {folder.status === "pending"
                      ? "Waiting to index"
                      : folder.status === "indexing"
                        ? folder.scannedFiles
                          ? `Indexing… ${folder.scannedFiles} files`
                          : "Indexing…"
                        : folder.status === "ready"
                          ? "Ready"
                          : folder.status === "offline"
                            ? "Drive disconnected"
                            : (folder.message ?? "Indexing failed")}
                  </span>
                  <ControlButton
                    shortcut="Delete"
                    className="scope-toggle"
                    aria-label={`Remove ${folder.path}`}
                    onClick={() => void forgetIndexFolder(folder.id)}
                  >
                    <Label>Remove</Label>
                  </ControlButton>
                </li>
              ))}
            </ul>
          ) : null}
          {folderError ? (
            <p role="alert" className="message error">
              {folderError}
            </p>
          ) : null}
          <div className="folder-actions">
            <ControlButton
              shortcut="Escape"
              className="scope-toggle"
              aria-label="Back to search"
              onClick={() => setShowFolderSetup(false)}
            >
              <Label>Back</Label>
            </ControlButton>
            <ControlButton
              shortcut="Ctrl+Enter"
              className="scope-toggle"
              aria-label="Start searching"
              disabled={!managedIndex?.folders.length}
              onClick={() => setShowFolderSetup(false)}
            >
              <Label>Start searching</Label>
            </ControlButton>
          </div>
          <HelpButton onClick={() => setShowHelp(true)} />
        </section>
      </main>
    );
  }

  if (playing && page) {
    return (
      <main className="app playback-mode">
        {showHelp ? <HelpPane onClose={() => setShowHelp(false)} /> : null}
        {error ? (
          <p role="alert" className="message error">
            {error}
          </p>
        ) : null}
        <Player
          videos={playing.videos}
          startIndex={playing.startIndex}
          hasMore={page.results.length < page.totalResults}
          onLoadMore={loadMorePlaylist}
          onBack={() => {
            restoreResultsScroll.current = true;
            setPlaying(undefined);
          }}
          onHelp={() => setShowHelp(true)}
          onNewWindow={() => void startNewWindow()}
          helpOpen={showHelp}
          onTagsChange={updateTags}
        />
      </main>
    );
  }

  return (
    <main className={hasSubmitted ? "app" : "app initial"}>
      <form role="search" onSubmit={submit} className="search-form">
        <label className="sr-only" htmlFor="video-search">
          Search videos
        </label>
        <div className="search-field">
          <input
            id="video-search"
            type="search"
            value={query}
            onChange={(event) => {
              viewerEdited.current = true;
              setQuery(event.currentTarget.value);
            }}
            placeholder="Search videos…"
            autoComplete="off"
            aria-keyshortcuts={SEARCH_SHORTCUT}
            ref={searchField}
          />
          {/* The field is its own control, so the hint sits in it rather than
              on a button that would do no more than a click on the field
              already does. It still reads its text from the value the
              shortcut is declared with, so the two cannot drift apart. */}
          <KeyHint shortcut={SEARCH_SHORTCUT} />
          {query ? (
            <button
              type="button"
              className="clear-search"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => {
                // Abandon any search in flight and go back to the home screen.
                viewerEdited.current = true;
                requestNumber.current += 1;
                searchedQuery.current = undefined;
                launchedResults.current = undefined;
                setQuery("");
                setLoading(false);
                setError(undefined);
                setPage(undefined);
                setPlaying(undefined);
                setAddonSearch(undefined);
                searchField.current?.focus();
              }}
            >
              ×
            </button>
          ) : (
            <SearchIcon />
          )}
        </div>
        {/* Where a search looks. Any combination will do, so these are three
            independent switches rather than a cycle through the seven states
            they can be in between them. */}
        <div className="search-scope" role="group" aria-label="Search in">
          {SEARCH_SCOPES.map((scope) => (
            <ControlButton
              key={scope.field}
              shortcut={`Ctrl+${scope.key}`}
              className="scope-toggle"
              aria-label={`Search ${scope.name}`}
              aria-pressed={fields[scope.field]}
              disabled={onlySearchedField(scope.field)}
              title={
                onlySearchedField(scope.field)
                  ? `A search has to look somewhere, so ${scope.name} stays on`
                  : `Search ${scope.name}`
              }
              onClick={() => toggleField(scope.field)}
            >
              <Label>{scope.name}</Label>
            </ControlButton>
          ))}
        </div>
        <div className="search-scope" role="group" aria-label="Media type">
          {MEDIA_TYPES.map((media) => (
            <ControlButton
              key={media.value}
              shortcut={media.shortcut}
              className="scope-toggle"
              aria-label={media.label}
              aria-pressed={mediaType === media.value}
              onClick={() => {
                viewerEdited.current = true;
                setMediaType(media.value);
              }}
            >
              <Label>{media.label}</Label>
            </ControlButton>
          ))}
        </div>
        {/* Always here rather than beside the results: a second Toka is worth
            asking for before there is anything to show. */}
        <div className="search-actions">
          {managedIndex?.supported ? (
            <ControlButton
              shortcut="Ctrl+,"
              className="scope-toggle"
              aria-label="Search folders"
              onClick={() => setShowFolderSetup(true)}
            >
              <Label>Search folders</Label>
            </ControlButton>
          ) : null}
          <ControlButton
            shortcut="Ctrl+Shift+L"
            className="scope-toggle"
            aria-label="Search logging"
            onClick={openSearchLogSettings}
          >
            <Label>Search logging</Label>
          </ControlButton>
          <ControlButton
            shortcut="Ctrl+N"
            className="scope-toggle"
            aria-label="New window"
            onClick={() => void startNewWindow()}
          >
            <Label>New window</Label>
          </ControlButton>
          <ControlButton
            shortcut="Ctrl+Shift+P"
            className="scope-toggle"
            aria-label="Open folder"
            onClick={() => void openFolderToPlay()}
          >
            <Label>Open folder</Label>
          </ControlButton>
          <ControlButton
            shortcut="Ctrl+Shift+F"
            className="scope-toggle"
            aria-label="Open file"
            onClick={() => void openFileToPlay()}
          >
            <Label>Open file</Label>
          </ControlButton>
          <HelpButton onClick={() => setShowHelp(true)} />
        </div>
      </form>

      {managedIndex?.supported ? (
        <aside
          className={`index-status ${managedIndexIsActive ? "indexing" : "idle"}`}
          role="status"
          aria-label="Search index status"
          aria-live="polite"
        >
          <span className="index-status-dot" aria-hidden="true" />
          <span className="index-status-copy">
            <strong>
              {managedIndexIsActive
                ? "Indexing search folders…"
                : "Search index idle"}
            </strong>
            {managedIndexRecentDirectories.length ? (
              <ul
                className="index-status-directories"
                aria-label="Recently scanned folders"
              >
                {managedIndexRecentDirectories.map((directory) => (
                  <li key={directory.path}>
                    <span
                      className="index-status-directory-path"
                      title={directory.path}
                    >
                      {directory.path}
                    </span>
                    <span className="index-status-directory-found">
                      {directory.scanning
                        ? "Scanning…"
                        : describeScannedDirectory(directory)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : managedIndexScanningPath ? (
              <span
                className="index-status-path"
                title={managedIndexScanningPath}
              >
                Scanning {managedIndexScanningPath}
              </span>
            ) : null}
            <span>
              {managedIndexIsActive
                ? `${managedIndexActiveFolderCount} folder${
                    managedIndexActiveFolderCount === 1 ? "" : "s"
                  } in progress · `
                : null}
              {managedIndexIsActive && managedIndex?.indexingFiles
                ? `Scanned ${managedIndex.indexingFiles} files · `
                : null}
              Indexed: {managedIndex.indexedVideos ?? 0}{" "}
              {(managedIndex.indexedVideos ?? 0) === 1 ? "video" : "videos"}
              {" · "}
              {managedIndex.indexedImages ?? 0}{" "}
              {(managedIndex.indexedImages ?? 0) === 1 ? "image" : "images"}
            </span>
          </span>
        </aside>
      ) : null}

      {showHelp ? <HelpPane onClose={() => setShowHelp(false)} /> : null}

      {!hasSubmitted ? (
        <section className="build-info" aria-label="Build information">
          <span>Version {buildInfo.version}</span>
          <span>Built {buildInfo.builtAt}</span>
          <span>Git SHA {buildInfo.gitSha}</span>
        </section>
      ) : null}

      {loading ? (
        <p className="message" aria-live="polite">
          Searching…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="message error">
          {error}
        </p>
      ) : null}
      {indexRefreshAvailable && page && !playing ? (
        <aside className="index-refresh" aria-live="polite">
          <span>New files are ready to search.</span>
          <ControlButton
            shortcut="Ctrl+Shift+R"
            className="scope-toggle"
            aria-label="Refresh search results"
            onClick={() => void runSearch(page.query, 1, addonSearch)}
          >
            <Label>Refresh</Label>
          </ControlButton>
        </aside>
      ) : null}
      {!loading && !playing && page ? (
        <section className="results" ref={setResultsList}>
          <div className="results-summary">
            <p>
              {page.totalResults}{" "}
              {page.totalResults === 1 ? resultNoun : `${resultNoun}s`}
            </p>
            {page.results.length > 1 ? (
              <button
                type="button"
                className="playlist-button"
                title="Play all videos"
                onClick={() => playSearchResults(0)}
              >
                <Label>Play all</Label>
              </button>
            ) : null}
            {page.results.length > 1 ? (
              <ControlButton
                shortcut="R"
                className="playlist-button"
                aria-label="Shuffle results"
                onClick={shuffleResults}
              >
                <Label>Shuffle</Label>
              </ControlButton>
            ) : null}
            {/* The order the search asked for. Beside the shuffle it
                replaces for an ordered search: one re-deals the page on
                screen, the other asks the whole search again in an order
                every page keeps. */}
            {page.results.length > 1 ? (
              <span className="labelled-control">
                <select
                  aria-label="Sort results"
                  aria-keyshortcuts={SORT_FIELD_SHORTCUT}
                  title="Sort results"
                  value={sort.field}
                  onChange={(event) =>
                    setSortField(event.currentTarget.value as SortField)
                  }
                >
                  {SORT_FIELDS.map((field) => (
                    <option key={field.value} value={field.value}>
                      {field.label}
                    </option>
                  ))}
                </select>
                {/* A select is its own control rather than a button, so the
                    hint sits beside it the way it sits in the search field,
                    reading from the same value the shortcut is declared
                    with. */}
                <KeyHint shortcut={SORT_FIELD_SHORTCUT} />
                <ControlButton
                  shortcut={SORT_DIRECTION_SHORTCUT}
                  className="playlist-button"
                  aria-label={`Sort direction: ${sort.direction === "asc" ? "ascending" : "descending"}`}
                  disabled={sort.field === "shuffle"}
                  title={
                    sort.field === "shuffle"
                      ? "Shuffling answers to no direction"
                      : undefined
                  }
                  onClick={toggleSortDirection}
                >
                  <Label>{sort.direction === "asc" ? "Asc" : "Desc"}</Label>
                </ControlButton>
              </span>
            ) : null}
            {/* One tag for the whole search, so a folder's worth of videos does
                not have to be tagged a tile at a time. The count is in the name
                rather than only in the summary beside it: this renames every
                video the search matched, including the ones off the bottom of
                the list, and that is worth being unambiguous about. */}
            {page.results.length > 1 ? (
              taggingAll ? (
                <input
                  ref={tagAllField}
                  className="tag-all-field"
                  aria-label={tagAllLabel}
                  value={tagAllDraft}
                  onChange={(event) =>
                    setTagAllDraft(event.currentTarget.value)
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void tagEveryResult();
                    if (event.key === "Escape") setTaggingAll(false);
                  }}
                />
              ) : (
                <ControlButton
                  shortcut="Ctrl+Shift+T"
                  className="playlist-button"
                  aria-label={tagAllLabel}
                  disabled={tagAllBusy}
                  onClick={() => setTaggingAll(true)}
                >
                  <Label>{tagAllBusy ? "Tagging…" : "Tag all"}</Label>
                </ControlButton>
              )
            ) : null}
            {/* Only offered where there is something to offer: a computer with
                no other video player installed gets no control at all. */}
            {players.length ? (
              <span className="labelled-control">
                <select
                  aria-label="Video player"
                  title="Video player"
                  value={activePlayer}
                  onChange={(event) =>
                    setChosenPlayer(event.currentTarget.value)
                  }
                >
                  {players.map((player) => (
                    <option key={player.command} value={player.command}>
                      {player.name}
                    </option>
                  ))}
                </select>
                <ControlButton
                  shortcut="Ctrl+O"
                  className="playlist-button"
                  aria-label="Open in player"
                  onClick={() => void openInPlayer()}
                >
                  <Label>Open in</Label>
                </ControlButton>
              </span>
            ) : null}
            <p>
              {page.results.length} of {page.totalResults} loaded
            </p>
          </div>
          {tagAllOutcome ? (
            <p
              className="message"
              role="status"
              aria-label="Tagging results"
              aria-live="polite"
            >
              {tagAllOutcome}
            </p>
          ) : null}
          <div
            className="thumbnail-controls"
            role="group"
            aria-label="Thumbnail size"
            style={{
              display: "flex",
              gap: "8px",
              justifyContent: "flex-end",
              marginBottom: "12px",
            }}
          >
            <ControlButton
              shortcut="-"
              className="scope-toggle"
              aria-label="Smaller thumbnails"
              onClick={decreaseThumbnailSize}
              disabled={thumbnailSize <= THUMBNAIL_SIZE_MIN}
            >
              <ThumbnailSizeIcon larger={false} />
            </ControlButton>
            <ControlButton
              shortcut="+"
              className="scope-toggle"
              aria-label="Larger thumbnails"
              onClick={increaseThumbnailSize}
              disabled={thumbnailSize >= THUMBNAIL_SIZE_MAX}
            >
              <ThumbnailSizeIcon larger />
            </ControlButton>
          </div>
          {page.results.length ? (
            <ul
              className="video-grid"
              aria-label="Video results"
              style={
                {
                  "--thumbnail-size": `${thumbnailSize}px`,
                } as CSSProperties
              }
            >
              {page.results.map((video, position) => (
                <li key={video.id} className="video-result-row">
                  <VideoTile
                    video={video}
                    onPlay={() => void playSearchResults(position)}
                  />
                  <VideoTags
                    video={video}
                    onChange={(update) => updateTags(video.id, update)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="message">No matching videos found.</p>
          )}
          {page.results.length < page.totalResults ? (
            <div
              ref={setLoadMoreMarker}
              className="load-more-marker"
              aria-live="polite"
            >
              {loadingMore ? "Loading more videos…" : "Scroll for more videos"}
            </div>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}
