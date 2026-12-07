import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  externalPlayers,
  indexState,
  launchIntent,
  launchPreview,
  matchingAddonActions,
  searchLogSettings,
} from "./api";
import App, {
  playbackSource,
  shuffleVideos,
  THUMBNAIL_SIZE_DEFAULT,
  THUMBNAIL_SIZE_MAX,
  THUMBNAIL_SIZE_MIN,
  THUMBNAIL_SIZE_STEP,
} from "./App";
import "./styles.css";

const SEARCH_DATE_HELP_DESCRIPTION =
  'Limit terms by field, size, length, or date: created:today, modified:yesterday, ranges like modified:2026-01-01..2026-12-31, or quoted windows like created:">= 1 day ago"';

const windowApiMock = vi.hoisted(() => ({
  close: vi.fn(),
  isFullscreen: vi.fn(),
  setFullscreen: vi.fn(),
}));
const nativeVideoClickListeners = vi.hoisted(() => ({
  handlers: [] as Array<() => void>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path: string) => `asset://${path}`),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowApiMock,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: () => void) => {
    if (event === "native-video-click")
      nativeVideoClickListeners.handlers.push(handler);
    return Promise.resolve(() => {});
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

// Asked for once at startup each, on a screen most of these tests never reach.
// Left on the real `invoke` they would take the first queued responses out of
// every test's mock, so these calls are stubbed at the module seam instead;
// `openInExternalPlayer` stays real, so what Toka sends the backend is still
// asserted through `invoke`.
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  externalPlayers: vi.fn(() => Promise.resolve([])),
  indexState: vi.fn(() =>
    Promise.resolve({ supported: false, revision: 0, folders: [] }),
  ),
  launchIntent: vi.fn(() => Promise.resolve(null)),
  launchPreview: vi.fn(() => Promise.resolve(null)),
  matchingAddonActions: vi.fn(() =>
    Promise.resolve({ actions: [], errors: [] }),
  ),
  searchLogSettings: vi.fn(() =>
    Promise.resolve({ verbose: false, path: undefined }),
  ),
}));

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);
const externalPlayersMock = vi.mocked(externalPlayers);
const indexStateMock = vi.mocked(indexState);
const launchIntentMock = vi.mocked(launchIntent);
const launchPreviewMock = vi.mocked(launchPreview);
const matchingAddonActionsMock = vi.mocked(matchingAddonActions);
const searchLogSettingsMock = vi.mocked(searchLogSettings);
const convertFileSrcMock = vi.mocked(convertFileSrc);
const openMock = vi.mocked(open);
const randomMock = vi.spyOn(Math, "random");

test("shuffles without mutating the original video list", () => {
  const videos = [1, 2, 3].map((id) => ({
    id: String(id),
    fileName: `${id}.mp4`,
    extension: "mp4",
  }));
  randomMock.mockReturnValueOnce(0).mockReturnValueOnce(0);
  expect(shuffleVideos(videos).map((video) => video.id)).toEqual([
    "2",
    "3",
    "1",
  ]);
  expect(videos.map((video) => video.id)).toEqual(["1", "2", "3"]);
});

test("shows build provenance on the initial home screen", () => {
  render(<App />);

  expect(
    screen.getByRole("region", { name: "Build information" }),
  ).toHaveTextContent("Version 0.1.0");
  expect(
    screen.getByRole("region", { name: "Build information" }),
  ).toHaveTextContent("Built");
  expect(
    screen.getByRole("region", { name: "Build information" }),
  ).toHaveTextContent("Git SHA");
});

beforeEach(() => {
  invokeMock.mockReset();
  externalPlayersMock.mockReset().mockResolvedValue([]);
  indexStateMock
    .mockReset()
    .mockResolvedValue({ supported: false, revision: 0, folders: [] });
  launchIntentMock.mockReset().mockResolvedValue(null);
  launchPreviewMock.mockReset().mockResolvedValue(null);
  matchingAddonActionsMock
    .mockReset()
    .mockResolvedValue({ actions: [], errors: [] });
  searchLogSettingsMock
    .mockReset()
    .mockResolvedValue({ verbose: false, path: undefined });
  convertFileSrcMock.mockClear();
  openMock.mockReset();
  randomMock.mockReset().mockReturnValue(0.999999);
  windowApiMock.isFullscreen.mockReset();
  windowApiMock.setFullscreen.mockReset();
  windowApiMock.close.mockReset();
  listenMock.mockClear();
  nativeVideoClickListeners.handlers.length = 0;
  windowApiMock.isFullscreen.mockResolvedValue(false);
  windowApiMock.setFullscreen.mockResolvedValue(undefined);
  windowApiMock.close.mockResolvedValue(undefined);
});

test("closes the Toka window from Ctrl+W", () => {
  render(<App />);

  fireEvent.keyDown(screen.getByRole("searchbox"), {
    key: "w",
    ctrlKey: true,
  });

  expect(windowApiMock.close).toHaveBeenCalledTimes(1);
});

test("opens the keyboard shortcuts help from its button and question-mark shortcut", async () => {
  const user = userEvent.setup();
  render(<App />);

  const helpButton = screen.getByRole("button", {
    name: "Keyboard shortcuts",
  });
  expect(helpButton).toHaveAttribute("aria-keyshortcuts", "?");
  expect(helpButton.querySelector(".key-hint")).toHaveTextContent("?");

  await user.click(helpButton);

  const help = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
  expect(help).toHaveTextContent("Search tags");
  expect(help).toHaveTextContent(
    "Combine terms and group them with parentheses",
  );
  expect(help).toHaveTextContent(SEARCH_DATE_HELP_DESCRIPTION);
  expect(help).toHaveTextContent("Return to search");
  expect(help).toHaveTextContent("Ctrl+W");
  expect(help).toHaveTextContent("Space");
  expect(help).toHaveTextContent("Seek 5 seconds; move between images");
  expect(help).toHaveTextContent("Seek 30 seconds backward or forward");
  expect(help).toHaveTextContent("5% of the video duration (Option on macOS)");
  expect(help).toHaveTextContent("step one frame backward or forward");
  expect(help).toHaveTextContent("Show the seek shortcut guide");
  expect(help).toHaveTextContent("Enter or leave fullscreen");
  expect(help).toHaveTextContent("Keep fullscreen controls visible");
  expect(help).toHaveTextContent("Change image display duration");
  expect(help).toHaveTextContent("Mark the start and end of a range to play");
  expect(help).toHaveTextContent("Ctrl+Shift+T");
  expect(help).toHaveTextContent("Ctrl+Shift+A");
  expect(help).toHaveTextContent("Open actions from add-ons");
  expect(help).toHaveTextContent(
    "the ts background service keeps them indexed",
  );
  expect(
    screen.getByRole("button", { name: "Close keyboard shortcuts" }),
  ).toHaveAttribute("aria-keyshortcuts", "Escape");
  expect(help).toHaveTextContent("Ctrl+Shift+L");
  expect(help).toHaveTextContent("Change what results are sorted by");
  expect(help).toHaveTextContent("Toggle ascending or descending sort");
  expect(help).toHaveTextContent("Open a folder to play");
  expect(help).toHaveTextContent("Open one video or image to play");

  await user.keyboard("{Escape}");
  expect(
    screen.queryByRole("dialog", { name: "Keyboard shortcuts" }),
  ).not.toBeInTheDocument();

  fireEvent.keyDown(window, { key: "?", shiftKey: true });
  expect(
    screen.getByRole("dialog", { name: "Keyboard shortcuts" }),
  ).toBeVisible();
});

test("opens and saves verbose search logging from its discoverable shortcuts", async () => {
  const user = userEvent.setup();
  openMock.mockResolvedValue("/Logs");
  render(<App />);
  await waitFor(() => expect(searchLogSettingsMock).toHaveBeenCalled());

  const openButton = screen.getByRole("button", { name: "Search logging" });
  expect(openButton).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+L");
  expect(openButton.querySelector(".key-hint")).toHaveTextContent(
    "Ctrl+Shift+L",
  );

  fireEvent.keyDown(window, { key: "l", ctrlKey: true, shiftKey: true });
  expect(
    await screen.findByRole("heading", { name: "Search logging" }),
  ).toBeVisible();

  const toggle = screen.getByRole("button", {
    name: "Verbose search logging",
  });
  expect(toggle).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+L");
  await user.click(toggle);
  fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
  await waitFor(() =>
    expect(openMock).toHaveBeenCalledWith({ directory: true, multiple: false }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText("Verbose log folder")).toHaveValue("/Logs"),
  );

  invokeMock.mockResolvedValue({ verbose: true, path: "/Logs" });
  fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_search_log_settings", {
      verbose: true,
      path: "/Logs",
    }),
  );
  expect(
    await screen.findByRole("button", { name: "Search logging" }),
  ).toBeVisible();
});

test("opens help over the player without letting Escape leave playback", async () => {
  launchIntentMock.mockResolvedValue({
    page: {
      query: "summer.m3u8",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "summer.mp4", extension: "mp4" }],
    },
  });
  invokeMock.mockResolvedValue({ filePath: "/Videos/summer.mp4" });

  render(<App />);

  expect(await screen.findByLabelText("Playing summer.mp4")).toBeVisible();
  fireEvent.keyDown(window, { key: "?", shiftKey: true });
  expect(
    screen.getByRole("dialog", { name: "Keyboard shortcuts" }),
  ).toBeVisible();

  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByLabelText("Playing summer.mp4")).toBeVisible();
});

const idleIndex = {
  supported: true,
  revision: 1,
  indexedVideos: 1,
  indexedImages: 0,
  folders: [{ id: "videos", path: "/Videos", status: "ready" as const }],
};

test("polls an idle index slowly and an indexing one quickly", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    indexStateMock.mockResolvedValue(idleIndex);
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const before = indexStateMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(indexStateMock.mock.calls.length).toBe(before);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(indexStateMock.mock.calls.length).toBe(before + 1);

    indexStateMock.mockResolvedValue({
      ...idleIndex,
      folders: [{ id: "videos", path: "/Videos", status: "indexing" as const }],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    const indexing = indexStateMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(indexStateMock.mock.calls.length).toBeGreaterThanOrEqual(
      indexing + 3,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("does not start an index poll while the last one is still pending", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    indexStateMock.mockResolvedValueOnce({
      ...idleIndex,
      folders: [{ id: "videos", path: "/Videos", status: "indexing" as const }],
    });
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    indexStateMock.mockReset().mockReturnValue(new Promise(() => {}));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexStateMock).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("does not poll the index while a video plays", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    indexStateMock.mockResolvedValue({
      ...idleIndex,
      folders: [{ id: "videos", path: "/Videos", status: "indexing" as const }],
    });
    launchIntentMock.mockResolvedValue({
      page: {
        query: "summer.m3u8",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "summer.mp4", extension: "mp4" }],
      },
    });
    invokeMock.mockResolvedValue({ filePath: "/Videos/summer.mp4" });
    render(<App />);
    expect(await screen.findByLabelText("Playing summer.mp4")).toBeVisible();
    const before = indexStateMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(indexStateMock.mock.calls.length).toBe(before);
  } finally {
    vi.useRealTimers();
  }
});

test("opens folder setup on first launch when search folders are supported", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 0,
    folders: [],
  });

  render(<App />);

  expect(
    await screen.findByRole("heading", { name: "Choose where Toka searches" }),
  ).toBeVisible();
  const addFolder = screen.getByRole("button", { name: "Add folder" });
  expect(addFolder).toHaveAttribute("aria-keyshortcuts", "Ctrl+O");
  expect(addFolder.querySelector(".key-hint")).toHaveTextContent("Ctrl+O");
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(screen.getByText(/ts uninstall removes the service/)).toBeVisible();
});

test("says on screen when the index state cannot be read at startup", async () => {
  indexStateMock.mockRejectedValue(
    new Error("Toka could not find the `ts` search helper."),
  );

  render(<App />);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Toka could not find the `ts` search helper.",
  );
});

test("keeps a failed startup index check visible during launched playback", async () => {
  launchIntentMock.mockResolvedValue({
    page: {
      query: "summer.m3u8",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "summer.mp4", extension: "mp4" }],
    },
  });
  indexStateMock.mockRejectedValue(
    new Error("Toka could not find the `ts` search helper."),
  );
  invokeMock.mockResolvedValue({ filePath: "/Videos/summer.mp4" });

  render(<App />);

  // Playback starts despite the broken index, and the failure stays
  // visible instead of hiding behind the player.
  expect(await screen.findByLabelText("Playing summer.mp4")).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Toka could not find the `ts` search helper.",
  );
});

test("adds a search folder and makes the setup completable", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 0,
    folders: [],
  });
  openMock.mockResolvedValue("/Media/Videos");
  invokeMock.mockResolvedValue({
    supported: true,
    revision: 0,
    folders: [{ id: "videos", path: "/Media/Videos", status: "pending" }],
  });
  render(<App />);

  await screen.findByRole("button", { name: "Add folder" });
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.keyDown(window, { key: "o", ctrlKey: true });

  await waitFor(() =>
    expect(openMock).toHaveBeenCalledWith({ directory: true, multiple: false }),
  );
  expect(invokeMock).toHaveBeenCalledWith("add_index_folder", {
    path: "/Media/Videos",
  });
  expect(await screen.findByText("/Media/Videos")).toBeVisible();
  expect(screen.getByText("Waiting to index")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Start searching" }),
  ).toHaveAttribute("aria-keyshortcuts", "Ctrl+Enter");
  fireEvent.keyDown(window, { key: "Enter", ctrlKey: true });
  expect(screen.getByRole("searchbox")).toBeVisible();
});

test("reopens configured search folders from Ctrl+,", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 1,
    folders: [{ id: "videos", path: "/Videos", status: "ready" }],
  });
  render(<App />);
  const searchFolders = await screen.findByRole("button", {
    name: "Search folders",
  });
  expect(searchFolders).toHaveAttribute("aria-keyshortcuts", "Ctrl+,");
  expect(searchFolders.querySelector(".key-hint")).toHaveTextContent("Ctrl+,");

  fireEvent.keyDown(window, { key: ",", ctrlKey: true });

  expect(
    await screen.findByRole("heading", { name: "Choose where Toka searches" }),
  ).toBeVisible();
  expect(
    screen.getByText(
      /Files and folders whose names start with a dot are skipped/,
    ),
  ).toBeVisible();
});

test("leaves configured search folder setup with Escape", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 1,
    folders: [{ id: "videos", path: "/Videos", status: "ready" }],
  });
  render(<App />);

  await screen.findByRole("button", { name: "Search folders" });
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  const back = await screen.findByRole("button", {
    name: "Back to search",
  });
  expect(back).toHaveAttribute("aria-keyshortcuts", "Escape");
  expect(back.querySelector(".key-hint")).toHaveTextContent("Esc");

  fireEvent.keyDown(window, { key: "Escape" });

  expect(await screen.findByRole("searchbox")).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: "Choose where Toka searches" }),
  ).not.toBeInTheDocument();
});

test("fills the search field from the launch before its results arrive", async () => {
  launchPreviewMock.mockResolvedValue({ query: "@sometiktoker" });
  launchIntentMock.mockReturnValue(new Promise(() => {}));

  render(<App />);

  expect(await screen.findByDisplayValue("@sometiktoker")).toBeVisible();
});

test("a late launch preview does not overwrite what the viewer typed", async () => {
  let resolvePreview: (value: { query: string }) => void = () => {};
  launchPreviewMock.mockReturnValue(
    new Promise((resolve) => {
      resolvePreview = resolve;
    }),
  );
  launchIntentMock.mockReturnValue(new Promise(() => {}));
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "mine");
  await user.clear(screen.getByRole("searchbox"));
  resolvePreview({ query: "@sometiktoker" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(screen.getByRole("searchbox")).toHaveValue("");
});

test("takes the launch preview back when the launch finds nothing", async () => {
  launchPreviewMock.mockResolvedValue({ query: "path:/empty" });
  launchIntentMock.mockImplementation(
    () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              page: {
                query: "path:/empty",
                page: 1,
                pageSize: 24,
                totalResults: 0,
                totalPages: 0,
                results: [],
              },
            }),
          50,
        ),
      ),
  );
  render(<App />);

  expect(await screen.findByDisplayValue("path:/empty")).toBeVisible();
  await waitFor(() => expect(screen.getByRole("searchbox")).toHaveValue(""));
});

test("a failed new window leaves playback running", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    if (command === "open_folder_in_new_window")
      return Promise.reject({ kind: "NewWindow", message: "no" });
    return Promise.resolve({ filePath: "/Videos/clip.mp4" });
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  fireEvent.loadedMetadata(await screen.findByLabelText("Playing clip.mp4"));
  await screen.findByRole("button", { name: "Pause" });

  fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_folder_in_new_window", {
      resultId: "video-1",
    }),
  );
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
});

test("pauses the playing video when Ctrl+Shift+N opens a new window", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = (await screen.findByLabelText(
    "Playing clip.mp4",
  )) as HTMLVideoElement;
  fireEvent.loadedMetadata(video);
  await screen.findByRole("button", { name: "Pause" });

  fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });

  expect(await screen.findByRole("button", { name: "Play" })).toBeVisible();
});

test("opens an add-on launch as an exact search result list", async () => {
  const addonSearch = {
    query: "@sometiktoker",
    fields: { tags: false, fileName: true, path: false },
    mediaType: "videos" as const,
    addonId: "tiktok",
    capture: "handle",
    value: "@sometiktoker",
  };
  const page = {
    query: "@sometiktoker",
    page: 1,
    pageSize: 24 as const,
    totalResults: 2,
    totalPages: 1,
    results: [
      {
        id: "video-1",
        fileName: "2026-10-10_@sometiktoker_18938383490812348343.mp4",
        extension: "mp4",
      },
      {
        id: "video-2",
        fileName: "2026-10-11_@sometiktoker_18938383490812348344.mp4",
        extension: "mp4",
      },
    ],
  };
  launchIntentMock.mockResolvedValue({ page, addonSearch });
  invokeMock.mockImplementation((command: string) =>
    command === "search_videos" ? Promise.resolve(page) : Promise.resolve(),
  );
  const user = userEvent.setup();

  render(<App />);

  expect(await screen.findByDisplayValue("@sometiktoker")).toBeVisible();
  expect(
    screen.getByRole("button", {
      name: "Play 2026-10-10_@sometiktoker_18938383490812348343.mp4",
    }),
  ).toBeVisible();
  expect(screen.queryByLabelText(/^Playing /)).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Search filename" }),
  ).toHaveAttribute("aria-pressed", "true");
  const tags = screen.getByRole("button", { name: "Search tags" });
  expect(tags).toHaveAttribute("aria-pressed", "false");

  await user.click(tags);

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("search_videos", {
      request: {
        query: "@sometiktoker",
        page: 1,
        pageSize: 24,
        fields: { tags: true, fileName: true, path: false },
        mediaType: "videos",
        sort: { field: "shuffle", direction: "desc" },
      },
      addonSearch,
    }),
  );
});

test("shows a launched folder as its path query", async () => {
  const page = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  launchIntentMock.mockResolvedValue({ page });
  invokeMock.mockResolvedValue({ filePath: "/Videos/shoots/clip.mp4" });
  const user = userEvent.setup();

  render(<App />);

  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));

  expect(await screen.findByDisplayValue("path:/Videos/shoots")).toBeVisible();
});

test("opens a folder from the file browser and plays it", async () => {
  const page = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots");
  invokeMock.mockImplementation((command: string) =>
    command === "open_folder"
      ? Promise.resolve(page)
      : Promise.resolve({ filePath: "/Videos/shoots/clip.mp4" }),
  );
  const user = userEvent.setup();

  render(<App />);

  const openFolder = await screen.findByRole("button", { name: "Open folder" });
  expect(openFolder).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+P");
  expect(openFolder.querySelector(".key-hint")).toHaveTextContent(
    "Ctrl+Shift+P",
  );
  await user.click(openFolder);

  await waitFor(() =>
    expect(openMock).toHaveBeenCalledWith({ directory: true, multiple: false }),
  );
  expect(invokeMock).toHaveBeenCalledWith("open_folder", {
    path: "/Videos/shoots",
  });
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(await screen.findByDisplayValue("path:/Videos/shoots")).toBeVisible();
});

test("opens a folder with Ctrl+Shift+P", async () => {
  const page = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots");
  invokeMock.mockImplementation((command: string) =>
    command === "open_folder"
      ? Promise.resolve(page)
      : Promise.resolve({ filePath: "/Videos/shoots/clip.mp4" }),
  );

  render(<App />);

  await screen.findByRole("button", { name: "Open folder" });
  fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });

  await waitFor(() => expect(openMock).toHaveBeenCalled());
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
});

test("opens one file from the file browser and plays it", async () => {
  const page = {
    query: "path:/Videos/shoots/clip.mp4",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots/clip.mp4");
  invokeMock.mockImplementation((command: string) =>
    command === "open_file"
      ? Promise.resolve(page)
      : Promise.resolve({ filePath: "/Videos/shoots/clip.mp4" }),
  );
  const user = userEvent.setup();

  render(<App />);

  const openFile = await screen.findByRole("button", { name: "Open file" });
  expect(openFile).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+F");
  expect(openFile.querySelector(".key-hint")).toHaveTextContent("Ctrl+Shift+F");
  await user.click(openFile);

  await waitFor(() => expect(openMock).toHaveBeenCalled());
  const options = openMock.mock.calls[0][0] as {
    directory?: boolean;
    filters: { extensions: string[] }[];
  };
  expect(options.directory).not.toBe(true);
  expect(options.filters[0].extensions).toEqual(
    expect.arrayContaining(["mp4", "mkv", "jpg"]),
  );
  expect(invokeMock).toHaveBeenCalledWith("open_file", {
    path: "/Videos/shoots/clip.mp4",
  });
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(
    await screen.findByDisplayValue("path:/Videos/shoots/clip.mp4"),
  ).toBeVisible();
});

test("opens one file with Ctrl+Shift+F", async () => {
  const page = {
    query: "path:/Videos/shoots/clip.mp4",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots/clip.mp4");
  invokeMock.mockImplementation((command: string) =>
    command === "open_file"
      ? Promise.resolve(page)
      : Promise.resolve({ filePath: "/Videos/shoots/clip.mp4" }),
  );

  render(<App />);

  await screen.findByRole("button", { name: "Open file" });
  fireEvent.keyDown(window, { key: "F", ctrlKey: true, shiftKey: true });

  await waitFor(() => expect(openMock).toHaveBeenCalled());
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
});

test("stays on search when the open dialog is cancelled", async () => {
  openMock.mockResolvedValue(null);
  const user = userEvent.setup();

  render(<App />);

  await user.click(await screen.findByRole("button", { name: "Open folder" }));

  await waitFor(() => expect(openMock).toHaveBeenCalled());
  expect(invokeMock).not.toHaveBeenCalledWith("open_folder", expect.anything());
  expect(screen.queryByLabelText(/^Playing /)).not.toBeInTheDocument();
  expect(screen.getByRole("searchbox")).toHaveValue("");
});

test("says on screen when a picked folder cannot be played", async () => {
  openMock.mockResolvedValue("/Videos/empty");
  invokeMock.mockRejectedValue(
    new Error("empty contains no videos or images Toka can play."),
  );
  const user = userEvent.setup();

  render(<App />);

  await user.click(await screen.findByRole("button", { name: "Open folder" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "no videos or images",
  );
  expect(screen.queryByLabelText(/^Playing /)).not.toBeInTheDocument();
});

test("an opened folder of images starts on the images toggle", async () => {
  const page = {
    query: "path:/Photos/trip",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "photo-1", fileName: "beach.jpg", extension: "jpg" }],
  };
  openMock.mockResolvedValue("/Photos/trip");
  invokeMock.mockImplementation((command: string) =>
    command === "open_folder"
      ? Promise.resolve(page)
      : Promise.resolve({ filePath: "/Photos/trip/beach.jpg" }),
  );
  const user = userEvent.setup();

  render(<App />);

  await user.click(await screen.findByRole("button", { name: "Open folder" }));
  expect(await screen.findByLabelText("Playing beach.jpg")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));

  await screen.findByDisplayValue("path:/Photos/trip");
  expect(screen.getByRole("button", { name: "Images" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("opening a folder drops the previous add-on filter", async () => {
  const addonSearch = {
    query: "@sometiktoker",
    fields: { tags: false, fileName: true, path: false },
    mediaType: "videos" as const,
    addonId: "tiktok",
    capture: "handle",
    value: "@sometiktoker",
  };
  const launched = {
    query: "@sometiktoker",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-9", fileName: "clip [home].mp4", extension: "mp4" }],
  };
  const opened = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  launchIntentMock.mockResolvedValue({ page: launched, addonSearch });
  openMock.mockResolvedValue("/Videos/shoots");
  invokeMock.mockImplementation((command: string) => {
    if (command === "open_folder" || command === "search_videos")
      return Promise.resolve(opened);
    return Promise.resolve({ filePath: "/Videos/shoots/clip.mp4" });
  });
  const user = userEvent.setup();

  render(<App />);

  expect(await screen.findByDisplayValue("@sometiktoker")).toBeVisible();
  await user.click(await screen.findByRole("button", { name: "Open folder" }));
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  await screen.findByDisplayValue("path:/Videos/shoots");

  await user.click(screen.getByRole("button", { name: "Search tags" }));

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("search_videos", {
      request: {
        query: "path:/Videos/shoots",
        page: 1,
        pageSize: 24,
        fields: { tags: true, fileName: true, path: false },
        mediaType: "videos",
        sort: { field: "shuffle", direction: "desc" },
      },
    }),
  );
});

test("a slow open does not supersede a newer search", async () => {
  const opened = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  };
  const searched = {
    query: "other",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-2", fileName: "other.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots");
  let resolveOpen!: (page: typeof opened) => void;
  const openPending = new Promise<typeof opened>((resolve) => {
    resolveOpen = resolve;
  });
  invokeMock.mockImplementation((command: string) => {
    if (command === "open_folder") return openPending;
    if (command === "search_videos") return Promise.resolve(searched);
    return Promise.resolve({ filePath: "/Videos/other.mp4" });
  });
  const user = userEvent.setup();

  render(<App />);

  await user.click(await screen.findByRole("button", { name: "Open folder" }));
  await waitFor(() => expect(openMock).toHaveBeenCalled());
  await user.type(screen.getByRole("searchbox"), "other{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play other.mp4" }),
  ).toBeVisible();

  await act(async () => {
    resolveOpen(opened);
  });

  expect(screen.queryByLabelText("Playing clip.mp4")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Play other.mp4" })).toBeVisible();
  expect(screen.getByRole("searchbox")).toHaveValue("other");
});

test("a failed open clears a pending search's loading state", async () => {
  openMock.mockResolvedValue("/Videos/shoots");
  let resolveSearch!: (page: unknown) => void;
  const searchPending = new Promise((resolve) => {
    resolveSearch = resolve;
  });
  // Never resolved: the search stays pending while the open fails.
  void resolveSearch;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return searchPending;
    if (command === "open_folder")
      return Promise.reject(
        new Error("empty contains no videos or images Toka can play."),
      );
    return Promise.resolve({ filePath: "/Videos/x.mp4" });
  });
  const user = userEvent.setup();

  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  expect(await screen.findByText("Searching…")).toBeVisible();
  await user.click(await screen.findByRole("button", { name: "Open folder" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "no videos or images",
  );
  expect(screen.queryByText("Searching…")).not.toBeInTheDocument();
});

test("a launch playlist bypasses first-launch folder setup", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 0,
    folders: [],
  });
  launchIntentMock.mockResolvedValue({
    page: {
      query: "summer.m3u8",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "summer.mp4", extension: "mp4" }],
    },
  });
  invokeMock.mockResolvedValue({ filePath: "/Videos/summer.mp4" });

  render(<App />);

  expect(await screen.findByLabelText("Playing summer.mp4")).toBeVisible();
  expect(
    screen.queryByRole("heading", { name: "Choose where Toka searches" }),
  ).not.toBeInTheDocument();
});

test("starts launched playback in a focused player mode", async () => {
  launchIntentMock.mockResolvedValue({
    page: {
      query: "summer.m3u8",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "summer.mp4", extension: "mp4" }],
    },
  });
  invokeMock.mockResolvedValue({ filePath: "/Videos/summer.mp4" });

  render(<App />);

  expect(await screen.findByLabelText("Playing summer.mp4")).toBeVisible();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(document.activeElement).toHaveClass("player-shell");

  fireEvent.keyDown(window, { key: "f" });
  await waitFor(() =>
    expect(windowApiMock.setFullscreen).toHaveBeenCalledWith(true),
  );
});

test("offers to refresh search results when the managed index advances", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 2,
    indexedVideos: 12,
    indexedImages: 4,
    folders: [{ id: "videos", path: "/Videos", status: "ready" }],
  });
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      indexRevision: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce(2);
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  const refresh = await screen.findByRole("button", {
    name: "Refresh search results",
  });
  expect(
    screen.getByRole("status", { name: "Search index status" }),
  ).toHaveTextContent("Search index idle");
  expect(refresh).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+R");
  expect(screen.getByText("New files are ready to search.")).toBeVisible();
  invokeMock.mockClear();
  await user.keyboard("{Control>}{Shift>}r{/Shift}{/Control}");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("search_videos", {
      request: expect.objectContaining({ query: "clip", page: 1 }),
    }),
  );
});

test("shows indexing activity and managed media totals", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 1,
    indexedVideos: 12,
    indexedImages: 4,
    indexingFiles: 384,
    folders: [
      {
        id: "videos",
        path: "/Videos",
        status: "indexing",
        currentPath: "/Videos/Trips/2024",
      },
    ],
  });

  render(<App />);

  const status = await screen.findByRole("status", {
    name: "Search index status",
  });
  expect(status).toHaveTextContent("Indexing search folders");
  expect(status).toHaveTextContent("Scanning /Videos/Trips/2024");
  expect(status).toHaveTextContent("1 folder in progress");
  expect(status).toHaveTextContent("Scanned 384 files");
  expect(status).toHaveTextContent("12 videos");
  expect(status).toHaveTextContent("4 images");
});

test("lists recently scanned folders with what each one held", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 1,
    indexedVideos: 0,
    indexedImages: 0,
    indexingFiles: 9,
    folders: [
      {
        id: "videos",
        path: "/Videos",
        status: "indexing",
        currentPath: "/Videos/Trips",
        recentDirectories: [
          {
            path: "/Videos/Home",
            scanning: false,
            videos: 1,
            images: 3,
            subfolders: 2,
          },
          {
            path: "/Videos/Trips",
            scanning: true,
            videos: 0,
            images: 0,
            subfolders: 0,
          },
        ],
      },
    ],
  });

  render(<App />);

  const status = await screen.findByRole("status", {
    name: "Search index status",
  });
  const items = within(status).getAllByRole("listitem");
  expect(items).toHaveLength(2);
  expect(items[0]).toHaveTextContent("/Videos/Home");
  expect(items[0]).toHaveTextContent("1 video · 3 images · 2 subfolders");
  expect(items[1]).toHaveTextContent("/Videos/Trips");
  expect(items[1]).toHaveTextContent("Scanning…");
});

test("does not offer refresh while the managed index is still indexing", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 2,
    indexedVideos: 12,
    indexedImages: 4,
    folders: [{ id: "videos", path: "/Videos", status: "indexing" }],
  });
  invokeMock.mockResolvedValue({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    indexRevision: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  expect(
    await screen.findByRole("status", { name: "Search index status" }),
  ).toHaveTextContent("Indexing search folders");
  expect(
    screen.queryByRole("button", { name: "Refresh search results" }),
  ).not.toBeInTheDocument();
});

test("does not offer refresh when an index update leaves the current matches unchanged", async () => {
  indexStateMock.mockResolvedValue({
    supported: true,
    revision: 2,
    indexedVideos: 12,
    indexedImages: 4,
    folders: [{ id: "videos", path: "/Videos", status: "ready" }],
  });
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      indexRevision: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce(1);
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  await waitFor(() =>
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === "search_match_count",
      ),
    ).toHaveLength(1),
  );
  expect(
    screen.queryByRole("button", { name: "Refresh search results" }),
  ).not.toBeInTheDocument();
});

afterEach(() => {
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => null,
  });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("uses the fixture server for the Linux web playback fallback in E2E builds", () => {
  vi.stubEnv("VITE_E2E", "1");
  vi.stubEnv("VITE_E2E_FIXTURE_SERVER_PORT", "23142");
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("WebKitGTK Linux");

  try {
    expect(playbackSource("/Videos/clip #1.mp4")).toBe(
      "http://127.0.0.1:23142/clip%20%231.mp4",
    );
    expect(convertFileSrcMock).not.toHaveBeenCalled();
  } finally {
    userAgent.mockRestore();
  }
});

test("retains the asset protocol for E2E builds on platforms that support it", () => {
  vi.stubEnv("VITE_E2E", "1");
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");

  try {
    expect(playbackSource("/Videos/clip.mp4")).toBe("asset:///Videos/clip.mp4");
    expect(convertFileSrcMock).toHaveBeenCalledWith("/Videos/clip.mp4");
  } finally {
    userAgent.mockRestore();
  }
});

test("starts with a focused search field and displays submitted results", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "summer vacation",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [
      { id: "video-1", fileName: "Summer Vacation.mp4", extension: "mp4" },
    ],
  });
  const user = userEvent.setup();
  render(<App />);

  const search = screen.getByRole("searchbox", { name: "Search videos" });
  expect(search).toHaveFocus();
  expect(
    screen.queryByRole("list", { name: "Video results" }),
  ).not.toBeInTheDocument();

  await user.type(search, "summer vacation{Enter}");

  expect(
    await screen.findByRole("button", { name: "Play Summer Vacation.mp4" }),
  ).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("search_videos", {
    request: {
      query: "summer vacation",
      page: 1,
      pageSize: 24,
      fields: { tags: true, fileName: true, path: true },
      mediaType: "videos",
      sort: { field: "shuffle", direction: "desc" },
    },
  });
});

const searchPage = (query: string) => ({
  query,
  page: 1,
  pageSize: 24,
  totalResults: 1,
  totalPages: 1,
  results: [{ id: "video-1", fileName: `${query}.mp4`, extension: "mp4" }],
});

const lastSearchFields = () => {
  const call = invokeMock.mock.calls
    .filter(([command]) => command === "search_videos")
    .at(-1);
  return (call?.[1] as { request: { fields: unknown } } | undefined)?.request
    .fields;
};

const twoResultPage = (query: string) => ({
  query,
  page: 1,
  pageSize: 24 as const,
  totalResults: 2,
  totalPages: 1,
  results: [
    { id: "video-1", fileName: "b.mp4", extension: "mp4" },
    { id: "video-2", fileName: "a.mp4", extension: "mp4" },
  ],
});

const lastSearchSort = () => {
  const call = invokeMock.mock.calls
    .filter(([command]) => command === "search_videos")
    .at(-1);
  return (call?.[1] as { request: { sort: unknown } } | undefined)?.request
    .sort;
};

test("chooses which parts of a video a search looks at", async () => {
  invokeMock.mockResolvedValue(searchPage("holiday"));
  const user = userEvent.setup();
  render(<App />);

  const tags = screen.getByRole("button", { name: "Search tags" });
  const filename = screen.getByRole("button", { name: "Search filename" });
  const path = screen.getByRole("button", { name: "Search path" });
  expect(tags).toHaveAttribute("aria-keyshortcuts", "Ctrl+T");
  expect(filename).toHaveAttribute("aria-keyshortcuts", "Ctrl+F");
  expect(path).toHaveAttribute("aria-keyshortcuts", "Ctrl+P");
  expect(tags).toHaveAttribute("aria-pressed", "true");
  expect(filename).toHaveAttribute("aria-pressed", "true");
  expect(path).toHaveAttribute("aria-pressed", "true");
  // Nothing has been searched for yet, so a choice about the next search is
  // not a search of its own.
  await user.click(path);
  expect(invokeMock).not.toHaveBeenCalledWith(
    "search_videos",
    expect.anything(),
  );
  await user.click(path);

  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");

  expect(
    await screen.findByRole("button", { name: "Play holiday.mp4" }),
  ).toBeVisible();
  expect(lastSearchFields()).toEqual({
    tags: true,
    fileName: true,
    path: true,
  });
});

// A long page of results puts the field far off the top of the screen, and
// clicking a tile or a tag hands the keyboard to whatever was clicked. Getting
// back to the field should not mean scrolling to it.
test("jumps to the search field from its keyboard shortcut", async () => {
  invokeMock.mockResolvedValue(searchPage("holiday"));
  const user = userEvent.setup();
  render(<App />);

  const field = screen.getByRole("searchbox");
  expect(field).toHaveAttribute("aria-keyshortcuts", "Ctrl+K");
  expect(field.parentElement?.querySelector(".key-hint")).toHaveTextContent(
    "Ctrl+K",
  );

  await user.type(field, "holiday{Enter}");
  const tile = await screen.findByRole("button", {
    name: "Play holiday.mp4",
  });
  tile.focus();
  expect(field).not.toHaveFocus();

  fireEvent.keyDown(tile, { key: "k", ctrlKey: true });
  expect(field).toHaveFocus();
  // Selected rather than merely focused, so the next thing typed asks a new
  // question instead of being appended to the old one.
  expect(field).toHaveValue("holiday");
  await user.keyboard("beach");
  expect(field).toHaveValue("beach");
});

test("searches start shuffled and re-run in the chosen sort order", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();

  expect(lastSearchSort()).toEqual({ field: "shuffle", direction: "desc" });

  const sort = screen.getByRole("combobox", { name: "Sort results" });
  expect(sort).toHaveValue("shuffle");
  await user.selectOptions(sort, "name");

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "asc" }),
  );
  expect(screen.getByRole("combobox", { name: "Sort results" })).toHaveValue(
    "name",
  );
});

test("turns the sort order around from its direction toggle", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();

  // Shuffling answers to no direction, so the toggle waits for an order.
  const waiting = screen.getByRole("button", {
    name: "Sort direction: descending",
  });
  expect(waiting).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+S");
  expect(waiting).toBeDisabled();

  await user.selectOptions(
    screen.getByRole("combobox", { name: "Sort results" }),
    "name",
  );
  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "asc" }),
  );

  const ascending = screen.getByRole("button", {
    name: "Sort direction: ascending",
  });
  expect(ascending).toBeEnabled();
  await user.click(ascending);

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "desc" }),
  );

  fireEvent.keyDown(window, { key: "S", ctrlKey: true, shiftKey: true });

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "asc" }),
  );
  expect(
    screen.getByRole("button", { name: "Sort direction: ascending" }),
  ).toBeEnabled();
});

test("cycles what results are sorted by from its keyboard shortcut", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();

  const sort = screen.getByRole("combobox", { name: "Sort results" });
  expect(sort).toHaveAttribute("aria-keyshortcuts", "Ctrl+S");
  expect(sort.parentElement?.querySelector(".key-hint")).toHaveTextContent(
    "Ctrl+S",
  );

  fireEvent.keyDown(window, { key: "s", ctrlKey: true });

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "asc" }),
  );
  expect(screen.getByRole("combobox", { name: "Sort results" })).toHaveValue(
    "name",
  );

  fireEvent.keyDown(window, { key: "s", ctrlKey: true });

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "size", direction: "desc" }),
  );

  // Duration follows size in the cycle, longest first.
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({
      field: "duration",
      direction: "desc",
    }),
  );
  expect(screen.getByRole("combobox", { name: "Sort results" })).toHaveValue(
    "duration",
  );
});

test("sorts results by duration from the sort control", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();

  await user.selectOptions(
    screen.getByRole("combobox", { name: "Sort results" }),
    "duration",
  );

  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "duration", direction: "desc" }),
  );
});

test("shows each result's length on its tile", async () => {
  invokeMock.mockResolvedValue({
    ...twoResultPage("holiday"),
    results: [
      { id: "video-1", fileName: "b.mp4", extension: "mp4", durationMs: 61500 },
      { id: "video-2", fileName: "a.mp4", extension: "mp4" },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  const long = await screen.findByRole("button", { name: "Play b.mp4" });
  const unknown = await screen.findByRole("button", { name: "Play a.mp4" });

  // The known length badges its tile; the unprobed clip badges nothing.
  expect(long.querySelector(".duration-badge")).toHaveTextContent("1:01");
  expect(unknown.querySelector(".duration-badge")).not.toBeInTheDocument();
});

test("shuffling an ordered search returns it to a shuffled search", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();

  await user.selectOptions(
    screen.getByRole("combobox", { name: "Sort results" }),
    "name",
  );
  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "name", direction: "asc" }),
  );

  await user.click(screen.getByRole("button", { name: "Shuffle results" }));

  // The whole search is dealt again rather than only the page on screen.
  // The direction the name order used is kept, and ignored while shuffling.
  await waitFor(() =>
    expect(lastSearchSort()).toEqual({ field: "shuffle", direction: "asc" }),
  );
  expect(screen.getByRole("combobox", { name: "Sort results" })).toHaveValue(
    "shuffle",
  );
});

test("shuffling a shuffled search re-deals the page on screen", async () => {
  invokeMock.mockResolvedValue(twoResultPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play b.mp4" }),
  ).toBeVisible();
  invokeMock.mockClear();

  randomMock.mockReturnValueOnce(0);
  await user.click(screen.getByRole("button", { name: "Shuffle results" }));

  expect(
    screen
      .getAllByRole("button", { name: /^Play .*\.mp4$/ })
      .map((tile) => tile.getAttribute("aria-label")),
  ).toEqual(["Play a.mp4", "Play b.mp4"]);
  expect(invokeMock).not.toHaveBeenCalledWith(
    "search_videos",
    expect.anything(),
  );
});

test("shuffling a launched folder re-deals its page", async () => {
  launchIntentMock.mockResolvedValue({ page: twoResultPage("folder") });
  invokeMock.mockResolvedValue({ filePath: "/Videos/b.mp4" });
  const user = userEvent.setup();
  render(<App />);

  expect(await screen.findByLabelText("Playing b.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(screen.getByRole("button", { name: "Play b.mp4" })).toBeVisible();
  invokeMock.mockClear();

  randomMock.mockReturnValueOnce(0);
  await user.click(screen.getByRole("button", { name: "Shuffle results" }));

  expect(
    screen
      .getAllByRole("button", { name: /^Play .*\.mp4$/ })
      .map((tile) => tile.getAttribute("aria-label")),
  ).toEqual(["Play a.mp4", "Play b.mp4"]);
  expect(invokeMock).not.toHaveBeenCalledWith(
    "search_videos",
    expect.anything(),
  );
});

test("searches again as soon as the parts being searched change", async () => {
  invokeMock.mockResolvedValue(searchPage("holiday"));
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play holiday.mp4" }),
  ).toBeVisible();

  fireEvent.keyDown(window, { key: "f", ctrlKey: true });

  await waitFor(() =>
    expect(lastSearchFields()).toEqual({
      tags: true,
      fileName: false,
      path: true,
    }),
  );
  expect(
    screen.getByRole("button", { name: "Search filename" }),
  ).toHaveAttribute("aria-pressed", "false");
});

test("keeps the last part of a search selected", async () => {
  render(<App />);
  const tags = await screen.findByRole("button", { name: "Search tags" });

  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });

  // Tags are all that is left, and a search with nothing to match against can
  // only ever answer "no videos".
  expect(tags).toBeDisabled();
  fireEvent.keyDown(window, { key: "t", ctrlKey: true });
  expect(tags).toHaveAttribute("aria-pressed", "true");
});

test("offers a results shuffle control and restarts a shuffled playlist with R", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `shuffle-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "shuffle",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/shuffle.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "shuffle{Enter}");
  const resultsButton = await screen.findByRole("button", {
    name: "Shuffle results",
  });
  expect(resultsButton).toHaveAttribute("aria-keyshortcuts", "R");
  await user.click(screen.getByRole("button", { name: "Play shuffle-2.mp4" }));
  expect(await screen.findByLabelText("Playing shuffle-2.mp4")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Shuffle playlist" }),
  ).toHaveAttribute("aria-keyshortcuts", "R");
  randomMock.mockReturnValueOnce(0.999999).mockReturnValueOnce(0.999999);
  fireEvent.keyDown(window, { key: "r" });
  expect(await screen.findByLabelText("Playing shuffle-1.mp4")).toBeVisible();
});

test("displays an app-generated thumbnail when search returns one", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [
      {
        id: "video-1",
        fileName: "clip.mp4",
        extension: "mp4",
        thumbnailPath: "/tmp/toka-thumbnails/clip.jpg",
      },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  expect(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  ).toBeVisible();
  expect(
    screen
      .getByRole("button", { name: "Play clip.mp4" })
      .querySelector(".video-art"),
  ).toHaveStyle({
    backgroundImage: 'url("asset:///tmp/toka-thumbnails/clip.jpg")',
  });
  expect(invokeMock).not.toHaveBeenCalledWith("video_thumbnail", {
    resultId: "video-1",
  });
});

test("shows a bounded generating state while a nearby thumbnail is pending", async () => {
  let resolveThumbnail!: (path: string) => void;
  const thumbnail = new Promise<string>((resolve) => {
    resolveThumbnail = resolve;
  });
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "pending",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "pending-video", fileName: "pending.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "video_thumbnail") return thumbnail;
    return Promise.resolve();
  });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (!target.classList.contains("video-art")) return;
        queueMicrotask(() =>
          this.callback(
            [
              {
                target,
                isIntersecting: true,
              } as unknown as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [];
    },
  );

  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "pending{Enter}");

  expect(await screen.findByText("Generating thumbnail…")).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("video_thumbnail", {
    resultId: "pending-video",
  });
  const result = screen.getByRole("button", { name: "Play pending.mp4" });
  expect(getComputedStyle(result.parentElement!)).toMatchObject({
    contentVisibility: "auto",
    containIntrinsicSize: "320px",
  });

  resolveThumbnail("/tmp/pending.jpg");
  await waitFor(() =>
    expect(result.querySelector(".thumbnail-loading")).not.toBeInTheDocument(),
  );
  expect(result.querySelector(".video-art")).toHaveStyle({
    backgroundImage: 'url("asset:///tmp/pending.jpg")',
  });
});

test("labels mixed image and video results in the search grid", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "mixed",
    page: 1,
    pageSize: 24,
    totalResults: 2,
    totalPages: 1,
    results: [
      { id: "image-1", fileName: "photo.jpg", extension: "jpg" },
      { id: "video-1", fileName: "clip.mp4", extension: "mp4" },
    ],
  });
  const user = userEvent.setup();
  render(<App />);

  await user.click(screen.getByRole("button", { name: "Both" }));
  await user.type(screen.getByRole("searchbox"), "mixed{Enter}");

  expect(screen.getByText("2 results")).toBeVisible();

  const imageTile = await screen.findByRole("button", {
    name: "Play photo.jpg",
  });
  const videoTile = screen.getByRole("button", { name: "Play clip.mp4" });
  expect(within(imageTile).getByRole("img", { name: "Image" })).toHaveClass(
    "media-type-badge",
    "image",
  );
  expect(within(videoTile).getByRole("img", { name: "Video" })).toHaveClass(
    "media-type-badge",
    "video",
  );
  expect(within(imageTile).queryByText("Image")).not.toBeInTheDocument();
  expect(within(videoTile).queryByText("Video")).not.toBeInTheDocument();
  expect(imageTile.querySelector(".image-icon")).toBeInTheDocument();
  expect(videoTile.querySelector(".video-icon")).toBeInTheDocument();
});

const previewPage = {
  query: "clip",
  page: 1,
  pageSize: 24,
  totalResults: 1,
  totalPages: 1,
  results: [
    {
      id: "video-1",
      fileName: "clip.mp4",
      extension: "mp4",
      thumbnailPath: "/tmp/toka-thumbnails/clip.jpg",
    },
  ],
};

const previewFrames = [
  "/tmp/toka-thumbnails/clip-preview-0.jpg",
  "/tmp/toka-thumbnails/clip-preview-1.jpg",
];

function mockPreviewSearch() {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(previewPage);
    if (command === "video_preview") return Promise.resolve(previewFrames);
    return Promise.resolve();
  });
}

const tileArt = () =>
  screen
    .getByRole("button", { name: "Play clip.mp4" })
    .querySelector(".video-art");

test("runs a preview through a result while the pointer rests on it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockPreviewSearch();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  try {
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    const tile = await screen.findByRole("button", { name: "Play clip.mp4" });

    await user.hover(tile);
    // Nothing yet: the pointer has to rest on a result before Toka goes to the
    // trouble of making its preview.
    expect(invokeMock).not.toHaveBeenCalledWith("video_preview", {
      resultId: "video-1",
    });

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("video_preview", {
        resultId: "video-1",
      }),
    );
    await waitFor(() =>
      expect(tileArt()).toHaveStyle({
        backgroundImage: `url("asset://${previewFrames[0]}")`,
      }),
    );

    // One frame on, and the picture has moved: the preview is running rather
    // than showing a single frame that happens not to be the still.
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(tileArt()).toHaveStyle({
      backgroundImage: `url("asset://${previewFrames[1]}")`,
    });

    // Off the result, back to the still it was showing before.
    await user.unhover(tile);
    expect(tileArt()).toHaveStyle({
      backgroundImage: 'url("asset:///tmp/toka-thumbnails/clip.jpg")',
    });
  } finally {
    vi.useRealTimers();
  }
});

// A result reached with Tab is being pointed at just as much as one under the
// pointer, and there is no shortcut that could say which result it meant.
test("previews the result the keyboard has reached", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockPreviewSearch();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  try {
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    const tile = await screen.findByRole("button", { name: "Play clip.mp4" });

    act(() => tile.focus());
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("video_preview", {
        resultId: "video-1",
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("makes no preview for a result the pointer only crosses", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockPreviewSearch();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  try {
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    const tile = await screen.findByRole("button", { name: "Play clip.mp4" });

    await user.hover(tile);
    await user.unhover(tile);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(invokeMock).not.toHaveBeenCalledWith("video_preview", {
      resultId: "video-1",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("shows video tags and edits them with the tag helper", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "tagged",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "tagged.mp4",
          extension: "mp4",
          tags: ["work"],
        },
      ],
    })
    .mockResolvedValueOnce({
      fileName: "tagged [review work].mp4",
      tags: ["review", "work"],
    })
    .mockResolvedValueOnce({
      fileName: "tagged [review].mp4",
      tags: ["review"],
    });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  expect(
    await screen.findByRole("button", { name: "Remove tag work" }),
  ).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Add tag to tagged.mp4" }),
  );
  await user.type(
    screen.getByRole("textbox", { name: "Add tag to tagged.mp4" }),
    "review{Enter}",
  );
  expect(
    await screen.findByRole("button", { name: "Remove tag review" }),
  ).toBeVisible();
  expect(
    await screen.findByRole("button", {
      name: "Play tagged [review work].mp4",
    }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Remove tag work" }));
  expect(
    await screen.findByRole("button", { name: "Play tagged [review].mp4" }),
  ).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["review"],
  });
  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["work"],
  });
});

const tagAllPage = {
  query: "beach",
  page: 1,
  pageSize: 24,
  totalResults: 2,
  totalPages: 1,
  results: [
    { id: "video-1", fileName: "one.mp4", extension: "mp4", tags: [] },
    { id: "video-2", fileName: "two.mp4", extension: "mp4", tags: [] },
  ],
};

test("puts one tag on every video in the results", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(tagAllPage);
    if (command === "add_tags_to_videos")
      return Promise.resolve({
        tagged: [
          {
            resultId: "video-1",
            fileName: "one [summer].mp4",
            tags: ["summer"],
          },
          {
            resultId: "video-2",
            fileName: "two [summer].mp4",
            tags: ["summer"],
          },
        ],
        failed: 0,
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "beach{Enter}");

  const control = await screen.findByRole("button", {
    name: "Tag all 2 videos",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+T");
  await user.click(control);
  await user.type(
    screen.getByRole("textbox", { name: "Tag all 2 videos" }),
    "summer{Enter}",
  );

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_tags_to_videos", {
      resultIds: ["video-1", "video-2"],
      tags: ["summer"],
    }),
  );
  // The results carry what the tagging did to them: a tag renames the file,
  // so both the name on the tile and the pill under it have moved on.
  expect(
    await screen.findByRole("button", { name: "Play one [summer].mp4" }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Play two [summer].mp4" }),
  ).toBeVisible();
  expect(
    await screen.findByRole("status", { name: "Tagging results" }),
  ).toHaveTextContent("Tagged 2 videos with summer");
});

test("tags the results that are not on screen yet as well", async () => {
  const secondPage = {
    ...tagAllPage,
    page: 2,
    totalResults: 3,
    totalPages: 2,
    results: [
      { id: "video-3", fileName: "three.mp4", extension: "mp4", tags: [] },
    ],
  };
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      const { request } = args as { request: { page: number } };
      return Promise.resolve(
        request.page === 1
          ? { ...tagAllPage, totalResults: 3, totalPages: 2 }
          : secondPage,
      );
    }
    if (command === "add_tags_to_videos")
      return Promise.resolve({ tagged: [], failed: 0 });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "beach{Enter}");

  await user.click(
    await screen.findByRole("button", { name: "Tag all 3 videos" }),
  );
  await user.type(
    screen.getByRole("textbox", { name: "Tag all 3 videos" }),
    "summer{Enter}",
  );

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_tags_to_videos", {
      resultIds: ["video-1", "video-2", "video-3"],
      tags: ["summer"],
    }),
  );
});

test("bounds bulk loading for a large tag-all result set", async () => {
  let activeSearches = 0;
  let peakSearches = 0;
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "search_videos") {
      const request = (args as { request: { page: number } }).request;
      activeSearches += 1;
      peakSearches = Math.max(peakSearches, activeSearches);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeSearches -= 1;
      return {
        query: "bulk",
        page: request.page,
        pageSize: 24,
        totalResults: 120,
        totalPages: 5,
        results: Array.from({ length: 24 }, (_, index) => ({
          id: `video-${request.page}-${index}`,
          fileName: `bulk-${request.page}-${index}.mp4`,
          extension: "mp4",
        })),
      };
    }
    if (command === "add_tags_to_videos") return { tagged: [], failed: 0 };
    return undefined;
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "bulk{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Tag all 120 videos" }),
  );
  await user.type(
    screen.getByRole("textbox", { name: "Tag all 120 videos" }),
    "archive{Enter}",
  );

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_tags_to_videos", {
      resultIds: expect.arrayContaining(["video-1-0", "video-5-23"]),
      tags: ["archive"],
    }),
  );
  expect(peakSearches).toBeLessThanOrEqual(4);
});

test("says how many results could not be tagged", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(tagAllPage);
    if (command === "add_tags_to_videos")
      return Promise.resolve({
        tagged: [
          {
            resultId: "video-1",
            fileName: "one [summer].mp4",
            tags: ["summer"],
          },
        ],
        failed: 1,
        problem: "That video is no longer available.",
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "beach{Enter}");

  // The shortcut opens the field, so the whole page can be tagged without
  // reaching for the pointer.
  fireEvent.keyDown(screen.getByRole("searchbox"), {
    key: "T",
    ctrlKey: true,
    shiftKey: true,
  });
  await user.type(
    await screen.findByRole("textbox", { name: "Tag all 2 videos" }),
    "summer{Enter}",
  );

  const status = await screen.findByRole("status", { name: "Tagging results" });
  await waitFor(() =>
    expect(status).toHaveTextContent("1 could not be tagged"),
  );
  expect(status).toHaveTextContent("That video is no longer available.");
});

test("hands a multi-word tag entry over as the several tags it is", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "sample1",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "sample1 [old].mp4",
          extension: "mp4",
          tags: ["old"],
        },
      ],
    })
    .mockResolvedValueOnce({
      fileName: "sample1 [house old vacation].mp4",
      tags: ["house", "old", "vacation"],
    });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "sample1{Enter}");
  expect(
    await screen.findByRole("button", { name: "Remove tag old" }),
  ).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Add tag to sample1 [old].mp4" }),
  );
  await user.type(
    screen.getByRole("textbox", { name: "Add tag to sample1 [old].mp4" }),
    "  vacation house  {Enter}",
  );

  // The entry travels whole. Splitting it on whitespace, lowercasing, sorting
  // and dropping the words the name already carries is the tag layer's job, so
  // every caller of the tag commands reads an entry the same way.
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["vacation house"],
  });
  for (const tag of ["house", "old", "vacation"]) {
    expect(
      await screen.findByRole("button", { name: `Remove tag ${tag}` }),
    ).toBeVisible();
  }
});

test("draws the tag's remove control as its own icon beside the name", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "tagged",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [
      {
        id: "video-1",
        fileName: "tagged.mp4",
        extension: "mp4",
        tags: ["work"],
      },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");

  const pill = await screen.findByRole("button", { name: "Remove tag work" });

  // A text "×" sat on the name's baseline rather than its centre, and the two
  // ran together. The name is the pill's only text now; the cross is a drawn
  // glyph the stylesheet can centre and space on its own.
  expect(pill).toHaveTextContent(/^work$/);
  expect(pill.querySelector(".tag-remove-glyph")).toBeInTheDocument();
});

test("tags the playing video's folder from its control and Shift+T", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results: [
        { id: "video-1", fileName: "clip-a.mp4", extension: "mp4" },
        { id: "video-2", fileName: "clip-b.mp4", extension: "mp4" },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/Trip/clip-a.mp4" })
    .mockResolvedValueOnce({
      folderTags: ["beach"],
      resultIds: ["video-1", "video-2"],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/Trip [beach]/clip-a.mp4" })
    .mockResolvedValueOnce({ folderTags: [], resultIds: ["video-1"] })
    .mockResolvedValueOnce({ filePath: "/Videos/Trip/clip-a.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-a.mp4" }),
  );
  await screen.findByLabelText("Playing clip-a.mp4");

  const control = screen.getByRole("button", {
    name: "Tag folder of clip-a.mp4",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Shift+T");
  expect(control.querySelector(".key-hint")).toBeInTheDocument();

  // Shift+T opens the folder's field, not the video's own tag field.
  fireEvent.keyDown(window, { key: "T", shiftKey: true });
  const field = screen.getByRole("textbox", {
    name: "Tag folder of clip-a.mp4",
  });
  expect(field).toHaveFocus();
  expect(
    screen.queryByRole("textbox", { name: "Add tag to clip-a.mp4" }),
  ).toBeNull();
  await user.keyboard("beach{Enter}");

  expect(invokeMock).toHaveBeenCalledWith("add_folder_tags", {
    resultId: "video-1",
    tags: ["beach"],
  });
  const pill = await screen.findByRole("button", {
    name: "Remove folder tag beach",
  });
  await user.click(pill);
  expect(invokeMock).toHaveBeenCalledWith("remove_folder_tags", {
    resultId: "video-1",
    tags: ["beach"],
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Remove folder tag beach" }),
    ).toBeNull(),
  );
});

async function playWithTags(tags: string[]) {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "clip.mp4",
          extension: "mp4",
          tags,
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Playing clip.mp4");
  return user;
}

test("sets a favorite level from Shift+F and a digit", async () => {
  const user = await playWithTags(["work", "fv", "fv2"]);
  invokeMock.mockResolvedValue({
    fileName: "clip [fv fv5 work].mp4",
    tags: ["fv", "fv5", "work"],
  });
  const control = screen.getByRole("button", {
    name: "Favorite level for clip.mp4",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Shift+F");

  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  expect(screen.getByRole("group", { name: "Favorite level" })).toBeVisible();
  await user.keyboard("5");

  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["fv2"],
  });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
      resultId: "video-1",
      tags: ["fv5"],
    }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("group", { name: "Favorite level" })).toBeNull(),
  );
});

test("sets and clears a favorite with the mouse", async () => {
  const user = await playWithTags(["fv", "fv3"]);
  invokeMock.mockResolvedValue({ fileName: "clip.mp4", tags: [] });
  await user.click(
    screen.getByRole("button", { name: "Favorite level for clip.mp4" }),
  );
  // Choosing the current level again clears the favorite.
  await user.click(screen.getByRole("button", { name: "Level 3" }));
  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["fv", "fv3"],
  });
});

test("plain favorite on Enter, clear on 0, and Escape closes", async () => {
  const user = await playWithTags([]);
  invokeMock.mockResolvedValue({ fileName: "clip [fv].mp4", tags: ["fv"] });
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
      resultId: "video-1",
      tags: ["fv"],
    }),
  );
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("0");
  // Since #385 the player re-reads the prepared video after every retag, so a
  // prepare_video call follows the removal: assert the removal happened, not
  // that nothing followed it.
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
      resultId: "video-1",
      tags: ["fv"],
    }),
  );
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("group", { name: "Favorite level" })).toBeNull();
});

test("opening the tag field closes the picker so digits type into it", async () => {
  const user = await playWithTags([]);
  invokeMock.mockResolvedValue({ fileName: "clip [720p].mp4", tags: ["720p"] });
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.click(screen.getByRole("button", { name: "Add tag to clip.mp4" }));
  expect(screen.queryByRole("group", { name: "Favorite level" })).toBeNull();
  await user.keyboard("720p");
  expect(
    screen.getByRole("textbox", { name: "Add tag to clip.mp4" }),
  ).toHaveValue("720p");
  expect(invokeMock).not.toHaveBeenCalledWith(
    "add_video_tags",
    expect.objectContaining({ tags: ["fv2"] }),
  );
});

test("the open picker swallows other player shortcuts and Shift+F toggles it", async () => {
  const user = await playWithTags([]);
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("{Shift>}{Delete}{/Shift}");
  expect(invokeMock).not.toHaveBeenCalledWith(
    "delete_video",
    expect.anything(),
  );
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  expect(screen.queryByRole("group", { name: "Favorite level" })).toBeNull();
});

test("the open picker ignores Alt digits, which seek elsewhere", async () => {
  await playWithTags([]);
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  expect(screen.getByRole("group", { name: "Favorite level" })).toBeVisible();
  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "1", altKey: true });
  expect(invokeMock).not.toHaveBeenCalled();
  expect(screen.getByRole("group", { name: "Favorite level" })).toBeVisible();
});

test("shows an error when the favorite cannot be saved", async () => {
  const user = await playWithTags([]);
  invokeMock.mockRejectedValueOnce(new Error("disk full"));
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("4");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not update favorite",
  );
});

test("a mouse choice leaves no stale hover when the picker reopens", async () => {
  const user = await playWithTags(["fv", "fv4"]);
  invokeMock.mockResolvedValue({ fileName: "clip.mp4", tags: [] });
  const toggle = screen.getByRole("button", {
    name: "Favorite level for clip.mp4",
  });
  await user.click(toggle);
  await user.click(screen.getByRole("button", { name: "Level 4" }));
  await user.click(toggle);
  expect(screen.getByRole("button", { name: "Level 4" })).toHaveTextContent(
    "☆",
  );
});

test("a favorite chosen during a slow save is applied after it, from its result", async () => {
  const user = await playWithTags([]);
  let finish: (value: unknown) => void = () => {};
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    const tags = (args as { tags?: string[] } | undefined)?.tags ?? [];
    if (command === "add_video_tags" && tags.includes("fv3"))
      return new Promise((resolve) => {
        finish = resolve;
      });
    if (command === "remove_video_tags")
      return Promise.resolve({ fileName: "clip [fv].mp4", tags: ["fv"] });
    return Promise.resolve({ fileName: "clip.mp4", tags: ["fv", "fv5"] });
  });
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("3");
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  await user.keyboard("5");
  finish({ fileName: "clip [fv fv3].mp4", tags: ["fv", "fv3"] });
  // The queued choice removes the level that just landed, not nothing.
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
      resultId: "video-1",
      tags: ["fv3"],
    }),
  );
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["fv5"],
  });
});

test("Enter on a focused level button picks that level, not a plain favorite", async () => {
  const user = await playWithTags([]);
  invokeMock.mockResolvedValue({ fileName: "clip.mp4", tags: ["fv", "fv3"] });
  fireEvent.keyDown(window, { key: "F", shiftKey: true });
  screen.getByRole("button", { name: "Level 3" }).focus();
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
      resultId: "video-1",
      tags: ["fv", "fv3"],
    }),
  );
});

function mockTopTags(topTags: string[], applied: string[] = []) {
  let current = [...applied];
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    const tags = (args as { tags?: string[] } | undefined)?.tags ?? [];
    if (command === "get_top_tags")
      return Promise.resolve(topTags.map((tag, i) => ({ tag, count: 9 - i })));
    // Since #385 every retag re-reads the prepared video. These tag commands
    // rename nothing, so the re-read answers the path already on screen.
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    if (command === "add_video_tags") {
      current = [...current, ...tags];
      return Promise.resolve({ fileName: "clip.mp4", tags: current });
    }
    if (command === "remove_video_tags") {
      current = current.filter((tag) => !tags.includes(tag));
      return Promise.resolve({ fileName: "clip.mp4", tags: current });
    }
    return Promise.resolve(undefined);
  });
}

test("Y opens the common tags and a digit toggles that tag", async () => {
  const user = await playWithTags(["beach"]);
  mockTopTags(["beach", "cat", "dog"], ["beach"]);
  const control = screen.getByRole("button", {
    name: "Common tags for clip.mp4",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Y");

  fireEvent.keyDown(window, { key: "y" });
  const group = await screen.findByRole("group", { name: "Common tags" });
  const chip = await within(group).findByRole("button", { name: "Tag cat" });
  expect(chip).toHaveAttribute("aria-keyshortcuts", "2");
  expect(
    within(group).getByRole("button", { name: "Tag beach" }),
  ).toHaveAttribute("aria-pressed", "true");

  await user.keyboard("2");
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["cat"],
  });
  await waitFor(() =>
    expect(screen.queryByRole("group", { name: "Common tags" })).toBeNull(),
  );

  // An applied tag toggles off.
  fireEvent.keyDown(window, { key: "y" });
  await screen.findByRole("button", { name: "Tag dog" });
  await user.keyboard("1");
  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["beach"],
  });
});

test("clicking a common tag adds it and Escape closes the palette", async () => {
  const user = await playWithTags([]);
  mockTopTags(["beach"]);
  await user.click(
    screen.getByRole("button", { name: "Common tags for clip.mp4" }),
  );
  await user.click(await screen.findByRole("button", { name: "Tag beach" }));
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["beach"],
  });
  fireEvent.keyDown(window, { key: "y" });
  await screen.findByRole("group", { name: "Common tags" });
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("group", { name: "Common tags" })).toBeNull();
});

test("the tag field suggests common tags that are not yet applied", async () => {
  const user = await playWithTags(["beach"]);
  mockTopTags(["beach", "cat"]);
  fireEvent.keyDown(window, { key: "t" });
  const suggestion = await screen.findByRole("button", {
    name: "Add common tag cat",
  });
  expect(
    screen.queryByRole("button", { name: "Add common tag beach" }),
  ).toBeNull();
  await user.click(suggestion);
  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["cat"],
  });
});

test("common tags match the file's tags without regard to case", async () => {
  const user = await playWithTags(["Beach"]);
  mockTopTags(["beach"], ["Beach"]);
  await user.click(
    screen.getByRole("button", { name: "Common tags for clip.mp4" }),
  );
  const chip = await screen.findByRole("button", { name: "Tag beach" });
  expect(chip).toHaveAttribute("aria-pressed", "true");
  await user.click(chip);
  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["Beach"],
  });
});

test("a common tag pressed during a slow save is ignored, not guessed from stale tags", async () => {
  const user = await playWithTags([]);
  let finish: (value: unknown) => void = () => {};
  invokeMock.mockImplementation((command: string) => {
    if (command === "get_top_tags")
      return Promise.resolve([{ tag: "cat", count: 3 }]);
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  fireEvent.keyDown(window, { key: "y" });
  await screen.findByRole("button", { name: "Tag cat" });
  await user.keyboard("1");
  fireEvent.keyDown(window, { key: "y" });
  await screen.findByRole("button", { name: "Tag cat" });
  await user.keyboard("1");
  finish({ fileName: "clip [cat].mp4", tags: ["cat"] });
  await waitFor(() =>
    expect(
      invokeMock.mock.calls.filter(([command]) => command === "add_video_tags"),
    ).toHaveLength(1),
  );
  expect(invokeMock).not.toHaveBeenCalledWith(
    "remove_video_tags",
    expect.anything(),
  );
});

test("lists common tags in the help pane", async () => {
  render(<App />);
  fireEvent.keyDown(window, { key: "?" });
  const help = await screen.findByRole("dialog", {
    name: "Keyboard shortcuts",
  });
  expect(within(help).getByText(/Pick a common tag/)).toBeVisible();
});

test("lists favorites in the help pane", async () => {
  render(<App />);
  fireEvent.keyDown(window, { key: "?" });
  const help = await screen.findByRole("dialog", {
    name: "Keyboard shortcuts",
  });
  expect(within(help).getByText(/Pick a favorite level/)).toBeVisible();
});

test("lists folder tagging in the help pane", async () => {
  const user = userEvent.setup();
  render(<App />);
  fireEvent.keyDown(window, { key: "?" });
  const help = await screen.findByRole("dialog", {
    name: "Keyboard shortcuts",
  });
  expect(within(help).getByText("Tag the video's folder")).toBeVisible();
  await user.keyboard("{Escape}");
});

test("lists relative date search syntax in the help pane", async () => {
  const user = userEvent.setup();
  render(<App />);
  fireEvent.keyDown(window, { key: "?" });
  const help = await screen.findByRole("dialog", {
    name: "Keyboard shortcuts",
  });
  expect(within(help).getByText(SEARCH_DATE_HELP_DESCRIPTION)).toBeVisible();
  await user.keyboard("{Escape}");
});

test("gives the open tag field the keyboard and pauses for it", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "tagged",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "tagged.mp4",
          extension: "mp4",
          tags: ["work"],
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged.mp4" })
    .mockResolvedValue({ fileName: "tagged [review work].mp4", tags: [] });
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const playing = await screen.findByLabelText("Playing tagged.mp4");
  fireEvent.play(playing);
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
  const paused = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {});

  fireEvent.keyDown(window, { key: "t" });
  const tagField = screen.getByRole("textbox", {
    name: "Add tag to tagged.mp4",
  });
  expect(tagField).toHaveFocus();
  // The picture waits while the viewer types.
  expect(paused).toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();

  // Shortcut letters reach the field instead of running their commands.
  await user.keyboard("far");
  expect(tagField).toHaveValue("far");
  expect(requestFullscreen).not.toHaveBeenCalled();

  // Nor are they commands when the field is open without holding focus, which
  // is the state fullscreen used to leave it in.
  tagField.blur();
  fireEvent.keyDown(window, { key: "f" });
  expect(requestFullscreen).not.toHaveBeenCalled();

  // Escape closes the field and leaves the player where it was, rather than
  // falling through to the grid.
  fireEvent.keyDown(window, { key: "Escape" });
  expect(
    screen.queryByRole("textbox", { name: "Add tag to tagged.mp4" }),
  ).toBeNull();
  expect(await screen.findByLabelText("Video controls")).toBeVisible();
});

test("leaves the results tag control without a keyboard shortcut", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "tagged",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [
      {
        id: "video-1",
        fileName: "tagged.mp4",
        extension: "mp4",
        tags: ["work"],
      },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");

  // Nothing on the grid claims T: a keystroke there could not say which video
  // it meant. The control is still there for the pointer.
  const addTag = await screen.findByRole("button", {
    name: "Add tag to tagged.mp4",
  });
  expect(addTag).not.toHaveAttribute("aria-keyshortcuts");
  expect(addTag.querySelector(".key-hint")).toBeNull();
  expect(addTag).toHaveAttribute("title", "Add tag to tagged.mp4");
  await user.click(addTag);
  expect(
    screen.getByRole("textbox", { name: "Add tag to tagged.mp4" }),
  ).toHaveFocus();
});

test("opens a selected result in the player and restores the grid on back", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const video = (await screen.findByLabelText(
    "Playing clip.mp4",
  )) as HTMLVideoElement;
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  fireEvent.loadedMetadata(video);
  expect(convertFileSrcMock).toHaveBeenCalledWith("/Videos/clip.mp4");
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(screen.getByRole("button", { name: "Play clip.mp4" })).toBeVisible();
});

test("does not copy a bare file name while the path is still loading", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockReturnValueOnce(new Promise(() => {}));
  // userEvent.setup() installs its own clipboard stub, so the mock goes in after.
  const user = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  onTestFinished(() => {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const copyButton = await screen.findByRole("button", {
    name: "Copy file path",
  });
  expect(copyButton).toBeDisabled();
  await user.keyboard("c");
  expect(writeText).not.toHaveBeenCalled();
});

test("keeps the copy control in the design system and gives the path room", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({
      filePath: "/Videos/long/path/with/a/current/video/clip.mp4",
    });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const copyButton = await screen.findByRole("button", {
    name: "Copy file path",
  });
  expect(getComputedStyle(copyButton).backgroundColor).toBe(
    "oklch(0.22 0.02 40)",
  );
  expect(getComputedStyle(copyButton).borderRadius).toBe("9px");
  expect(getComputedStyle(copyButton).minHeight).toBe("38px");
  expect(copyButton).toHaveAttribute("aria-keyshortcuts", "C");
  expect(copyButton.querySelector(".key-hint")).toHaveTextContent("C");
  expect(copyButton).toBeEnabled();

  // Copy shares the heading row with the other buttons (one centre line) and
  // the row wraps rather than letting buttons overlap when narrow.
  expect(copyButton.closest(".player-title")).toBeNull();
  const heading = copyButton.parentElement!;
  expect(heading).toHaveClass("player-heading");
  expect(getComputedStyle(heading).flexWrap).toBe("wrap");
  expect(heading.querySelector(".player-title")).toBeInTheDocument();
});

test("uses the overlay player controls from the design", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const controls = await screen.findByLabelText("Video controls");
  expect(controls).toHaveClass("player-controls");

  // The design stacks a full-width scrubber above a single transport row, so the
  // stylesheet's .player-transport and .player-utilities rules have to find the
  // elements they lay out. Without them every control collapses to a 24px column.
  const timeline = screen.getByLabelText("Video timeline");
  expect(timeline).toHaveClass("player-timeline");
  expect(timeline.parentElement).toHaveClass("player-scrubber");
  expect(timeline.parentElement?.parentElement).toBe(controls);

  const transport = controls.querySelector(".player-transport");
  const utilities = controls.querySelector(".player-utilities");
  expect(transport).toBeInTheDocument();
  expect(utilities).toBeInTheDocument();

  for (const name of [
    "Previous video",
    /Skip back 5 seconds/,
    /Step backward one frame/,
    "Play",
    /Skip forward 5 seconds/,
    /Step forward one frame/,
    "Next video",
  ]) {
    expect(transport).toContainElement(screen.getByRole("button", { name }));
  }
  expect(transport).toContainElement(screen.getByText("0:00 / 0:00"));

  for (const name of [
    "Rotate left",
    "Rotate right",
    "Loop: all videos",
    "Enter fullscreen",
  ]) {
    expect(utilities).toContainElement(screen.getByRole("button", { name }));
  }
  expect(utilities).toContainElement(
    screen.getByRole("combobox", { name: "Playback speed" }),
  );

  const play = screen.getByRole("button", { name: "Play" });
  expect(play).toHaveClass("play-button");
  expect(play.querySelector(".play-glyph")).toBeInTheDocument();
});

test("edits the playing video's tags from the playback controls with T", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "tagged",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "tagged.mp4",
          extension: "mp4",
          tags: ["work"],
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged.mp4" })
    // The open tag field fetches the common tags.
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce({
      fileName: "tagged [review work].mp4",
      tags: ["review", "work"],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged [review work].mp4" })
    .mockResolvedValueOnce({
      fileName: "tagged [review].mp4",
      tags: ["review"],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged [review].mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const controls = await screen.findByLabelText("Video controls");
  expect(controls).toContainElement(
    screen.getByRole("button", { name: "Remove tag work" }),
  );

  fireEvent.keyDown(window, { key: "t" });
  const tagInput = screen.getByRole("textbox", {
    name: "Add tag to tagged.mp4",
  });
  expect(tagInput).toBeVisible();
  await user.type(tagInput, "review{Enter}");
  expect(
    await screen.findByRole("button", { name: "Remove tag review" }),
  ).toBeVisible();
  expect(
    await screen.findByLabelText("Playing tagged [review work].mp4"),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Remove tag work" }));
  expect(
    await screen.findByLabelText("Playing tagged [review].mp4"),
  ).toBeVisible();

  expect(invokeMock).toHaveBeenCalledWith("add_video_tags", {
    resultId: "video-1",
    tags: ["review"],
  });
  expect(invokeMock).toHaveBeenCalledWith("remove_video_tags", {
    resultId: "video-1",
    tags: ["work"],
  });
});

test("shows the renamed file everywhere the player names it after tagging", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "tagged",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "tagged.mp4",
          extension: "mp4",
          tags: ["work"],
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged.mp4" })
    // Since #389 opening the tag field fetches the common tags first.
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce({
      fileName: "tagged [review work].mp4",
      tags: ["review", "work"],
    })
    .mockResolvedValueOnce({
      filePath: "/Videos/tagged [review work].mp4",
    });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  await screen.findByLabelText("Playing tagged.mp4");

  fireEvent.keyDown(window, { key: "t" });
  const tagInput = screen.getByRole("textbox", {
    name: "Add tag to tagged.mp4",
  });
  await user.type(tagInput, "review{Enter}");

  // The heading, the windowed path, and the fullscreen overlay all name the
  // file the tags renamed — not the name it had when playback started.
  expect(
    await screen.findByRole("heading", {
      name: "tagged [review work].mp4",
    }),
  ).toBeVisible();
  expect(
    await screen.findByDisplayValue("/Videos/tagged [review work].mp4"),
  ).toBeVisible();

  await enterFullscreen(user);
  const info = screen.getByRole("region", {
    name: "Fullscreen video information",
  });
  expect(
    within(info).getByText("/Videos/tagged [review work].mp4"),
  ).toBeVisible();
});

test("shows the moved file path after its folder is retagged", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "clip-a.mp4",
          extension: "mp4",
          folderTags: ["trip"],
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/Trip/clip-a.mp4" })
    .mockResolvedValueOnce({
      folderTags: ["beach", "trip"],
      resultIds: ["video-1"],
    })
    .mockResolvedValueOnce({
      filePath: "/Videos/Trip [beach trip]/clip-a.mp4",
    });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-a.mp4" }),
  );
  await screen.findByLabelText("Playing clip-a.mp4");
  expect(screen.getByDisplayValue("/Videos/Trip/clip-a.mp4")).toBeVisible();

  fireEvent.keyDown(window, { key: "T", shiftKey: true });
  await user.keyboard("beach{Enter}");

  // The file name is unchanged, but the folder carrying it moved, so the
  // windowed path follows the folder to its new name.
  expect(
    await screen.findByDisplayValue("/Videos/Trip [beach trip]/clip-a.mp4"),
  ).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("add_folder_tags", {
    resultId: "video-1",
    tags: ["beach"],
  });
});

test("keeps its place in the video when tagging renames the file", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "tagged",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        {
          id: "video-1",
          fileName: "tagged.mp4",
          extension: "mp4",
          tags: ["review", "work"],
        },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged.mp4" })
    .mockResolvedValueOnce({
      fileName: "tagged [review].mp4",
      tags: ["review"],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/tagged [review].mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const video = await screen.findByLabelText("Playing tagged.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.play(video);

  // Removing a tag from the pill retags without pausing first, so playback
  // is running when the file is renamed underneath it.
  await user.click(screen.getByRole("button", { name: "Remove tag work" }));
  const renamed = await screen.findByLabelText("Playing tagged [review].mp4");
  // The new source is in place once the windowed path names it.
  await screen.findByDisplayValue("/Videos/tagged [review].mp4");
  // A real engine starts the new source at the beginning; jsdom leaves the
  // element's clock alone, so the test puts it where the engine would.
  (renamed as HTMLVideoElement).currentTime = 0;
  fireEvent.loadedMetadata(renamed);
  // The new source loads like any other: the player puts the viewer back
  // where the rename found them instead of restarting the video.
  expect(renamed).toHaveProperty("currentTime", 20);
});

test("keeps the latest path when two retags refresh out of order", async () => {
  let preparations = 0;
  const pending: Array<(value: { filePath: string }) => void> = [];
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["a", "b"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return new Promise<{ filePath: string }>((resolve) => {
        pending.push(resolve);
      });
    }
    if (command === "remove_video_tags") {
      const [tag] = (args as { tags: string[] }).tags;
      return Promise.resolve(
        tag === "a"
          ? { fileName: "tagged [b].mp4", tags: ["b"] }
          : { fileName: "tagged.mp4", tags: [] },
      );
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  await screen.findByLabelText("Playing tagged.mp4");
  const removeA = screen.getByRole("button", { name: "Remove tag a" });
  const removeB = screen.getByRole("button", { name: "Remove tag b" });

  // Two removals before either refresh answers.
  fireEvent.click(removeA);
  fireEvent.click(removeB);
  await waitFor(() => expect(pending).toHaveLength(2));

  // The first refresh answers last, with the older path — the display
  // still ends on the latest rename rather than the latest answer.
  await act(async () => {
    pending[1]({ filePath: "/Videos/tagged.mp4" });
    pending[0]({ filePath: "/Videos/tagged [b].mp4" });
  });
  expect(await screen.findByDisplayValue("/Videos/tagged.mp4")).toBeVisible();
});

test("leaves the new video alone when an old video's tag answers late", async () => {
  let answerRemove!: (value: { fileName: string; tags: string[] }) => void;
  const removal = new Promise<{ fileName: string; tags: string[] }>(
    (resolve) => {
      answerRemove = resolve;
    },
  );
  let preparations = 0;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "clip-a.mp4",
            extension: "mp4",
            tags: ["x"],
          },
          { id: "video-2", fileName: "clip-b.mp4", extension: "mp4" },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      return Promise.resolve({
        filePath:
          preparations === 1 ? "/Videos/clip-a.mp4" : "/Videos/clip-b.mp4",
      });
    }
    if (command === "remove_video_tags") return removal;
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-a.mp4" }),
  );
  await screen.findByLabelText("Playing clip-a.mp4");
  fireEvent.click(screen.getByRole("button", { name: "Remove tag x" }));

  // Advance before the tag answers.
  await user.click(screen.getByRole("button", { name: "Next video" }));
  await screen.findByLabelText("Playing clip-b.mp4");
  await act(async () => {
    answerRemove({ fileName: "clip-a [y].mp4", tags: ["y"] });
  });

  // The late answer still retags its own video in the playlist — but the
  // display, and the prepared source behind it, stay the new video's, with
  // no third preparation run for the old one.
  expect(await screen.findByText("clip-a [y].mp4")).toBeVisible();
  expect(screen.getByRole("heading", { name: "clip-b.mp4" })).toBeVisible();
  expect(screen.getByDisplayValue("/Videos/clip-b.mp4")).toBeVisible();
  expect(preparations).toBe(2);
});

test("carries the saved position across a retag that lands mid-swap", async () => {
  const pending: Array<(value: { filePath: string }) => void> = [];
  let preparations = 0;
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["a", "b"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return new Promise<{ filePath: string }>((resolve) => {
        pending.push(resolve);
      });
    }
    if (command === "remove_video_tags") {
      const [tag] = (args as { tags: string[] }).tags;
      return Promise.resolve(
        tag === "a"
          ? { fileName: "tagged [b].mp4", tags: ["b"] }
          : { fileName: "tagged.mp4", tags: [] },
      );
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const video = await screen.findByLabelText("Playing tagged.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.play(video);
  const removeA = screen.getByRole("button", { name: "Remove tag a" });
  const removeB = screen.getByRole("button", { name: "Remove tag b" });

  fireEvent.click(removeA);
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => {
    pending[0]({ filePath: "/Videos/tagged [b].mp4" });
  });
  await screen.findByDisplayValue("/Videos/tagged [b].mp4");
  // The first swap's source is loading: the engine reset the clock, and
  // its metadata has not arrived yet.
  (video as HTMLVideoElement).currentTime = 0;

  fireEvent.click(removeB);
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => {
    pending[1]({ filePath: "/Videos/tagged.mp4" });
  });
  await screen.findByDisplayValue("/Videos/tagged.mp4");

  // The second retag carried the saved position forward instead of
  // sampling the reset clock, so the new source resumes where the first
  // retag found the viewer.
  fireEvent.loadedMetadata(video);
  expect(video).toHaveProperty("currentTime", 20);
});

test("honours a pause that lands while the retag refresh is loading", async () => {
  let preparations = 0;
  let answerRefresh!: (value: { filePath: string }) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["review", "work"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return new Promise<{ filePath: string }>((resolve) => {
        answerRefresh = resolve;
      });
    }
    if (command === "remove_video_tags")
      return Promise.resolve({
        fileName: "tagged [review].mp4",
        tags: ["review"],
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const video = await screen.findByLabelText("Playing tagged.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.play(video);

  fireEvent.click(screen.getByRole("button", { name: "Remove tag work" }));
  // Pause after the retag started but before its source arrives.
  await user.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => expect(answerRefresh).toBeDefined());
  await act(async () => {
    answerRefresh({ filePath: "/Videos/tagged [review].mp4" });
  });
  await screen.findByDisplayValue("/Videos/tagged [review].mp4");

  (video as HTMLVideoElement).currentTime = 0;
  fireEvent.loadedMetadata(video);
  // The position is restored, but playback stays paused: resuming would
  // undo the pause that landed mid-flight.
  expect(video).toHaveProperty("currentTime", 20);
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
});

test("refreshes the current video when a late folder rename moved it", async () => {
  let answerPrepareB!: (value: { filePath: string }) => void;
  let answerFolder!: (value: {
    folderTags: string[];
    resultIds: string[];
  }) => void;
  let preparations = 0;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results: [
          { id: "video-1", fileName: "clip-a.mp4", extension: "mp4" },
          { id: "video-2", fileName: "clip-b.mp4", extension: "mp4" },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/Trip/clip-a.mp4" });
      if (preparations === 2)
        return new Promise<{ filePath: string }>((resolve) => {
          answerPrepareB = resolve;
        });
      return Promise.resolve({
        filePath: "/Videos/Trip [beach]/clip-b.mp4",
      });
    }
    if (command === "add_folder_tags")
      return new Promise<{ folderTags: string[]; resultIds: string[] }>(
        (resolve) => {
          answerFolder = resolve;
        },
      );
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-a.mp4" }),
  );
  await screen.findByLabelText("Playing clip-a.mp4");

  // Tag A's folder, then move to B in the same folder before it answers.
  // B's own preparation is still pending, so the folder answer is what
  // first prepares it.
  fireEvent.keyDown(window, { key: "T", shiftKey: true });
  await user.keyboard("beach{Enter}");
  await user.click(screen.getByRole("button", { name: "Next video" }));
  await act(async () => {
    answerFolder({ folderTags: ["beach"], resultIds: ["video-1", "video-2"] });
  });
  await screen.findByLabelText("Playing clip-b.mp4");

  // The rename moved the current video too, so its path follows the folder
  // to the new name — even though the command started from the old one.
  expect(
    await screen.findByDisplayValue("/Videos/Trip [beach]/clip-b.mp4"),
  ).toBeVisible();
  expect(
    await screen.findByRole("button", { name: "Remove folder tag beach" }),
  ).toBeVisible();

  // B's own preparation, started before the rename, answers last with the
  // old path — and must not overwrite the refresh that already applied.
  await act(async () => {
    answerPrepareB({ filePath: "/Videos/Trip/clip-b.mp4" });
  });
  expect(
    screen.getByDisplayValue("/Videos/Trip [beach]/clip-b.mp4"),
  ).toBeVisible();
  expect(preparations).toBe(3);
});

test("a seek made while preparing does not freeze the clock", async () => {
  let answerPrepare!: (value: { filePath: string }) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    if (command === "prepare_video")
      return new Promise<{ filePath: string }>((resolve) => {
        answerPrepare = resolve;
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await waitFor(() => expect(answerPrepare).toBeDefined());
  expect(screen.getByText("Preparing video…")).toBeVisible();

  // The engine does not exist yet, so the seek has nowhere to go.
  fireEvent.keyDown(window, { key: "ArrowRight" });
  await act(async () => {
    answerPrepare({ filePath: "/Videos/clip.mp4" });
  });
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 0,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);

  // The clock follows the engine from its start instead of holding the
  // position the early seek named.
  expect(screen.getByText("0:00 / 2:00")).toBeVisible();
});

test("keeps a seek made while the retag refresh is loading", async () => {
  let preparations = 0;
  let answerRefresh!: (value: { filePath: string }) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["review", "work"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return new Promise<{ filePath: string }>((resolve) => {
        answerRefresh = resolve;
      });
    }
    if (command === "remove_video_tags")
      return Promise.resolve({
        fileName: "tagged [review].mp4",
        tags: ["review"],
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const video = await screen.findByLabelText("Playing tagged.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.play(video);

  fireEvent.click(screen.getByRole("button", { name: "Remove tag work" }));
  // Seek after the retag started but before its source arrives.
  fireEvent.change(screen.getByRole("slider", { name: "Video timeline" }), {
    target: { value: "65" },
  });
  await waitFor(() => expect(answerRefresh).toBeDefined());
  await act(async () => {
    answerRefresh({ filePath: "/Videos/tagged [review].mp4" });
  });
  await screen.findByDisplayValue("/Videos/tagged [review].mp4");

  // A seeked report from the swapped source's reset clock is ignored like a
  // timeupdate while the resume is pending.
  (video as HTMLVideoElement).currentTime = 0;
  fireEvent.seeked(video);
  expect(screen.getByRole("slider", { name: "Video timeline" })).toHaveValue(
    "65",
  );
  fireEvent.loadedMetadata(video);
  // The new source resumes where the seek put the viewer, not where the
  // retag found them.
  expect(video).toHaveProperty("currentTime", 65);
});

test("keeps a scrub made after the swapped source starts loading", async () => {
  let preparations = 0;
  let answerRefresh!: (value: { filePath: string }) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["review", "work"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return new Promise<{ filePath: string }>((resolve) => {
        answerRefresh = resolve;
      });
    }
    if (command === "remove_video_tags")
      return Promise.resolve({
        fileName: "tagged [review].mp4",
        tags: ["review"],
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  const video = await screen.findByLabelText("Playing tagged.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.play(video);

  fireEvent.click(screen.getByRole("button", { name: "Remove tag work" }));
  await waitFor(() => expect(answerRefresh).toBeDefined());
  await act(async () => {
    answerRefresh({ filePath: "/Videos/tagged [review].mp4" });
  });
  await screen.findByDisplayValue("/Videos/tagged [review].mp4");
  // The engine reset the clock for the new source; its metadata has not
  // arrived yet when the viewer scrubs.
  (video as HTMLVideoElement).currentTime = 0;
  fireEvent.change(screen.getByRole("slider", { name: "Video timeline" }), {
    target: { value: "40" },
  });
  // The scrub moved the pending resume along; the element's own clock is
  // reset again so the assertion below proves the handler restores the
  // scrub rather than the mock retaining it.
  (video as HTMLVideoElement).currentTime = 0;

  fireEvent.loadedMetadata(video);
  // The metadata handler keeps the scrub instead of undoing it.
  expect(video).toHaveProperty("currentTime", 40);
});

test("retries the retag refresh once when it fails", async () => {
  let preparations = 0;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["review", "work"],
          },
        ],
      });
    if (command === "prepare_video") {
      preparations += 1;
      if (preparations === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      if (preparations === 2)
        return Promise.reject(
          new Error("The video is momentarily unavailable."),
        );
      return Promise.resolve({ filePath: "/Videos/tagged [review].mp4" });
    }
    if (command === "remove_video_tags")
      return Promise.resolve({
        fileName: "tagged [review].mp4",
        tags: ["review"],
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  await screen.findByLabelText("Playing tagged.mp4");

  fireEvent.click(screen.getByRole("button", { name: "Remove tag work" }));
  // The first refresh failed, but the retry brings the display up to date
  // rather than leaving it behind.
  expect(
    await screen.findByDisplayValue("/Videos/tagged [review].mp4"),
  ).toBeVisible();
  expect(preparations).toBe(3);
});

test("shows an error when the retag refresh fails twice", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "tagged",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "tagged.mp4",
            extension: "mp4",
            tags: ["review", "work"],
          },
        ],
      });
    if (command === "prepare_video") {
      const calls = invokeMock.mock.calls.filter(
        ([name]) => name === "prepare_video",
      ).length;
      if (calls === 1)
        return Promise.resolve({ filePath: "/Videos/tagged.mp4" });
      return Promise.reject(new Error("That video is no longer available."));
    }
    if (command === "remove_video_tags")
      return Promise.resolve({
        fileName: "tagged [review].mp4",
        tags: ["review"],
      });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "tagged{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play tagged.mp4" }),
  );
  await screen.findByLabelText("Playing tagged.mp4");

  fireEvent.click(screen.getByRole("button", { name: "Remove tag work" }));
  // Both the refresh and its retry failed, so the player says so instead
  // of preparing forever.
  expect(
    await screen.findByRole("heading", {
      name: "This video could not be played",
    }),
  ).toBeVisible();
});

test("uses one control for playing and pausing", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");

  // Playing and pausing are the same action read through the current state, so
  // only ever one of the two is on screen.
  const transport = document.querySelector(".player-transport");
  expect(transport?.querySelectorAll(".play-button")).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: "Pause" }),
  ).not.toBeInTheDocument();

  fireEvent.play(video);
  const pause = screen.getByRole("button", { name: "Pause" });
  expect(pause).toHaveClass("play-button");
  expect(pause.querySelector(".pause-glyph")).toBeInTheDocument();
  expect(pause).toHaveAttribute("aria-keyshortcuts", "Space");
  expect(
    screen.queryByRole("button", { name: "Play" }),
  ).not.toBeInTheDocument();

  // The one button drives both directions, from the pointer and from Space.
  const paused = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {});
  await user.click(pause);
  expect(paused).toHaveBeenCalled();
  fireEvent.pause(video);
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();

  const played = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  fireEvent.keyDown(window, { key: " " });
  expect(played).toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible(),
  );
});

// A play() that a pause, a seek or the next video interrupts rejects with an
// AbortError. That is the engine saying it was overruled, not that it cannot
// play the file, so the player must stay put. WebKitGTK does this whenever a
// pause lands while a looping video is restarting.
test("an interrupted play request does not replace the player with an error", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Playing clip.mp4");

  vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(
    new DOMException("The play() request was interrupted.", "AbortError"),
  );
  await user.click(screen.getByRole("button", { name: "Play" }));

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.getByLabelText("Playing clip.mp4")).toBeInTheDocument();
  expect(
    screen.queryByText(
      "This video could not be played by the system media engine.",
    ),
  ).not.toBeInTheDocument();
});

test("clicking the picture plays and pauses the video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  fireEvent.play(video);

  const paused = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {});
  await user.click(video);
  expect(paused).toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();

  const played = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  await user.click(video);
  expect(played).toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible(),
  );
});

test("clicking the native picture plays and pauses the video", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "native-1", fileName: "native-1.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native-1.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 30,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native-1.mp4" }),
  );
  const surface = await screen.findByLabelText("Playing native-1.mp4");
  await screen.findByRole("button", { name: "Pause" });
  invokeMock.mockClear();

  await user.click(surface);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: true,
    }),
  );
  await screen.findByRole("button", { name: "Play" });

  await user.click(surface);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: false,
    }),
  );
});

test("a Linux video-surface click plays and pauses the video", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "native-1", fileName: "native-1.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native-1.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 30,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native-1.mp4" }),
  );
  await screen.findByRole("button", { name: "Pause" });
  invokeMock.mockClear();

  // The native surface paints above the page, so its clicks arrive as a
  // backend event rather than a DOM click on the picture.
  expect(listenMock).toHaveBeenCalledWith(
    "native-video-click",
    expect.any(Function),
  );
  expect(nativeVideoClickListeners.handlers).toHaveLength(1);

  act(() => {
    nativeVideoClickListeners.handlers[0]();
  });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: true,
    }),
  );
  await screen.findByRole("button", { name: "Play" });

  invokeMock.mockClear();
  act(() => {
    nativeVideoClickListeners.handlers[0]();
  });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: false,
    }),
  );
  await screen.findByRole("button", { name: "Pause" });
});

test("starts the whole result page as a playlist positioned at the chosen video", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/playlist-2.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play playlist-2.mp4" }),
  );

  // Choosing one result drops the viewer into the page's playlist at that spot
  // rather than playing it on its own.
  expect(await screen.findByLabelText("Playing playlist-2.mp4")).toBeVisible();
  expect(screen.getByText("Playlist video 2 of 3")).toBeVisible();
  expect(screen.getByRole("button", { name: "Playlist 3" })).toBeVisible();
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(
    screen.getByRole("button", { name: "playlist-2.mp4" }),
  ).toHaveAttribute("aria-current", "true");

  // And the rest of the page is reachable from there in both directions.
  expect(screen.getByRole("button", { name: "Previous video" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Next video" })).toBeEnabled();
});

test("does not load every page when opening a video from a large search", async () => {
  const firstPage = Array.from({ length: 24 }, (_, index) => ({
    id: `video-${index + 1}`,
    fileName: `large-${index + 1}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "large",
        page: 1,
        pageSize: 24,
        totalResults: 6_000,
        totalPages: 250,
        results: firstPage,
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/large-1.mp4" });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "large{Enter}");
  invokeMock.mockClear();

  await user.click(
    await screen.findByRole("button", { name: "Play large-1.mp4" }),
  );

  const playlist = await screen.findByRole("complementary", {
    name: "Playlist",
  });
  expect(playlist.querySelectorAll("li")).toHaveLength(24);
  expect(invokeMock).not.toHaveBeenCalledWith(
    "search_videos",
    expect.anything(),
  );
});

test("deletes the current video, advances, and restores it with the undo shortcut", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `delete-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "delete",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/delete.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "delete{Enter}");
  await user.click(screen.getByRole("button", { name: "Play delete-2.mp4" }));
  expect(await screen.findByLabelText("Playing delete-2.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Delete video" }));
  expect(await screen.findByLabelText("Playing delete-3.mp4")).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("delete_video", {
    resultId: "video-2",
  });
  fireEvent.keyDown(window, { key: "Delete", shiftKey: true, ctrlKey: true });
  expect(await screen.findByLabelText("Playing delete-2.mp4")).toBeVisible();
  expect(invokeMock).toHaveBeenCalledWith("undo_delete");
});

// The overlay's own scrubber, volume slider and dropdowns used to swallow every
// shortcut: once one of them held focus the window handler bailed out on the
// "someone is typing" check, so Shift+Delete deleted nothing and Space stopped
// playing and pausing, with no sign of why.
test("keeps its shortcuts working while a player control holds focus", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `focus-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "focus",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/focus.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "focus{Enter}");
  await user.click(screen.getByRole("button", { name: "Play focus-1.mp4" }));
  expect(await screen.findByLabelText("Playing focus-1.mp4")).toBeVisible();

  const scrubber = screen.getByRole("slider", { name: "Video timeline" });
  const speed = screen.getByRole("combobox", { name: "Playback speed" });
  for (const control of [scrubber, speed]) {
    control.focus();
    fireEvent.keyDown(control, { key: "]" });
  }

  // Two rotations, one from each control, and neither was swallowed.
  expect(screen.getByLabelText("Playing focus-1.mp4")).toHaveStyle({
    transform: "rotate(180deg)",
  });

  speed.focus();
  fireEvent.keyDown(speed, { key: "Delete", shiftKey: true });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("delete_video", {
      resultId: "video-1",
    }),
  );
});

test("hands focus back to the player after a control is used", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "focus",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [
        { id: "video-1", fileName: "focus.mp4", extension: "mp4", tags: [] },
      ],
    })
    .mockResolvedValue({ filePath: "/Videos/focus.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "focus{Enter}");
  await user.click(screen.getByRole("button", { name: "Play focus.mp4" }));
  expect(await screen.findByLabelText("Playing focus.mp4")).toBeVisible();

  // A clicked control kept focus, and with it a ring that stayed lit long after
  // the click, on a button that was no longer doing anything.
  await user.click(screen.getByRole("button", { name: "Rotate right" }));
  expect(document.activeElement).toHaveClass("player-shell");

  await user.selectOptions(
    screen.getByRole("combobox", { name: "Playback speed" }),
    "2",
  );
  expect(document.activeElement).toHaveClass("player-shell");

  // The tag field is the one control that has to keep what it is given.
  await user.click(
    screen.getByRole("button", { name: "Add tag to focus.mp4" }),
  );
  const field = await screen.findByRole("textbox", {
    name: "Add tag to focus.mp4",
  });
  expect(field).toHaveFocus();
});

test("spells out every key in a shortcut with more than one", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(screen.getByRole("button", { name: "Play clip.mp4" }));

  // "ShiftDelete" read as one unpressable key.
  const remove = await screen.findByRole("button", { name: "Delete video" });
  expect(remove.querySelector(".key-hint")).toHaveTextContent("Shift+Delete");
});

test("shows a sidecar subtitle track and turns it off again", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/clip.mp4",
        subtitles: [
          { track: 0, label: "Subtitles", language: null, webPlayable: true },
          { track: 1, label: "EN", language: "en", webPlayable: true },
        ],
      });
    }
    if (command === "subtitle_cues")
      return Promise.resolve("WEBVTT\n\n00:01.000 --> 00:02.000\nHi");
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const toggle = await screen.findByRole("button", { name: "Subtitles" });
  expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(toggle).toHaveAttribute("aria-keyshortcuts", "S");
  expect(toggle).toBeEnabled();

  await user.click(toggle);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Subtitles" })).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );
  expect(invokeMock).toHaveBeenCalledWith("subtitle_cues", {
    resultId: "video-1",
    track: 0,
  });

  const track = document.querySelector("video")?.textTracks[0];
  expect(track?.label).toBe("Subtitles");
  expect(track?.mode).toBe("showing");
  expect((track?.cues?.[0] as VTTCue | undefined)?.text).toBe("Hi");

  await user.click(screen.getByRole("button", { name: "Subtitles" }));
  expect(screen.getByRole("button", { name: "Subtitles" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(track?.mode).toBe("disabled");
});

test("switches between the subtitle tracks found beside the video", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/clip.mp4",
        subtitles: [
          { track: 0, label: "Subtitles", language: null, webPlayable: true },
          { track: 1, label: "EN", language: "en", webPlayable: true },
          { track: 2, label: "Styled", language: null, webPlayable: false },
        ],
      });
    }
    if (command === "subtitle_cues") return Promise.resolve("WEBVTT");
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await user.click(await screen.findByRole("button", { name: "Subtitles" }));

  const chooser = await screen.findByRole("combobox", {
    name: "Subtitle track",
  });
  // The .ass sidecar is listed by Rust but the web engine cannot render it.
  expect(
    [...chooser.querySelectorAll("option")].map((option) => option.textContent),
  ).toEqual(["Off", "Subtitles", "EN"]);

  await user.selectOptions(chooser, "1");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("subtitle_cues", {
      resultId: "video-1",
      track: 1,
    }),
  );
  const tracks = document.querySelector("video")?.textTracks;
  expect(tracks?.[tracks.length - 1]?.language).toBe("en");
});

test("toggles subtitles with the keyboard and disables the control without tracks", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4", subtitles: [] });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  // Visible but inert, so the feature stays discoverable when a video has none.
  const toggle = await screen.findByRole("button", { name: "Subtitles" });
  expect(toggle).toBeVisible();
  expect(toggle).toBeDisabled();

  fireEvent.keyDown(window, { key: "s" });
  expect(screen.getByRole("button", { name: "Subtitles" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(
    screen.queryByRole("combobox", { name: "Subtitle track" }),
  ).not.toBeInTheDocument();
});

test("selects and clears the mpv subtitle track for native playback", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "native-1", fileName: "native.mkv", extension: "mkv" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    if (command === "native_subtitle_tracks") {
      return Promise.resolve([{ id: 1, label: "English", external: false }]);
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mkv" }),
  );

  // mpv reports embedded tracks only once the file has loaded.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Subtitles" })).toBeEnabled(),
  );

  // The track list arriving and the window keydown listener being re-bound
  // with it are separate renders, so a press landing between them is ignored.
  // An ignored press has no effect, so pressing again until it registers is
  // safe: a handled press calls the command synchronously and ends the retry.
  const pressSubtitleKey = (id: number | null) => {
    const called = () =>
      invokeMock.mock.calls.some(
        ([command, args]) =>
          command === "set_native_subtitle" &&
          (args as { id: number | null }).id === id,
      );
    if (!called()) fireEvent.keyDown(window, { key: "s" });
    expect(called()).toBe(true);
  };

  await waitFor(() => pressSubtitleKey(1));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Subtitles" })).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );

  await waitFor(() => pressSubtitleKey(null));
});

test("shows its keyboard shortcut on every control that has one", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results: [1, 2].map((n) => ({
        id: `video-${n}`,
        fileName: `clip-${n}.mp4`,
        extension: "mp4",
      })),
    })
    .mockResolvedValue({ filePath: "/Videos/clip-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  await screen.findByLabelText("Video controls");

  const player = screen.getByLabelText(/^Player for /);
  const controls = [...player.querySelectorAll("[aria-keyshortcuts]")];
  expect(controls.length).toBeGreaterThan(10);
  for (const control of controls) {
    // A select cannot hold a child, so its hint sits beside it.
    const hint =
      control.querySelector(".key-hint") ??
      control.parentElement?.querySelector(".key-hint");
    expect(
      hint,
      `${control.getAttribute("aria-label")} has no visible shortcut`,
    ).toBeTruthy();
  }

  // The example from the issue: 'rotate right' is bound to ']' and says so.
  const rotateRight = screen.getByRole("button", { name: "Rotate right" });
  expect(rotateRight).toHaveAttribute("aria-keyshortcuts", "]");
  expect(rotateRight.querySelector(".key-hint")).toHaveTextContent("]");

  // Hints read as key names rather than raw DOM ones.
  expect(
    screen
      .getByRole("button", { name: "Next video" })
      .querySelector(".key-hint"),
  ).toHaveTextContent("PgDn");
  expect(
    screen
      .getByRole("button", { name: "Previous video" })
      .querySelector(".key-hint"),
  ).toHaveTextContent("PgUp");
  expect(
    screen
      .getByRole("button", { name: "Back to results" })
      .querySelector(".key-hint"),
  ).toHaveTextContent("Esc");

  const skipBack = screen.getByRole("button", { name: /Skip back 5 seconds/ });
  expect(skipBack).toHaveAttribute(
    "aria-keyshortcuts",
    "ArrowLeft Shift+ArrowLeft Alt+ArrowLeft",
  );
  expect(skipBack.querySelector(".key-hint")).toHaveTextContent(
    "←/Shift+←/Alt+←",
  );
  for (const [name, shortcut] of [
    [/Step backward one frame/, ","],
    [/Step forward one frame/, "."],
    ["Show seek shortcut guide", "J"],
  ]) {
    const control = screen.getByRole("button", { name });
    expect(control).toHaveAttribute("aria-keyshortcuts", shortcut);
    expect(control.querySelector(".key-hint")).toHaveTextContent(shortcut);
  }
});

test("steps playback speed with the keyboard", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  const speed = screen.getByRole("combobox", { name: "Playback speed" });

  fireEvent.keyDown(window, { key: "=" });
  expect(speed).toHaveValue("1.25");
  expect(video).toHaveProperty("playbackRate", 1.25);

  fireEvent.keyDown(window, { key: "-" });
  fireEvent.keyDown(window, { key: "-" });
  expect(speed).toHaveValue("0.75");

  // The ends of the range hold rather than wrapping around.
  fireEvent.keyDown(window, { key: "-" });
  fireEvent.keyDown(window, { key: "-" });
  expect(speed).toHaveValue("0.25");
});

test("presents a dedicated unsupported-format state", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockRejectedValueOnce(
      new Error(
        "This video format or codec is not supported on this computer.",
      ),
    );
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  expect(
    await screen.findByRole("heading", {
      name: "This video format isn't supported on your computer",
    }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Back to results" })).toBeVisible();
});

test("enters fullscreen mode for the player", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Enter fullscreen" }),
  );

  expect(requestFullscreen).toHaveBeenCalledOnce();
});

test("enters fullscreen with the scrubber and toggles F between windowed and fullscreen", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    const fullscreenControl = screen.getByRole("button", {
      name: "Enter fullscreen",
    });
    expect(fullscreenControl).toHaveAttribute("aria-keyshortcuts", "F");

    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenCalledWith(true),
    );
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    expect(
      screen.queryByRole("region", { name: "Fullscreen video information" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
    expect(screen.getByLabelText("Video timeline")).toBeVisible();
    // The collapsed bar ignores the pointer so the picture beneath stays
    // clickable, but the scrubber itself must still take clicks and drags.
    expect(
      getComputedStyle(screen.getByLabelText("Video controls")).pointerEvents,
    ).toBe("none");
    expect(
      getComputedStyle(screen.getByLabelText("Video timeline")).pointerEvents,
    ).toBe("auto");

    // A second F leaves fullscreen directly; there is no intermediate mode.
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenLastCalledWith(false),
    );
    expect(
      screen.getByRole("button", { name: "Enter fullscreen" }),
    ).toHaveAttribute("aria-keyshortcuts", "F");
  } finally {
    userAgent.mockRestore();
  }
});

test("switches to fullscreen layout without waiting for a slow window", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  // The window takes seconds to answer while a long video plays.
  windowApiMock.setFullscreen.mockReturnValue(new Promise(() => {}));
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    // A second F while the window is still answering leaves fullscreen.
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenLastCalledWith(false),
    );
    expect(document.querySelector(".player-shell")).not.toHaveClass(
      "fullscreen",
    );
  } finally {
    userAgent.mockRestore();
  }
});

async function playClipOnMac() {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
}

test("a refused fullscreen window reverts the layout and shows the error", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  windowApiMock.setFullscreen.mockRejectedValue(new Error("refused"));
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn().mockRejectedValue(new Error("no document fullscreen")),
  });
  try {
    await playClipOnMac();
    fireEvent.keyDown(window, { key: "f" });
    expect(await screen.findByText(/no document fullscreen/)).toBeVisible();
    expect(document.querySelector(".player-shell")).not.toHaveClass(
      "fullscreen",
    );
  } finally {
    userAgent.mockRestore();
  }
});

test("a late failure of a superseded fullscreen request is ignored", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  let rejectEnter: (reason: Error) => void = () => {};
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  windowApiMock.setFullscreen.mockImplementation((on: boolean) =>
    on
      ? new Promise((_, reject) => {
          rejectEnter = reject;
        })
      : Promise.resolve(),
  );
  try {
    await playClipOnMac();
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenLastCalledWith(false),
    );
    await act(async () => rejectEnter(new Error("late")));
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(screen.queryByText(/late/)).not.toBeInTheDocument();
    expect(document.querySelector(".player-shell")).not.toHaveClass(
      "fullscreen",
    );
  } finally {
    userAgent.mockRestore();
  }
});

test("a superseded fullscreen entry does not steal focus when it settles", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  let resolveEnter: () => void = () => {};
  windowApiMock.setFullscreen.mockImplementation((on: boolean) =>
    on
      ? new Promise<void>((resolve) => {
          resolveEnter = resolve;
        })
      : Promise.resolve(),
  );
  try {
    await playClipOnMac();
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenLastCalledWith(false),
    );
    const control = screen.getByRole("button", { name: "Enter fullscreen" });
    control.focus();
    await act(async () => resolveEnter());
    expect(document.activeElement).toBe(control);
  } finally {
    userAgent.mockRestore();
  }
});

test("a failed exit does not restore a fullscreen layout the window never entered", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  let rejectEnter: (reason: Error) => void = () => {};
  windowApiMock.setFullscreen.mockImplementation((on: boolean) =>
    on
      ? new Promise((_, reject) => {
          rejectEnter = reject;
        })
      : Promise.reject(new Error("exit refused")),
  );
  try {
    await playClipOnMac();
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    fireEvent.keyDown(window, { key: "f" });
    await act(async () => rejectEnter(new Error("enter refused")));
    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenLastCalledWith(false),
    );
    await act(async () => {});
    expect(document.querySelector(".player-shell")).not.toHaveClass(
      "fullscreen",
    );
  } finally {
    userAgent.mockRestore();
  }
});

test("a refused exit restores the fullscreen layout while the window is still fullscreen", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  windowApiMock.setFullscreen.mockImplementation((on: boolean) =>
    on ? Promise.resolve() : Promise.reject(new Error("exit refused")),
  );
  windowApiMock.isFullscreen.mockResolvedValue(true);
  try {
    await playClipOnMac();
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    fireEvent.keyDown(window, { key: "f" });
    expect(await screen.findByText(/exit refused/)).toBeVisible();
    expect(document.querySelector(".player-shell")).toHaveClass("fullscreen");
  } finally {
    userAgent.mockRestore();
  }
});

test("shows fullscreen path and time overlays and toggles them with I", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    await enterFullscreen(user);

    const info = screen.getByRole("region", {
      name: "Fullscreen video information",
    });
    expect(info).toBeVisible();
    expect(within(info).getByText("/Videos/clip.mp4")).toBeVisible();
    expect(info).toHaveTextContent("0:00 / 0:00");
    // The overlay is the only thing left telling a viewer what they are
    // watching and how far in they are, so it outlives the controls it was
    // revealed alongside.
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
    expect(
      screen.getByRole("button", { name: "Hide fullscreen information" }),
    ).toHaveAttribute("aria-keyshortcuts", "I");

    fireEvent.keyDown(window, { key: "i" });
    expect(
      screen.queryByRole("region", { name: "Fullscreen video information" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show fullscreen information" }),
    ).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

test("names the file and its folder in the windowed heading", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await playForFullscreen();
    const heading = await screen.findByRole("heading", { name: "clip.mp4" });

    // The windowed player already names the file; the folder it came from is
    // the part that used to be missing, and it is what the fullscreen overlay
    // exists to supply.
    expect(heading).toBeVisible();
    expect(screen.getByDisplayValue("/Videos/clip.mp4")).toBeVisible();
    expect(screen.getByLabelText("File path")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

test("offers the info control only where it can change anything", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    await screen.findByLabelText("Video controls");

    // Windowed, the heading already shows the name and path and the controls
    // already show the time, so there is nothing for the toggle to reveal.
    expect(
      screen.queryByRole("button", { name: /fullscreen information/ }),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "i" });
    expect(
      screen.queryByRole("region", { name: "Fullscreen video information" }),
    ).not.toBeInTheDocument();

    await enterFullscreen(user);
    expect(
      screen.getByRole("button", { name: "Hide fullscreen information" }),
    ).toBeVisible();
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("uses Tauri window fullscreen when the web fullscreen request fails", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const requestFullscreen = vi
    .fn()
    .mockRejectedValue(new Error("Web fullscreen failed"));
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Enter fullscreen" }),
  );

  await waitFor(() =>
    expect(windowApiMock.setFullscreen).toHaveBeenCalledWith(true),
  );
  expect(
    screen.queryByRole("heading", { name: "This video could not be played" }),
  ).not.toBeInTheDocument();
  expect(screen.getByLabelText("Playing clip.mp4")).toBeVisible();
  expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
  expect(screen.getByLabelText("Video timeline")).toBeVisible();
});

// WebKitGTK's own fullscreen mode takes keys before the page is offered them:
// `f` leaves fullscreen there, so a tag with an f in it could not be typed
// while the player was fullscreen, and the letter never reached the field.
// Tauri's window fullscreen looks the same to the viewer and leaves every
// keystroke to the app.
test("uses Tauri window fullscreen first on Linux", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15");
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Enter fullscreen" }),
    );

    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenCalledWith(true),
    );
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
    expect(screen.getByLabelText("Video timeline")).toBeVisible();
  } finally {
    userAgent.mockRestore();
  }
});

test("uses Tauri window fullscreen first on macOS", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Enter fullscreen" }),
    );

    await waitFor(() =>
      expect(windowApiMock.setFullscreen).toHaveBeenCalledWith(true),
    );
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "This video could not be played" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Playing clip.mp4")).toBeVisible();
  } finally {
    userAgent.mockRestore();
  }
});

test("keeps player keyboard shortcuts live after leaving fullscreen from the keyboard", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    const video = await screen.findByLabelText("Playing clip.mp4");

    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    await screen.findByRole("region", {
      name: "Fullscreen video information",
    });
    // Fullscreen has two states, so one more F leaves it.
    fireEvent.keyDown(window, { key: "f" });
    await screen.findByRole("button", { name: "Enter fullscreen" });

    expect(document.activeElement).toHaveClass("player-shell");
    fireEvent.keyDown(document.activeElement ?? window, { key: "]" });
    expect(video).toHaveStyle({ transform: "rotate(90deg)" });
  } finally {
    userAgent.mockRestore();
  }
});

// jsdom never actually goes fullscreen, so these stand in for the browser
// telling the player whether the request took effect.
function reportFullscreen(active: boolean) {
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => (active ? document.querySelector(".player-shell") : null),
  });
  act(() => void fireEvent(document, new Event("fullscreenchange")));
}

async function enterFullscreen(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole("button", { name: "Enter fullscreen" }),
  );
  reportFullscreen(true);
  await screen.findByRole("region", {
    name: "Fullscreen video information",
  });
}

// The three fullscreen behaviours all need a player, fake timers and an engine
// that says yes to a fullscreen request, so they share one setup.
async function playForFullscreen(names = ["clip.mp4"]) {
  const results = names.map((fileName, position) => ({
    id: `video-${position + 1}`,
    fileName,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: results.length,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: `/Videos/${names[0]}` });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", {
      name: names.length > 1 ? "Play all" : `Play ${names[0]}`,
    }),
  );
  return user;
}

// Only the bottom edge (controls) and the right edge (playlist) have a
// fullscreen action; movement elsewhere leaves the overlay alone.
function movePointer(clientX = 10) {
  act(() => void fireEvent.mouseMove(window, { clientX, clientY: 10 }));
}

test("selects the fullscreen information and scrubber mode without delay", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    expect(controls).not.toHaveClass("idle");
    expect(
      screen.getByRole("complementary", { name: "Playlist" }),
    ).toBeVisible();

    await enterFullscreen(user);

    // The selected mode takes effect immediately, without an idle delay.
    expect(controls).toHaveClass("idle");
    expect(
      screen.queryByRole("complementary", { name: "Playlist" }),
    ).not.toBeInTheDocument();
    // Everything except the scrubber goes; it is the only feedback left about
    // how far into the video the viewer is.
    expect(screen.getByLabelText("Video timeline")).toBeInTheDocument();
    expect(controls).toContainElement(screen.getByLabelText("Video timeline"));

    // Coming back out restores the windowed player as it was left.
    reportFullscreen(false);
    expect(controls).not.toHaveClass("idle");
    expect(
      screen.getByRole("complementary", { name: "Playlist" }),
    ).toBeVisible();
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("keeps the tag editor visible when opened in fullscreen information mode", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    await enterFullscreen(user);

    fireEvent.keyDown(window, { key: "t" });
    const field = await screen.findByRole("textbox", {
      name: "Add tag to clip.mp4",
    });
    expect(field).toBeVisible();
    expect(field).toHaveFocus();
    expect(screen.getByLabelText("Video controls")).not.toHaveClass("idle");

    // It outlives the hide delay for as long as the field is open.
    act(() => void vi.advanceTimersByTime(5_000));
    expect(screen.getByLabelText("Video controls")).not.toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("pins the fullscreen controls from the keyboard with V", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    await enterFullscreen(user);
    expect(controls).toHaveClass("idle");

    act(() => (document.activeElement as HTMLElement).blur());
    act(() => void fireEvent.mouseLeave(controls));
    fireEvent.keyDown(window, { key: "v" });
    expect(controls).not.toHaveClass("idle");
    const pin = screen.getByRole("button", {
      name: "Auto-hide fullscreen controls",
    });
    expect(pin).toHaveAttribute("aria-keyshortcuts", "V");
    act(() => void vi.advanceTimersByTime(10_000));
    expect(controls).not.toHaveClass("idle");

    fireEvent.keyDown(window, { key: "v" });
    expect(controls).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("keeps hovered fullscreen controls when the pin is removed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    await enterFullscreen(user);

    fireEvent.keyDown(window, { key: "v" });
    act(() => void fireEvent.mouseEnter(controls));
    fireEvent.keyDown(window, { key: "v" });
    act(() => void vi.advanceTimersByTime(5_000));
    expect(controls).not.toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("lets the fullscreen controls hide once the tag editor has closed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    await enterFullscreen(user);

    fireEvent.keyDown(window, { key: "t" });
    const field = await screen.findByRole("textbox", {
      name: "Add tag to clip.mp4",
    });
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Add tag to clip.mp4" }),
      ).not.toBeInTheDocument(),
    );
    act(() => void vi.advanceTimersByTime(5_000));
    expect(controls).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("keeps an open tag editor visible when fullscreen is entered", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    fireEvent.keyDown(window, { key: "t" });
    await screen.findByRole("textbox", { name: "Add tag to clip.mp4" });
    await enterFullscreen(user);
    expect(controls).not.toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("reveals the fullscreen controls when focus reaches them", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    await enterFullscreen(user);
    expect(controls).toHaveClass("idle");

    act(() => screen.getByLabelText("Video timeline").focus());
    expect(controls).not.toHaveClass("idle");
    act(() => void vi.advanceTimersByTime(5_000));
    expect(controls).not.toHaveClass("idle");

    act(() => (document.activeElement as HTMLElement).blur());
    act(() => void vi.advanceTimersByTime(3_000));
    expect(controls).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("reveals the fullscreen controls at the bottom edge and hides them after a delay", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen();
    const controls = await screen.findByLabelText("Video controls");
    await enterFullscreen(user);
    expect(controls).toHaveClass("idle");

    // Elsewhere on the screen leaves them hidden.
    movePointer();
    expect(controls).toHaveClass("idle");

    act(
      () =>
        void fireEvent.mouseMove(window, {
          clientX: 10,
          clientY: window.innerHeight - 1,
        }),
    );
    expect(controls).not.toHaveClass("idle");

    // They stay while the pointer is on them.
    act(() => void fireEvent.mouseEnter(controls));
    act(() => void vi.advanceTimersByTime(5_000));
    expect(controls).not.toHaveClass("idle");

    act(() => void fireEvent.mouseLeave(controls));
    // The delay runs from the last time they were wanted, not from the leave.
    act(() => void vi.advanceTimersByTime(1_000));
    expect(controls).not.toHaveClass("idle");
    act(() => void vi.advanceTimersByTime(3_000));
    expect(controls).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

const playlistDrawer = () =>
  screen.queryByRole("complementary", { name: "Playlist" });

test("summons the fullscreen playlist from the right edge and dismisses it again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen(["clip-1.mp4", "clip-2.mp4"]);
    await enterFullscreen(user);
    expect(playlistDrawer()).not.toBeInTheDocument();

    // Anywhere else on the picture wakes the controls without the playlist.
    movePointer(Math.round(window.innerWidth / 2));
    expect(playlistDrawer()).not.toBeInTheDocument();

    movePointer(window.innerWidth - 1);
    const drawer = playlistDrawer();
    expect(drawer).toBeVisible();

    // It stays for as long as the pointer is on it, however long that is.
    act(() => void fireEvent.mouseEnter(drawer as HTMLElement));
    act(() => void vi.advanceTimersByTime(5_000));
    expect(playlistDrawer()).toBeVisible();

    act(() => void fireEvent.mouseLeave(drawer as HTMLElement));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(playlistDrawer()).not.toBeInTheDocument();
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("holds the fullscreen playlist open from the keyboard until the pointer leaves it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen(["clip-1.mp4", "clip-2.mp4"]);
    await enterFullscreen(user);
    expect(playlistDrawer()).not.toBeInTheDocument();

    // The heading's toggle is out of reach in fullscreen, so the overlay carries
    // the same control and the same shortcut.
    expect(screen.getByRole("button", { name: "Playlist" })).toHaveAttribute(
      "aria-keyshortcuts",
      "P",
    );

    act(() => void fireEvent.keyDown(window, { key: "p" }));
    const drawer = playlistDrawer();
    expect(drawer).toBeVisible();

    // A drawer nobody pointed at is not taken away underneath them.
    act(() => void vi.advanceTimersByTime(5_000));
    expect(playlistDrawer()).toBeVisible();

    act(() => void fireEvent.mouseEnter(drawer as HTMLElement));
    act(() => void fireEvent.mouseLeave(drawer as HTMLElement));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(playlistDrawer()).not.toBeInTheDocument();
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("leaves windowed playback with its permanent playlist and its controls up", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await playForFullscreen(["clip-1.mp4", "clip-2.mp4"]);
    const controls = await screen.findByLabelText("Video controls");

    // None of the fullscreen rules run windowed: the drawer stays put, the
    // right-hand edge does nothing, and the overlay never fades.
    expect(playlistDrawer()).toBeVisible();
    movePointer(window.innerWidth - 1);
    act(() => void vi.advanceTimersByTime(5_000));
    expect(playlistDrawer()).toBeVisible();
    expect(controls).not.toHaveClass("idle");
  } finally {
    vi.useRealTimers();
  }
});

// The control names the mode it is in, and that name is what the tests read.
function loopControl() {
  return screen.getByRole("button", { name: /^Loop: / });
}

test("toggles the loop control between all videos and the current video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Video controls");

  // Looping the whole playlist is the default, so a sitting keeps going.
  expect(loopControl()).toHaveAccessibleName("Loop: all videos");
  expect(loopControl()).toHaveClass("loop-button", "on");
  expect(loopControl().querySelector(".loop-one")).not.toBeInTheDocument();

  await user.click(loopControl());
  expect(loopControl()).toHaveAccessibleName("Loop: current video");
  expect(loopControl()).toHaveClass("on");
  // VLC's marker for repeating one video: a "1" drawn between the arrows.
  expect(loopControl().querySelector(".loop-one")).toBeInTheDocument();

  await user.click(loopControl());
  expect(loopControl()).toHaveAccessibleName("Loop: all videos");
  expect(loopControl().querySelector(".loop-one")).not.toBeInTheDocument();

  // The keyboard cycles the same way.
  fireEvent.keyDown(window, { key: "l" });
  expect(loopControl()).toHaveAccessibleName("Loop: current video");
  expect(loopControl()).toHaveAttribute("aria-keyshortcuts", "L");
});

test("replays a one-entry playlist rather than stopping at its end", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");

  // Looping a playlist of one means playing that one again; wrapping to the
  // index it is already on is a state change React would throw away.
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  play.mockClear();
  fireEvent.ended(video);
  expect(play).toHaveBeenCalled();
  expect(screen.getByLabelText("Playing clip.mp4")).toBeVisible();
});

test("repeats the current video in loop-one mode without leaving the playlist", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/playlist-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  const video = await screen.findByLabelText("Playing playlist-1.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  fireEvent.loadedMetadata(video);

  await user.click(loopControl());
  const play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
  play.mockClear();
  fireEvent.ended(video);

  // The first entry starts again rather than the playlist moving on.
  expect(play).toHaveBeenCalled();
  expect(screen.getByLabelText("Playing playlist-1.mp4")).toBeVisible();
  expect(screen.getByText("Playlist video 1 of 2")).toBeVisible();
  expect(screen.getByLabelText("Video timeline")).toHaveValue("0");
});

test("rotates web playback clockwise and counter-clockwise", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");

  await user.click(screen.getByRole("button", { name: "Rotate right" }));
  expect(video).toHaveStyle({ transform: "rotate(90deg)" });

  await user.click(screen.getByRole("button", { name: "Rotate left" }));
  expect(video).toHaveStyle({ transform: "rotate(0deg)" });
});

test("changes playback speed for web video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Playback speed" }),
    "1.5",
  );
  expect(video).toHaveProperty("playbackRate", 1.5);
});

test("offers tooltips for every actionable result and player control", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 2,
      results: [
        { id: "video-1", fileName: "clip.mp4", extension: "mp4" },
        { id: "video-2", fileName: "other.mp4", extension: "mp4" },
      ],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  expect(screen.getByRole("button", { name: "Clear search" })).toHaveAttribute(
    "title",
    "Clear search",
  );
  expect(screen.getByRole("button", { name: "Play all" })).toHaveAttribute(
    "title",
    "Play all videos",
  );
  expect(screen.getByRole("button", { name: "Play clip.mp4" })).toHaveAttribute(
    "title",
    "Play clip.mp4",
  );
  expect(screen.getByText("2 of 2 loaded")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Play clip.mp4" }));
  const controls = await screen.findByLabelText("Video controls");
  for (const control of controls.querySelectorAll<
    HTMLButtonElement | HTMLSelectElement
  >("button, select")) {
    expect(
      control,
      `${control.getAttribute("aria-label")} has no tooltip`,
    ).toHaveAttribute("title");
    expect(control.title).not.toBe("");
  }
  expect(
    screen.getByRole("button", { name: "Back to results" }),
  ).toHaveAttribute("title", "Back to results");
  expect(screen.getByRole("button", { name: "clip.mp4" })).toHaveAttribute(
    "title",
    "Play clip.mp4",
  );
});

test("supports playback speeds from 0.1x through 4x", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const speed = screen.getByRole("combobox", { name: "Playback speed" });

  expect(speed).toHaveValue("1");
  expect(speed.querySelector("option:first-child")).toHaveValue("0.1");
  expect(speed.querySelector("option:last-child")).toHaveValue("4");
  await user.selectOptions(speed, "0.1");
  expect(speed).toHaveValue("0.1");
  fireEvent.keyDown(window, { key: "=" });
  expect(speed).toHaveValue("0.25");
  await user.selectOptions(speed, "4");
  expect(speed).toHaveValue("4");
  fireEvent.keyDown(window, { key: "-" });
  expect(speed).toHaveValue("3");
});

test("the skip button seeks web playback by five seconds", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.timeUpdate(video);
  await user.click(
    screen.getByRole("button", { name: /Skip forward 5 seconds/ }),
  );
  expect((video as HTMLVideoElement).currentTime).toBe(25);
});

test("uses Shift and Alt arrows for larger seeks, then restores five seconds", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 3600 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 1800,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  expect(await screen.findByRole("button", { name: "Pause" })).toBeVisible();

  const timeline = screen.getByLabelText("Video timeline");
  timeline.focus();
  const timelineAltArrow = new KeyboardEvent("keydown", {
    key: "ArrowRight",
    altKey: true,
    bubbles: true,
    cancelable: true,
  });
  timeline.dispatchEvent(timelineAltArrow);
  expect(timelineAltArrow.defaultPrevented).toBe(false);
  expect(video).toHaveProperty("currentTime", 1800);

  fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
  expect(video).toHaveProperty("currentTime", 1830);
  expect(screen.getByRole("status")).toHaveTextContent("+30s · 30:30");
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(video).toHaveProperty("currentTime", 1835);
  expect(screen.getByRole("status")).toHaveTextContent("+5s · 30:35");

  const altSeek = new KeyboardEvent("keydown", {
    key: "ArrowRight",
    altKey: true,
    cancelable: true,
  });
  act(() => void window.dispatchEvent(altSeek));
  expect(altSeek.defaultPrevented).toBe(true);
  expect(video).toHaveProperty("currentTime", 2015);
  expect(screen.getByRole("status")).toHaveTextContent("+3m (5%) · 33:35");
  fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
  expect(video).toHaveProperty("currentTime", 1835);
  expect(screen.getByRole("status")).toHaveTextContent("−3m (5%) · 30:35");
  fireEvent.keyDown(window, { key: "ArrowLeft", shiftKey: true });
  expect(video).toHaveProperty("currentTime", 1805);
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(video).toHaveProperty("currentTime", 1800);
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: /Skip back 5 seconds/ }));
  expect(video).toHaveProperty("currentTime", 1795);
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();

  expect(
    screen.getByRole("button", { name: /Skip back 5 seconds/ }),
  ).toHaveAttribute(
    "aria-keyshortcuts",
    "ArrowLeft Shift+ArrowLeft Alt+ArrowLeft",
  );
  expect(
    screen.getByRole("button", { name: /Skip forward 5 seconds/ }),
  ).toHaveAttribute(
    "aria-keyshortcuts",
    "ArrowRight Shift+ArrowRight Alt+ArrowRight",
  );
});

test("clamps five-second seeks to the ends of a very short video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 4 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 1,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);

  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(video).toHaveProperty("currentTime", 0);
  expect(screen.getByRole("status")).toHaveTextContent("−1s · 0:00");
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(video).toHaveProperty("currentTime", 4);
  expect(screen.getByRole("status")).toHaveTextContent("+4s · 0:04");
  // A press that cannot move still names the direction it tried.
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(video).toHaveProperty("currentTime", 4);
  expect(screen.getByRole("status")).toHaveTextContent("+0s · 0:04");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(video).toHaveProperty("currentTime", 0);
  expect(screen.getByRole("status")).toHaveTextContent("−4s · 0:00");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(video).toHaveProperty("currentTime", 0);
  expect(screen.getByRole("status")).toHaveTextContent("−0s · 0:00");
});

test("seeks five percent of a four-hour video and formats the resulting time", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", {
    configurable: true,
    value: 4 * 60 * 60,
  });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 72 * 60,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);

  fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
  expect(video).toHaveProperty("currentTime", 84 * 60);
  expect(screen.getByRole("status")).toHaveTextContent("+12m (5%) · 1:24:00");
  fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
  expect(video).toHaveProperty("currentTime", 72 * 60);
  expect(screen.getByRole("status")).toHaveTextContent("−12m (5%) · 1:12:00");
});

test("does not seek by percentage until video duration is known", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", {
    configurable: true,
    value: Number.NaN,
  });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 23,
  });
  fireEvent.timeUpdate(video);

  const event = new KeyboardEvent("keydown", {
    key: "ArrowRight",
    altKey: true,
    cancelable: true,
  });
  act(() => void window.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(true);
  expect(video).toHaveProperty("currentTime", 23);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Duration unavailable · position unchanged",
  );
});

test("keeps arrow navigation on images and scopes video seek modifiers", async () => {
  const results = [1, 2].map((number) => ({
    id: `image-${number}`,
    fileName: `photo-${number}.jpg`,
    extension: "jpg",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "photo",
      page: 1,
      pageSize: 24,
      totalResults: results.length,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Photos/photo-1.jpg" });
  const user = userEvent.setup();
  render(<App />);
  await user.click(screen.getByRole("button", { name: "Images" }));
  await user.type(screen.getByRole("searchbox"), "photo{Enter}");
  await user.click(screen.getByRole("button", { name: "Play photo-1.jpg" }));
  await screen.findByLabelText("Playing photo-1.jpg");

  const nextImage = screen.getByRole("button", { name: "Next image" });
  expect(nextImage).toHaveAttribute("aria-keyshortcuts", "ArrowRight");
  expect(nextImage.querySelector(".key-hint")).toHaveTextContent("→");
  fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
  await screen.findByLabelText("Playing photo-2.jpg");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  await screen.findByLabelText("Playing photo-1.jpg");

  const altArrow = new KeyboardEvent("keydown", {
    key: "ArrowRight",
    altKey: true,
    cancelable: true,
  });
  act(() => void window.dispatchEvent(altArrow));
  expect(altArrow.defaultPrevented).toBe(false);
  expect(screen.getByLabelText("Playing photo-1.jpg")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /Step .* one frame/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Show seek shortcut guide" }),
  ).not.toBeInTheDocument();
});

test("changes volume with the discoverable keyboard shortcuts", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Playing clip.mp4");

  // A new window starts at half volume rather than full blast.
  const volume = screen.getByRole("slider", { name: "Volume" });
  expect(volume).toHaveValue("50");
  fireEvent.keyDown(window, { key: "ArrowDown" });
  expect(volume).toHaveValue("45");
  fireEvent.keyDown(window, { key: "ArrowUp" });
  expect(volume).toHaveValue("50");

  const quieter = screen.getByRole("button", { name: "Decrease volume" });
  const louder = screen.getByRole("button", { name: "Increase volume" });
  expect(quieter).toHaveAttribute("aria-keyshortcuts", "ArrowDown");
  expect(louder).toHaveAttribute("aria-keyshortcuts", "ArrowUp");
  expect(quieter.querySelector(".key-hint")).toHaveTextContent("↓");
  expect(louder.querySelector(".key-hint")).toHaveTextContent("↑");

  // Stepping the volume digit by digit was awkward to reach: only the three
  // presets keep a digit, and the rest of the row does nothing.
  fireEvent.keyDown(window, { key: "9" });
  fireEvent.keyDown(window, { key: "3" });
  expect(volume).toHaveValue("50");

  // "Vol −" and "Vol +" as words sat oddly among a row of icons; a speaker
  // carrying more or fewer waves says the same thing at a glance.
  expect(quieter).not.toHaveTextContent("Vol");
  expect(louder).not.toHaveTextContent("Vol");
  expect(quieter.querySelector(".control-icon")).toBeInTheDocument();
  expect(louder.querySelector(".control-icon")).toBeInTheDocument();
});

test("jumps to preset volumes with the discoverable digit shortcuts", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");

  const volume = screen.getByRole("slider", { name: "Volume" });
  expect(volume).toHaveValue("50");

  fireEvent.keyDown(window, { key: "0" });
  expect(volume).toHaveValue("0");
  expect(video).toHaveProperty("volume", 0);

  fireEvent.keyDown(window, { key: "5" });
  expect(volume).toHaveValue("50");
  expect(video).toHaveProperty("volume", 0.5);

  fireEvent.keyDown(window, { key: "1" });
  expect(volume).toHaveValue("100");
  expect(video).toHaveProperty("volume", 1);

  // The arrow keys still step from wherever a preset left the volume.
  fireEvent.keyDown(window, { key: "0" });
  fireEvent.keyDown(window, { key: "ArrowUp" });
  expect(volume).toHaveValue("5");

  const mute = screen.getByRole("button", { name: "Mute" });
  const half = screen.getByRole("button", { name: "Half volume" });
  const full = screen.getByRole("button", { name: "Full volume" });
  expect(mute).toHaveAttribute("aria-keyshortcuts", "0");
  expect(half).toHaveAttribute("aria-keyshortcuts", "5");
  expect(full).toHaveAttribute("aria-keyshortcuts", "1");
  expect(mute.querySelector(".key-hint")).toHaveTextContent("0");
  expect(half.querySelector(".key-hint")).toHaveTextContent("5");
  expect(full.querySelector(".key-hint")).toHaveTextContent("1");

  // The mute control reads as pressed while the sound is off, and clicking
  // any preset moves the volume the same way its key does.
  await user.click(mute);
  expect(volume).toHaveValue("0");
  expect(mute).toHaveAttribute("aria-pressed", "true");
  await user.click(half);
  expect(volume).toHaveValue("50");
  expect(mute).toHaveAttribute("aria-pressed", "false");
  await user.click(full);
  expect(volume).toHaveValue("100");
});

test("sends preset volumes to native playback", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "native-1", fileName: "native.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({ currentTime: 0, duration: 30, ended: false });
    }
    return Promise.resolve(null);
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mp4" }),
  );
  await screen.findByLabelText("Playing native.mp4");
  // A new window starts at half volume, so mpv is told that on load; clear
  // it so each preset below must send its own volume.
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_volume", {
      volume: 50,
    }),
  );
  invokeMock.mockClear();

  fireEvent.keyDown(window, { key: "0" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_volume", {
      volume: 0,
    }),
  );
  fireEvent.keyDown(window, { key: "5" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_volume", {
      volume: 50,
    }),
  );
  fireEvent.keyDown(window, { key: "1" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_volume", {
      volume: 100,
    }),
  );
});

test("sends the selected rotation to native playback", async () => {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "native-1", fileName: "native.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mp4" }),
  );
  await user.click(await screen.findByRole("button", { name: "Rotate left" }));

  expect(invokeMock).toHaveBeenCalledWith("set_native_video_rotation", {
    degrees: 270,
  });
});

test("keyboard shortcuts control player actions without hijacking search input", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `clip-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/clip-2.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/clip-1.mp4" });
  const requestFullscreen = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: requestFullscreen,
  });
  const user = userEvent.setup();
  render(<App />);

  const search = screen.getByRole("searchbox");
  await user.type(search, "clip{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  const video = await screen.findByLabelText("Playing clip-1.mp4");

  fireEvent.keyDown(window, { key: "]" });
  expect(video).toHaveStyle({ transform: "rotate(90deg)" });
  fireEvent.keyDown(window, { key: "PageDown" });
  expect(await screen.findByLabelText("Playing clip-2.mp4")).toBeVisible();
  fireEvent.keyDown(window, { key: "PageUp" });
  expect(await screen.findByLabelText("Playing clip-1.mp4")).toBeVisible();
  fireEvent.keyDown(window, { key: "l" });
  expect(loopControl()).toHaveAccessibleName("Loop: current video");
  fireEvent.keyDown(window, { key: "f" });
  expect(requestFullscreen).toHaveBeenCalledOnce();

  search.focus();
  fireEvent.keyDown(search, { key: "]" });
  expect(screen.getByLabelText("Playing clip-1.mp4")).toHaveStyle({
    transform: "rotate(0deg)",
  });
});

test("keeps keyboard shortcuts active after a transport button is clicked", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  fireEvent.timeUpdate(video);

  const skipBack = screen.getByRole("button", { name: /Skip back 5 seconds/ });
  await user.click(skipBack);
  // The button used to keep the focus it was given, and the ring that came with
  // it, on a control that had already done its work.
  expect(skipBack).not.toHaveFocus();
  fireEvent.keyDown(document.activeElement ?? window, { key: " " });

  expect(video).toHaveProperty("paused", true);
});

test("loops a playlist back to its first video", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-2.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  // Looping the playlist is the default, so nothing has to be turned on first.
  expect(loopControl()).toHaveAccessibleName("Loop: all videos");
  fireEvent.ended(await screen.findByLabelText("Playing playlist-1.mp4"));
  fireEvent.ended(await screen.findByLabelText("Playing playlist-2.mp4"));
  expect(await screen.findByLabelText("Playing playlist-1.mp4")).toBeVisible();
  expect(screen.getByText("Playlist video 1 of 2")).toBeVisible();
});

test("loads more results as the infinite list reaches its end and reports provider failures", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 25,
      totalPages: 2,
      results: [{ id: "first", fileName: "clip-00.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({
      query: "clip",
      page: 2,
      pageSize: 24,
      totalResults: 25,
      totalPages: 2,
      results: [{ id: "last", fileName: "clip-24.mp4", extension: "mp4" }],
    })
    .mockRejectedValueOnce({
      kind: "Provider",
      message: "The search index is unavailable.",
    });
  const user = userEvent.setup();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.classList.contains("load-more-marker")) {
          this.callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        }
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [];
    },
  );
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play clip-24.mp4" }),
  ).toBeVisible();
  expect(screen.getByText("2 of 25 loaded")).toBeVisible();

  await user.clear(screen.getByRole("searchbox"));
  await user.type(screen.getByRole("searchbox"), "broken{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The search index is unavailable.",
  );
  await waitFor(() =>
    expect(screen.getByRole("searchbox")).toHaveValue("broken"),
  );
});

test("keeps loading more results after coming back from a video", async () => {
  const pageOf = (start: number) =>
    [start, start + 1, start + 2].map((number) => ({
      id: `video-${number}`,
      fileName: `clip-${number}.mp4`,
      extension: "mp4",
    }));
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      const requested = (args as { request: { page: number } }).request.page;
      return Promise.resolve({
        query: "clip",
        page: requested,
        pageSize: 24,
        totalResults: 6,
        totalPages: 2,
        results: pageOf(requested === 1 ? 1 : 4),
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({ filePath: "/Videos/clip-1.mp4" });
    }
    return Promise.resolve();
  });
  // Faithful enough to catch the bug this covers: an observer only reports a
  // target that is still in the document, and reports nothing once it has been
  // disconnected. An observer left watching the marker from a previous mount
  // therefore never fires, exactly as in a browser.
  const observers: {
    disconnected: boolean;
    targets: Set<Element>;
    report: () => void;
  }[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      readonly targets = new Set<Element>();
      disconnected = false;
      constructor(private readonly callback: IntersectionObserverCallback) {
        observers.push(this);
      }
      report() {
        if (this.disconnected) return;
        const visible = [...this.targets].filter(
          (target) => target.isConnected,
        );
        if (!visible.length) return;
        this.callback(
          visible.map(
            (target) =>
              ({
                target,
                isIntersecting: true,
              }) as unknown as IntersectionObserverEntry,
          ),
          this as unknown as IntersectionObserver,
        );
      }
      observe(target: Element) {
        if (target.classList.contains("load-more-marker"))
          this.targets.add(target);
      }
      disconnect() {
        this.disconnected = true;
        this.targets.clear();
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [];
    },
  );
  const scrollToTheEnd = async () => {
    await act(async () => {
      for (const observer of observers) observer.report();
    });
  };
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  expect(await screen.findByText("3 of 6 loaded")).toBeVisible();

  await user.click(
    await screen.findByRole("button", { name: "Play clip-1.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Back to results" }),
  );
  expect(await screen.findByText("3 of 6 loaded")).toBeVisible();

  await scrollToTheEnd();

  expect(await screen.findByText("6 of 6 loaded")).toBeVisible();
  expect(
    await screen.findByRole("button", { name: "Play clip-6.mp4" }),
  ).toBeVisible();
});

test("returns to where the results were scrolled to after a video", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `clip-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 3,
        totalPages: 1,
        results,
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip-2.mp4" });
    return Promise.resolve();
  });
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  const focusSearchField = vi.spyOn(HTMLInputElement.prototype, "focus");
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  // How far down the list the viewer was when they picked a video out of it.
  vi.stubGlobal("scrollY", 1200);
  await user.click(
    await screen.findByRole("button", { name: "Play clip-2.mp4" }),
  );
  // What a browser does once the list unmounts: the document is only as tall as
  // the player, so the offset is clamped away. Whatever the app puts the viewer
  // back at has to have been remembered before this point.
  vi.stubGlobal("scrollY", 0);
  await user.click(
    await screen.findByRole("button", { name: "Back to results" }),
  );
  expect(
    await screen.findByRole("button", { name: "Play clip-2.mp4" }),
  ).toBeVisible();

  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1200 }));
  // Claiming the search field for the next search must not undo that: the field
  // is above everything the viewer scrolled past.
  expect(focusSearchField).toHaveBeenCalledWith({ preventScroll: true });
  focusSearchField.mockRestore();
});

test("newly opened results start at the top after playback", async () => {
  const searched = {
    query: "clip",
    page: 1,
    pageSize: 24 as const,
    totalResults: 3,
    totalPages: 1,
    results: [1, 2, 3].map((number) => ({
      id: `video-${number}`,
      fileName: `clip-${number}.mp4`,
      extension: "mp4",
    })),
  };
  const opened = {
    query: "path:/Videos/shoots",
    page: 1,
    pageSize: 24 as const,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-9", fileName: "clip.mp4", extension: "mp4" }],
  };
  openMock.mockResolvedValue("/Videos/shoots");
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(searched);
    if (command === "open_folder") return Promise.resolve(opened);
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    return Promise.resolve();
  });
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  vi.stubGlobal("scrollY", 1200);
  await user.click(
    await screen.findByRole("button", { name: "Play clip-2.mp4" }),
  );
  vi.stubGlobal("scrollY", 0);
  await user.click(
    await screen.findByRole("button", { name: "Back to results" }),
  );
  await screen.findByRole("button", { name: "Play clip-2.mp4" });
  scrollTo.mockClear();

  await user.click(await screen.findByRole("button", { name: "Open folder" }));
  expect(await screen.findByLabelText("Playing clip.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  await screen.findByDisplayValue("path:/Videos/shoots");

  // The old search's offset must not follow into the new results.
  expect(scrollTo).not.toHaveBeenCalledWith(
    expect.objectContaining({ top: 1200 }),
  );
});

test("loads the next search page only when a lazy playlist reaches it", async () => {
  const firstPage = Array.from({ length: 24 }, (_, index) => ({
    id: `video-${index + 1}`,
    fileName: `clip-${index + 1}.mp4`,
    extension: "mp4",
  }));
  const last = { id: "video-25", fileName: "clip-25.mp4", extension: "mp4" };
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      const request = (args as { request: { page: number } }).request;
      return Promise.resolve(
        request.page === 1
          ? {
              query: "clip",
              page: 1,
              pageSize: 24,
              totalResults: 25,
              totalPages: 2,
              results: firstPage,
            }
          : {
              query: "clip",
              page: 2,
              pageSize: 24,
              totalResults: 25,
              totalPages: 2,
              results: [last],
            },
      );
    }
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  invokeMock.mockClear();
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  const playlist = await screen.findByRole("complementary", {
    name: "Playlist",
  });
  expect(playlist.querySelectorAll("li")).toHaveLength(24);
  expect(screen.getByText("Playlist video 1 of 24+")).toBeVisible();
  expect(invokeMock).not.toHaveBeenCalledWith(
    "search_videos",
    expect.objectContaining({ request: expect.objectContaining({ page: 2 }) }),
  );

  await user.click(screen.getByRole("button", { name: "clip-24.mp4" }));
  const next = screen.getByRole("button", { name: "Next video" });
  expect(next).toHaveAttribute("aria-keyshortcuts", "PageDown");
  fireEvent.keyDown(window, { key: "PageDown" });
  expect(await screen.findByLabelText("Playing clip-25.mp4")).toBeVisible();
  expect(playlist.querySelectorAll("li")).toHaveLength(25);
  expect(screen.getByText("Playlist video 25 of 25")).toBeVisible();
});

test("playlist mode advances through every search result", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-2.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-3.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  const first = await screen.findByLabelText("Playing playlist-1.mp4");
  expect(screen.getByText("Playlist video 1 of 3")).toBeVisible();
  fireEvent.ended(first);
  const second = await screen.findByLabelText("Playing playlist-2.mp4");
  expect(screen.getByText("Playlist video 2 of 3")).toBeVisible();
  fireEvent.ended(second);
  const third = await screen.findByLabelText("Playing playlist-3.mp4");
  expect(screen.getByText("Playlist video 3 of 3")).toBeVisible();
  fireEvent.ended(third);

  // The end of the last entry wraps round to the first rather than stopping.
  expect(await screen.findByLabelText("Playing playlist-1.mp4")).toBeVisible();
  expect(screen.getByText("Playlist video 1 of 3")).toBeVisible();
  expect(invokeMock).toHaveBeenLastCalledWith("prepare_video", {
    resultId: "video-1",
  });
});

test("opens the playlist drawer and plays a selected playlist item", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-3.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  const toggle = screen.getByRole("button", { name: "Playlist 3" });
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("complementary", { name: "Playlist" })).toBeVisible();
  expect(
    screen.getByRole("button", { name: "playlist-1.mp4" }),
  ).toHaveAttribute("aria-current", "true");

  await user.click(toggle);
  expect(
    screen.queryByRole("complementary", { name: "Playlist" }),
  ).not.toBeInTheDocument();
  await user.click(toggle);
  await user.click(screen.getByRole("button", { name: "playlist-3.mp4" }));

  expect(await screen.findByLabelText("Playing playlist-3.mp4")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "playlist-3.mp4" }),
  ).toHaveAttribute("aria-current", "true");
});

test("keeps the chosen playback speed when the playlist advances", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-2.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  const first = await screen.findByLabelText("Playing playlist-1.mp4");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Playback speed" }),
    "1.5",
  );
  expect(first).toHaveProperty("playbackRate", 1.5);

  fireEvent.ended(first);
  const second = await screen.findByLabelText("Playing playlist-2.mp4");
  fireEvent.loadedMetadata(second);

  // Choosing a speed is a decision about the sitting, not about one file.
  expect(screen.getByRole("combobox", { name: "Playback speed" })).toHaveValue(
    "1.5",
  );
  expect(second).toHaveProperty("playbackRate", 1.5);
});

test("re-applies the chosen playback speed to the next native video", async () => {
  const results = [1, 2].map((number) => ({
    id: `native-${number}`,
    fileName: `native-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results,
      });
    }
    if (command === "prepare_video") {
      const resultId = (args as { resultId: string }).resultId;
      return Promise.resolve({
        filePath: `/Videos/${resultId}.mp4`,
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  await screen.findByLabelText("Playing native-1.mp4");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Playback speed" }),
    "1.5",
  );
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_speed", { speed: 1.5 }),
  );

  invokeMock.mockClear();
  await user.click(screen.getByRole("button", { name: "Next video" }));
  await screen.findByLabelText("Playing native-2.mp4");

  // mpv starts every file at 1x, so the retained speed has to be sent again.
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_speed", { speed: 1.5 }),
  );
  expect(screen.getByRole("combobox", { name: "Playback speed" })).toHaveValue(
    "1.5",
  );
});

test("stays fullscreen when the playlist advances to the next video", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-1.mp4" })
    .mockResolvedValueOnce({ filePath: "/Videos/playlist-2.mp4" });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
    await user.click(await screen.findByRole("button", { name: "Play all" }));
    const first = await screen.findByLabelText("Playing playlist-1.mp4");
    await enterFullscreen(user);
    const shell = document.querySelector(".player-shell");
    expect(
      screen.getByRole("button", { name: "Exit fullscreen" }),
    ).toBeVisible();

    fireEvent.ended(first);
    await screen.findByLabelText("Playing playlist-2.mp4");

    // The browser drops out of fullscreen the moment the element it promoted
    // leaves the document, so the shell has to outlive the video inside it.
    expect(document.querySelector(".player-shell")).toBe(shell);
    expect(
      screen.getByRole("button", { name: "Exit fullscreen" }),
    ).toBeVisible();
  } finally {
    reportFullscreen(false);
  }
});

test("keeps the fullscreen information mode when autoplay advances", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const user = await playForFullscreen(["clip-1.mp4", "clip-2.mp4"]);
    await enterFullscreen(user);
    const controls = await screen.findByLabelText("Video controls");
    act(() => void vi.advanceTimersByTime(3_000));
    expect(controls).toHaveClass("idle");

    fireEvent.ended(await screen.findByLabelText("Playing clip-1.mp4"));
    await screen.findByLabelText("Playing clip-2.mp4");
    expect(controls).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    vi.useRealTimers();
  }
});

test("hides the native surface when opening a video fails", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "broken",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "broken-video", fileName: "broken.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/broken.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "load_native_video") {
      return Promise.reject(new Error("The video file is empty."));
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "broken{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play broken.mp4" }),
  );

  // GTK places native video above the WebView. Once native playback reports an
  // error, leaving that surface visible makes it cover the error view (and the
  // results shown after Back) at its last, cropped position.
  expect(
    await screen.findByRole("heading", {
      name: "This video could not be played",
    }),
  ).toBeVisible();
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      visible: false,
    }),
  );
  expect(invokeMock).toHaveBeenCalledWith("stop_native_video");
});

test("keeps the native surface hidden after playback fails mid-file", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "broken",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "broken-video", fileName: "broken.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/broken.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    // An empty file loads, so the surface is already up and cropped by the time
    // the engine admits it has nothing to show.
    if (command === "native_playback_state") {
      return Promise.reject(new Error("Rendering the video failed."));
    }
    return Promise.resolve();
  });
  const boxes = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: Element) {
      const box = (left: number, top: number, width: number, height: number) =>
        ({
          x: left,
          y: top,
          top,
          left,
          right: left + width,
          bottom: top + height,
          width,
          height,
        }) as DOMRect;
      if (this.classList.contains("native-video")) return box(0, 60, 800, 340);
      if (this.classList.contains("player-controls"))
        return box(0, 320, 800, 80);
      if (this.classList.contains("playlist-drawer"))
        return box(560, 0, 240, 400);
      return box(0, 0, 0, 0);
    });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "broken{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play broken.mp4" }),
    );
    await screen.findByLabelText("Playing broken.mp4");
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 60,
        width: 560,
        height: 260,
        visible: true,
      }),
    );
    await screen.findByRole("heading", {
      name: "This video could not be played",
    });
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        visible: false,
      }),
    );

    // The error view has no surface to measure, so anything still watching for
    // a new size would hand the hidden layer bounds of its own invention and
    // put it back over the view — the position the report describes.
    invokeMock.mockClear();
    act(() => void fireEvent(window, new Event("resize")));
    await Promise.resolve();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: true }),
    );
    // Nothing is playing any more either, so the failed engine stops being
    // asked how far along it is.
    expect(invokeMock).not.toHaveBeenCalledWith(
      "native_playback_state",
      undefined,
    );
  } finally {
    boxes.mockRestore();
  }
});

test("keeps native video clear of the player controls and playlist drawer", async () => {
  const results = [1, 2].map((number) => ({
    id: `native-${number}`,
    fileName: `native-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results,
      });
    }
    if (command === "prepare_video") {
      const resultId = (args as { resultId: string }).resultId;
      return Promise.resolve({
        filePath: `/Videos/${resultId}.mp4`,
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  // jsdom has no layout, so the player is handed the geometry a real window
  // would have: an 800x400 picture, the overlay along the bottom 80px and the
  // drawer down the right-hand 240px.
  const layout: Record<string, Partial<DOMRect>> = {
    "native-video": {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 800,
      bottom: 400,
      width: 800,
      height: 400,
    },
    "player-controls": {
      x: 0,
      y: 320,
      top: 320,
      left: 0,
      right: 800,
      bottom: 400,
      width: 800,
      height: 80,
    },
    "playlist-drawer": {
      x: 560,
      y: 0,
      top: 0,
      left: 560,
      right: 800,
      bottom: 400,
      width: 240,
      height: 400,
    },
  };
  const boxes = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: Element) {
      const named = Object.keys(layout).find((name) =>
        this.classList.contains(name),
      );
      const empty = {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
      };
      return { ...empty, ...(named ? layout[named] : {}) } as DOMRect;
    });
  const user = userEvent.setup();
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "native{Enter}");
    await user.click(await screen.findByRole("button", { name: "Play all" }));
    await screen.findByLabelText("Playing native-1.mp4");

    expect(screen.getByRole("button", { name: "Playlist 2" })).toBeVisible();
    // GTK composites the mpv surface above the WebView whatever the z-index
    // says, so the controls and drawer are only visible on Linux if the
    // surface stops short of them.
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 560,
        height: 320,
        visible: true,
      }),
    );

    // Closing the drawer has to hand that strip back, or the picture stays
    // cropped for the rest of playback.
    invokeMock.mockClear();
    await user.click(screen.getByRole("button", { name: "Playlist 2" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 800,
        height: 320,
        visible: true,
      }),
    );
  } finally {
    boxes.mockRestore();
  }
});

test("hides the native surface while a tag popover is open", async () => {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "native-1", fileName: "native-1.mp4", extension: "mp4" },
        ],
      });
    if (command === "prepare_video")
      return Promise.resolve({
        filePath: `/Videos/${(args as { resultId: string }).resultId}.mp4`,
        playbackBackend: "native",
      });
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state")
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    if (command === "get_top_tags") return Promise.resolve([]);
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native-1.mp4" }),
  );
  await screen.findByLabelText("Playing native-1.mp4");

  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "y" });
  await screen.findByRole("group", { name: "Common tags" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: false }),
    ),
  );
  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: true }),
    ),
  );
});

test("hides the native surface while the Add-ons menu is open", async () => {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          { id: "native-1", fileName: "native-1.mp4", extension: "mp4" },
        ],
      });
    }
    if (command === "prepare_video") {
      const resultId = (args as { resultId: string }).resultId;
      return Promise.resolve({
        filePath: `/Videos/${resultId}.mp4`,
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  matchingAddonActionsMock.mockResolvedValue({
    actions: [
      {
        addonId: "tiktok",
        actionId: "creator-search",
        label: "Toka search",
        effects: ["New Toka window"],
      },
    ],
    errors: [],
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native-1.mp4" }),
  );
  await screen.findByLabelText("Playing native-1.mp4");
  const addons = await screen.findByRole("button", { name: "Add-ons" });

  // GTK composites the mpv surface above the WebView, so a menu drawn over the
  // picture is invisible on Linux unless the surface is hidden while it's open.
  invokeMock.mockClear();
  await user.click(addons);
  await screen.findByRole("menu", { name: "Add-ons" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: false }),
    ),
  );

  invokeMock.mockClear();
  fireEvent.keyDown(screen.getByRole("menu", { name: "Add-ons" }), {
    key: "Escape",
  });
  await waitFor(() =>
    expect(screen.queryByRole("menu", { name: "Add-ons" })).toBeNull(),
  );
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: true }),
    ),
  );

  // Clicking away closes it too, and the picture has to come back then as well.
  await user.click(addons);
  await screen.findByRole("menu", { name: "Add-ons" });
  invokeMock.mockClear();
  fireEvent.pointerDown(document.body);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "set_native_video_bounds",
      expect.objectContaining({ visible: true }),
    ),
  );
});

test("hands the fullscreen native surface everything but the scrubber sliver", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const results = [1, 2].map((number) => ({
    id: `native-${number}`,
    fileName: `native-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results,
      });
    }
    if (command === "prepare_video") {
      const resultId = (args as { resultId: string }).resultId;
      return Promise.resolve({
        filePath: `/Videos/${resultId}.mp4`,
        playbackBackend: "native",
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  // jsdom has no layout, so a 1200x800 fullscreen window is described here: the
  // stylesheet keeps the picture 6px clear of the bottom for the scrubber, the
  // collapsed overlay is exactly that sliver, and the full overlay is 96px tall.
  const box = (left: number, top: number, width: number, height: number) =>
    ({
      x: left,
      y: top,
      top,
      left,
      right: left + width,
      bottom: top + height,
      width,
      height,
    }) as DOMRect;
  const boxes = vi
    .spyOn(Element.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: Element) {
      if (this.classList.contains("native-video")) return box(0, 0, 1200, 794);
      if (this.classList.contains("player-controls")) {
        return this.classList.contains("idle")
          ? box(0, 794, 1200, 6)
          : box(0, 704, 1200, 96);
      }
      // Path and clock share one row along the bottom, so the overlay costs the
      // picture a single strip rather than one at each end.
      if (this.classList.contains("fullscreen-info"))
        return box(16, 760, 1168, 18);
      if (this.classList.contains("playlist-drawer"))
        return box(920, 0, 280, 800);
      return box(0, 0, 0, 0);
    });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(<App />);

  try {
    await user.type(screen.getByRole("searchbox"), "native{Enter}");
    await user.click(await screen.findByRole("button", { name: "Play all" }));
    await screen.findByLabelText("Playing native-1.mp4");
    await enterFullscreen(user);

    // GTK composites the mpv surface above the WebView whatever the z-index
    // says, so anything the overlay draws is only seen on Linux if the surface
    // stops short of it. The controls are hidden; the path and the clock share
    // one row, so the picture keeps its whole top and stops above that row.
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 1200,
        height: 760,
        visible: true,
      }),
    );

    // Turning the overlay off hands that strip back without changing the
    // selected information/scrubber mode.
    invokeMock.mockClear();
    act(() => void fireEvent.keyDown(window, { key: "i" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 1200,
        height: 794,
        visible: true,
      }),
    );

    // Bringing it back reserves its single bottom row again.
    invokeMock.mockClear();
    act(() => void fireEvent.keyDown(window, { key: "i" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 1200,
        height: 760,
        visible: true,
      }),
    );

    invokeMock.mockClear();
    movePointer(window.innerWidth - 1);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("set_native_video_bounds", {
        x: 0,
        y: 0,
        width: 920,
        height: 760,
        visible: true,
      }),
    );
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
  } finally {
    reportFullscreen(false);
    boxes.mockRestore();
    vi.useRealTimers();
  }
});

test("draws the heading controls without font-dependent glyphs", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/playlist-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  // A bare "←" is substituted from whichever font the system has for that
  // codepoint, which lands off the label's baseline on Linux.
  const back = await screen.findByRole("button", { name: "Back to results" });
  expect(back.querySelector("svg.back-arrow")).toBeInTheDocument();
  expect(back).not.toHaveTextContent("←");
  expect(back).toHaveTextContent("Back");

  for (const name of ["Previous video", "Next video"]) {
    expect(
      screen.getByRole("button", { name }).querySelector("svg.control-icon"),
    ).toBeInTheDocument();
  }
});

test("wraps playlist navigation at both ends", async () => {
  const results = [1, 2, 3].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/playlist.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  await screen.findByLabelText("Playing playlist-1.mp4");

  const previous = () => screen.getByRole("button", { name: "Previous video" });
  const next = () => screen.getByRole("button", { name: "Next video" });
  expect(previous()).toBeEnabled();
  expect(next()).toBeEnabled();

  // In the middle of a playlist both directions are available.
  fireEvent.keyDown(window, { key: "PageDown" });
  await screen.findByLabelText("Playing playlist-2.mp4");
  expect(previous()).toBeEnabled();
  expect(next()).toBeEnabled();

  fireEvent.keyDown(window, { key: "PageDown" });
  await screen.findByLabelText("Playing playlist-3.mp4");
  expect(previous()).toBeEnabled();
  expect(next()).toBeEnabled();

  fireEvent.keyDown(window, { key: "PageDown" });
  expect(await screen.findByLabelText("Playing playlist-1.mp4")).toBeVisible();

  fireEvent.keyDown(window, { key: "PageUp" });
  expect(await screen.findByLabelText("Playing playlist-3.mp4")).toBeVisible();
});

test("wraps every button label so the stylesheet can trim it", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `playlist-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "playlist",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/playlist-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "playlist{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  await screen.findByLabelText("Video controls");

  // A loose run of text in a flex row is an anonymous box the stylesheet cannot
  // reach, so its line box — descender space and all — is what gets centred,
  // and the label reads a few pixels above the icon beside it.
  const loose = [
    ...document.querySelectorAll<HTMLElement>(
      ".player-controls button, .back-button, .playlist-toggle",
    ),
  ]
    .filter((control) =>
      [...control.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
      ),
    )
    .map(
      (control) => control.getAttribute("aria-label") ?? control.textContent,
    );
  expect(loose).toEqual([]);

  for (const name of [
    "Back to results",
    /Skip back 5 seconds/,
    /Skip forward 5 seconds/,
    "Subtitles",
  ]) {
    expect(
      screen.getByRole("button", { name }).querySelector(".control-label"),
    ).toBeInTheDocument();
  }
  expect(
    screen
      .getByRole("button", { name: "Playlist 2" })
      .querySelector(".playlist-count .control-label"),
  ).toHaveTextContent("2");
});

test("native playlist advances when libmpv reports end of file", async () => {
  const results = [1, 2].map((number) => ({
    id: `native-${number}`,
    fileName: `native-${number}.mp4`,
    extension: "mp4",
  }));
  let loaded = "";
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results,
      });
    }
    if (command === "prepare_video") {
      const resultId = (args as { resultId: string }).resultId;
      return Promise.resolve({
        filePath: `/Videos/${resultId}.mp4`,
        playbackBackend: "native",
      });
    }
    if (command === "load_native_video") {
      loaded = String((args as { filePath: string }).filePath);
      return Promise.resolve();
    }
    if (command === "native_playback_state") {
      // Only the first file has run out, so the playlist has somewhere to go
      // and the test is not racing a second advance.
      const ended = loaded.includes("native-1");
      return Promise.resolve({
        duration: 30,
        currentTime: ended ? 28 : 1,
        paused: ended,
        ended,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  expect(await screen.findByLabelText("Playing native-1.mp4")).toBeVisible();
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: false,
    });
  });
  expect(
    await screen.findByLabelText(
      "Playing native-2.mp4",
      {},
      { timeout: 1_000 },
    ),
  ).toBeVisible();
  expect(screen.getByText("Playlist video 2 of 2")).toBeVisible();
});

test("hands the search results to another player installed on this computer", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `clip-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results,
      });
    }
    if (command === "open_in_external_player") return Promise.resolve(2);
    return Promise.resolve();
  });
  externalPlayersMock.mockResolvedValue([
    { command: "vlc", name: "VLC" },
    { command: "mpv", name: "mpv" },
  ]);
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  const chooser = await screen.findByRole("combobox", { name: "Video player" });
  expect(chooser).toHaveValue("vlc");
  await user.selectOptions(chooser, "mpv");
  await user.click(screen.getByRole("button", { name: "Open in player" }));

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_in_external_player", {
      player: "mpv",
      resultIds: ["video-1", "video-2"],
    }),
  );
});

test("opens the chosen player from its keyboard shortcut", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    }
    if (command === "open_in_external_player") return Promise.resolve(1);
    return Promise.resolve();
  });
  externalPlayersMock.mockResolvedValue([{ command: "vlc", name: "VLC" }]);
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  const open = await screen.findByRole("button", { name: "Open in player" });
  expect(open).toHaveAttribute("aria-keyshortcuts", "Ctrl+O");

  // The search field holds the keyboard on this screen, so a bare letter would
  // be typed into it rather than reaching the app.
  const field = screen.getByRole("searchbox");
  fireEvent.keyDown(field, { key: "o", ctrlKey: true });
  expect(field).toHaveValue("clip");

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_in_external_player", {
      player: "vlc",
      resultIds: ["video-1"],
    }),
  );
});

// The Ubuntu launcher raises the Toka that is already running rather than
// starting another, so asking for a second one has to be possible from inside
// the first.
test("starts a second Toka from the control and from Ctrl+N", async () => {
  const user = userEvent.setup();
  render(<App />);

  const control = screen.getByRole("button", { name: "New window" });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Ctrl+N");
  expect(control.querySelector(".key-hint")).toHaveTextContent("Ctrl+N");

  await user.click(control);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_new_window"),
  );

  // The search field holds the keyboard on this screen, so a bare letter would
  // be typed into it rather than reaching the app.
  invokeMock.mockClear();
  const field = screen.getByRole("searchbox");
  fireEvent.keyDown(field, { key: "n", ctrlKey: true });
  expect(field).toHaveValue("");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_new_window"),
  );
});

test("opens a new window from Ctrl+N while a video is playing", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Video controls");

  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "n", ctrlKey: true });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_new_window"),
  );

  invokeMock.mockClear();
  await user.click(screen.getByRole("button", { name: "New window" }));
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_new_window"),
  );

  // Ctrl+Shift+N opens the video's folder instead, never a blank window.
  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "n", ctrlKey: true, shiftKey: true });
  expect(invokeMock).not.toHaveBeenCalledWith("open_new_window");
});

// Watching one video is often the way into the rest of its folder: a second
// Toka launched on that folder plays them all, leaving this one where it was.
test("opens the playing video's folder in a new Toka from the control and from Ctrl+Shift+N", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Video controls");

  const control = screen.getByRole("button", {
    name: "Open folder in new window",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+N");
  expect(control.querySelector(".key-hint")).toHaveTextContent("Ctrl+Shift+N");
  expect(control.querySelector("svg")).not.toBeNull();

  invokeMock.mockClear();
  await user.click(control);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_folder_in_new_window", {
      resultId: "video-1",
    }),
  );

  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "N", ctrlKey: true, shiftKey: true });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("open_folder_in_new_window", {
      resultId: "video-1",
    }),
  );
  expect(invokeMock).not.toHaveBeenCalledWith("open_new_window");
});

test("says why the playing video's folder could not be opened", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    if (command === "open_folder_in_new_window")
      return Promise.reject(new Error("Another Toka could not be started."));
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Open folder in new window" }),
  );

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Another Toka could not be started.",
  );
});

// A folder up from the video often holds the other folders worth browsing: a
// second Toka launched there shows them all, leaving this one where it was.
test("opens the playing video's parent folder in a new Toka from the control and from Ctrl+Shift+P", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Video controls");

  const control = screen.getByRole("button", {
    name: "Open parent folder in new window",
  });
  expect(control).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+P");
  expect(control.querySelector(".key-hint")).toHaveTextContent("Ctrl+Shift+P");
  expect(control.querySelector("svg")).not.toBeNull();

  invokeMock.mockClear();
  await user.click(control);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "open_parent_folder_in_new_window",
      {
        resultId: "video-1",
      },
    ),
  );

  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "open_parent_folder_in_new_window",
      {
        resultId: "video-1",
      },
    ),
  );
  expect(invokeMock).not.toHaveBeenCalledWith("open_new_window");
  expect(invokeMock).not.toHaveBeenCalledWith("open_folder_in_new_window", {
    resultId: "video-1",
  });
});

test("says why the playing video's parent folder could not be opened", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    if (command === "open_parent_folder_in_new_window")
      return Promise.reject(new Error("Another Toka could not be started."));
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Open parent folder in new window",
    }),
  );

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Another Toka could not be started.",
  );
});

// The error names the video that failed; moving on clears it rather than
// pinning the old complaint beside the next video.
test("clears the parent-folder error when playback advances", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results: [
          { id: "video-1", fileName: "clip-1.mp4", extension: "mp4" },
          { id: "video-2", fileName: "clip-2.mp4", extension: "mp4" },
        ],
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    if (command === "open_parent_folder_in_new_window")
      return Promise.reject(new Error("Another Toka could not be started."));
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-1.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Open parent folder in new window",
    }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Another Toka could not be started.",
  );

  await user.click(screen.getByRole("button", { name: "Next video" }));
  expect(await screen.findByLabelText("Playing clip-2.mp4")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

// A parent-folder request still in flight when playback advances belongs to
// the old video: its late failure must not accuse the new one.
test("drops a parent-folder failure that lands after advancing", async () => {
  let rejectOpen!: (reason: Error) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos")
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results: [
          { id: "video-1", fileName: "clip-1.mp4", extension: "mp4" },
          { id: "video-2", fileName: "clip-2.mp4", extension: "mp4" },
        ],
      });
    if (command === "prepare_video")
      return Promise.resolve({ filePath: "/Videos/clip.mp4" });
    if (command === "open_parent_folder_in_new_window")
      return new Promise<never>(
        (_, reject) => (rejectOpen = () => reject(new Error("Too slow."))),
      );
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip-1.mp4" }),
  );
  await user.click(
    await screen.findByRole("button", {
      name: "Open parent folder in new window",
    }),
  );
  await user.click(screen.getByRole("button", { name: "Next video" }));
  expect(await screen.findByLabelText("Playing clip-2.mp4")).toBeVisible();

  await act(async () => rejectOpen(new Error("Too slow.")));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("opens the current video's add-ons and runs one from Ctrl+Shift+A", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "tiktok",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "2026-10-10_@sometiktoker_18938383490812348343.mp4",
            extension: "mp4",
          },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/2026-10-10_@sometiktoker_18938383490812348343.mp4",
        playbackBackend: "web",
      });
    }
    return Promise.resolve();
  });
  matchingAddonActionsMock.mockResolvedValue({
    actions: [
      {
        addonId: "tiktok",
        actionId: "creator-search",
        label: "Toka search",
        effects: ["New Toka window"],
      },
      {
        addonId: "tiktok",
        actionId: "creator-profile",
        label: "Tiktok profile",
        effects: ["tiktok.com"],
      },
    ],
    errors: [],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "tiktok{Enter}");
  await user.click(
    await screen.findByRole("button", {
      name: "Play 2026-10-10_@sometiktoker_18938383490812348343.mp4",
    }),
  );

  const addons = await screen.findByRole("button", { name: "Add-ons" });
  expect(addons).toHaveAttribute("aria-keyshortcuts", "Ctrl+Shift+A");
  expect(addons.querySelector(".key-hint")).toHaveTextContent("Ctrl+Shift+A");
  fireEvent.keyDown(window, { key: "a", ctrlKey: true, shiftKey: true });

  const menu = await screen.findByRole("menu", { name: "Add-ons" });
  expect(menu).toHaveTextContent("Toka search");
  expect(menu).toHaveTextContent("New Toka window");
  expect(menu).toHaveTextContent("Tiktok profile");
  expect(menu).toHaveTextContent("tiktok.com");
  const action = screen.getByRole("menuitem", {
    name: /Toka search/,
  });
  await waitFor(() => expect(action).toHaveFocus());

  fireEvent.keyDown(action, { key: "a", ctrlKey: true, shiftKey: true });
  expect(
    screen.queryByRole("menu", { name: "Add-ons" }),
  ).not.toBeInTheDocument();
  expect(addons).toHaveFocus();

  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const tabAction = await screen.findByRole("menuitem", {
    name: /Toka search/,
  });
  await waitFor(() => expect(tabAction).toHaveFocus());
  const profileTabAction = await screen.findByRole("menuitem", {
    name: /Tiktok profile/,
  });
  fireEvent.keyDown(tabAction, { key: "Tab" });
  await waitFor(() => expect(profileTabAction).toHaveFocus());
  expect(screen.queryByRole("menu", { name: "Add-ons" })).toBeInTheDocument();
  fireEvent.keyDown(profileTabAction, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(tabAction).toHaveFocus());
  expect(screen.queryByRole("menu", { name: "Add-ons" })).toBeInTheDocument();

  fireEvent.keyDown(tabAction, { key: "Escape" });
  expect(
    screen.queryByRole("menu", { name: "Add-ons" }),
  ).not.toBeInTheDocument();
  expect(addons).toHaveFocus();

  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const selectedAction = await screen.findByRole("menuitem", {
    name: /Toka search/,
  });
  await waitFor(() => expect(selectedAction).toHaveFocus());
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("run_addon_action", {
      resultId: "video-1",
      addonId: "tiktok",
      actionId: "creator-search",
    }),
  );

  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const profileAction = await screen.findByRole("menuitem", {
    name: /Tiktok profile/,
  });
  await waitFor(() =>
    expect(screen.getByRole("menuitem", { name: /Toka search/ })).toHaveFocus(),
  );
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(profileAction).toHaveFocus());
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("run_addon_action", {
      resultId: "video-1",
      addonId: "tiktok",
      actionId: "creator-profile",
    }),
  );

  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const numbered = await screen.findByRole("menuitem", {
    name: /Tiktok profile/,
  });
  expect(numbered).toHaveAttribute("aria-keyshortcuts", "2");
  expect(screen.getByRole("menuitem", { name: /Toka search/ })).toHaveAttribute(
    "aria-keyshortcuts",
    "1",
  );
  invokeMock.mockClear();
  fireEvent.keyDown(window, { key: "3" });
  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  fireEvent.keyDown(window, { key: "1", shiftKey: true });
  expect(invokeMock).not.toHaveBeenCalledWith(
    "run_addon_action",
    expect.anything(),
  );
  fireEvent.keyDown(window, { key: "1" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("run_addon_action", {
      resultId: "video-1",
      addonId: "tiktok",
      actionId: "creator-search",
    }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("menu", { name: "Add-ons" }),
    ).not.toBeInTheDocument(),
  );
  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const second = await screen.findByRole("menuitem", {
    name: /Tiktok profile/,
  });
  invokeMock.mockClear();
  fireEvent.keyDown(second, { key: "2" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("run_addon_action", {
      resultId: "video-1",
      addonId: "tiktok",
      actionId: "creator-profile",
    }),
  );
});

test("Tab cycles the add-on menu forward and Shift+Tab cycles it back", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "tiktok",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [
          {
            id: "video-1",
            fileName: "2026-10-10_@sometiktoker_18938383490812348343.mp4",
            extension: "mp4",
          },
        ],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/2026-10-10_@sometiktoker_18938383490812348343.mp4",
        playbackBackend: "web",
      });
    }
    return Promise.resolve();
  });
  matchingAddonActionsMock.mockResolvedValue({
    actions: [
      {
        addonId: "tiktok",
        actionId: "creator-search",
        label: "Toka search",
        effects: ["New Toka window"],
      },
      {
        addonId: "tiktok",
        actionId: "creator-middle",
        label: "Middle action",
        effects: ["tiktok.com"],
      },
      {
        addonId: "tiktok",
        actionId: "creator-profile",
        label: "Tiktok profile",
        effects: ["tiktok.com"],
      },
    ],
    errors: [],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "tiktok{Enter}");
  await user.click(
    await screen.findByRole("button", {
      name: "Play 2026-10-10_@sometiktoker_18938383490812348343.mp4",
    }),
  );

  const addons = await screen.findByRole("button", { name: "Add-ons" });
  fireEvent.keyDown(addons, { key: "a", ctrlKey: true, shiftKey: true });
  const first = await screen.findByRole("menuitem", { name: /Toka search/ });
  const middle = await screen.findByRole("menuitem", {
    name: /Middle action/,
  });
  const last = await screen.findByRole("menuitem", { name: /Tiktok profile/ });
  await waitFor(() => expect(first).toHaveFocus());

  // Forward Tab walks the whole menu and wraps back to the start.
  fireEvent.keyDown(first, { key: "Tab" });
  await waitFor(() => expect(middle).toHaveFocus());
  fireEvent.keyDown(middle, { key: "Tab" });
  await waitFor(() => expect(last).toHaveFocus());
  fireEvent.keyDown(last, { key: "Tab" });
  await waitFor(() => expect(first).toHaveFocus());

  // Shift+Tab walks back one step at a time and wraps at the start.
  fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(last).toHaveFocus());
  fireEvent.keyDown(last, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(middle).toHaveFocus());
  fireEvent.keyDown(middle, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(first).toHaveFocus());
  expect(screen.queryByRole("menu", { name: "Add-ons" })).toBeInTheDocument();
});

test("keeps unmatched add-ons disabled and shows load failures in their menu", async () => {
  const result = {
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 2,
    totalPages: 1,
    results: [
      { id: "video-1", fileName: "clip.mp4", extension: "mp4" },
      { id: "video-2", fileName: "other.mp4", extension: "mp4" },
    ],
  };
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(result);
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/clip.mp4",
        playbackBackend: "web",
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );

  const unmatched = await screen.findByRole("button", { name: "Add-ons" });
  await waitFor(() => expect(unmatched).toBeDisabled());
  expect(matchingAddonActionsMock).toHaveBeenCalledWith("video-1");

  matchingAddonActionsMock.mockResolvedValue({
    actions: [],
    errors: ["broken.json: invalid JSON"],
  });
  await user.click(screen.getByRole("button", { name: "Next video" }));
  await waitFor(() => expect(unmatched).toBeEnabled());
  await user.click(unmatched);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "broken.json: invalid JSON",
  );
});

test("says why a second Toka could not be started", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "open_new_window")
      return Promise.reject(new Error("Another Toka could not be started."));
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);

  await user.click(screen.getByRole("button", { name: "New window" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Another Toka could not be started.",
  );
});

test("says nothing about other players when this computer has none", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  expect(await screen.findByText("1 video")).toBeVisible();

  expect(
    screen.queryByRole("button", { name: "Open in player" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("combobox", { name: "Video player" }),
  ).not.toBeInTheDocument();
});

// Search and playback are separate modes, so each transition mounts the
// screen that owns the keyboard and its focus target.
test("focuses the search field on startup and on every return from a video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);

  const field = screen.getByRole("searchbox");
  expect(field).toHaveFocus();

  await user.type(field, "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  await screen.findByLabelText("Playing clip.mp4");
  expect(field).not.toHaveFocus();

  await user.click(screen.getByRole("button", { name: "Back to results" }));
  const returnedField = await screen.findByRole("searchbox");
  await waitFor(() => expect(returnedField).toHaveFocus());
  // Typing goes straight into the field, with nothing else to click first.
  await user.keyboard("second");
  expect(returnedField).toHaveValue("clipsecond");
});

// Aspect deliberately ignores rotation: some players apply an override
// sideways once a video is turned, which makes the control unpredictable. A
// CSS aspect-ratio is a layout property and `rotate()` a post-layout
// transform, so the web path gets that for free; mpv applies
// `video-aspect-override` to the source before `video-rotate`, so does it.
test("cycles the picture through common aspect ratios and back to auto", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");

  const control = screen.getByRole("button", { name: "Aspect ratio: auto" });
  expect(control).toHaveAttribute("aria-keyshortcuts", "A");
  expect(video).not.toHaveStyle({ aspectRatio: "16 / 9" });
  // The shape the picture is in is written on the control, the way the skip
  // step is, so cycling says what it landed on rather than only what it did.
  expect(control).toHaveTextContent("auto");

  await user.click(control);
  expect(
    screen.getByRole("button", { name: "Aspect ratio: 16:9" }),
  ).toHaveTextContent("16:9");
  expect(video).toHaveStyle({ aspectRatio: "16 / 9", objectFit: "fill" });

  // Rotating must not change which way the override is applied.
  await user.click(screen.getByRole("button", { name: "Rotate right" }));
  expect(video).toHaveStyle({
    aspectRatio: "16 / 9",
    transform: "rotate(90deg)",
  });

  // The rest of the cycle, each stop naming itself: the tall shapes a phone
  // records in, then the wide ones a film is cut for.
  const rest = [
    ["4:3", "4 / 3"],
    ["1:1", "1 / 1"],
    ["3:4", "3 / 4"],
    ["9:16", "9 / 16"],
    ["21:9", "21 / 9"],
    ["2.39:1", "2.39 / 1"],
  ];
  for (const [label, ratio] of rest) {
    fireEvent.keyDown(window, { key: "a" });
    expect(
      screen.getByRole("button", { name: `Aspect ratio: ${label}` }),
    ).toHaveTextContent(label);
    expect(video).toHaveStyle({ aspectRatio: ratio });
  }

  // Back where it started, with the browser choosing the shape again.
  fireEvent.keyDown(window, { key: "a" });
  expect(
    screen.getByRole("button", { name: "Aspect ratio: auto" }),
  ).toHaveTextContent("auto");
  expect(video).not.toHaveStyle({ objectFit: "fill" });
});

test("sends the chosen aspect ratio to native playback", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "native.mkv", extension: "mkv" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 1,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mkv" }),
  );
  await screen.findByLabelText("Playing native.mkv");

  await user.click(screen.getByRole("button", { name: "Aspect ratio: auto" }));
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_video_aspect", {
      ratio: 16 / 9,
    }),
  );

  // The decimal shape reaches mpv as the number it stands for rather than as
  // the text it is written with.
  for (let step = 0; step < 6; step += 1)
    fireEvent.keyDown(window, { key: "a" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_video_aspect", {
      ratio: 2.39,
    }),
  );

  // Auto hands the shape back to mpv rather than pinning it to the last value.
  fireEvent.keyDown(window, { key: "a" });
  await waitFor(() => {
    const ratios = invokeMock.mock.calls
      .filter(([command]) => command === "set_native_video_aspect")
      .map(([, args]) => (args as { ratio: number }).ratio);
    expect(ratios.at(-1)).toBe(-1);
  });
});

// Seeking starts from the last requested position, so two presses made before
// the backend reports a new time still add up to ten seconds.
test("seeks by five seconds per arrow press in either direction", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  Object.defineProperty(video, "duration", { configurable: true, value: 3600 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 1000,
  });
  fireEvent.timeUpdate(video);

  const skipBack = screen.getByRole("button", {
    name: /Skip back 5 seconds/,
  });
  const skipForward = screen.getByRole("button", {
    name: /Skip forward 5 seconds/,
  });
  expect(skipBack).toHaveAttribute(
    "aria-keyshortcuts",
    "ArrowLeft Shift+ArrowLeft Alt+ArrowLeft",
  );
  expect(skipBack.querySelector(".key-hint")).toHaveTextContent(
    "←/Shift+←/Alt+←",
  );
  expect(skipForward).toHaveAttribute(
    "aria-keyshortcuts",
    "ArrowRight Shift+ArrowRight Alt+ArrowRight",
  );
  expect(skipForward.querySelector(".key-hint")).toHaveTextContent(
    "→/Shift+→/Alt+→",
  );

  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(video).toHaveProperty("currentTime", 1005);
  expect(screen.getByRole("status")).toHaveTextContent("+5s · 16:45");
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(video).toHaveProperty("currentTime", 1010);
  expect(screen.getAllByRole("status")).toHaveLength(1);
  expect(screen.getByRole("status")).toHaveTextContent("+5s · 16:50");
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(video).toHaveProperty("currentTime", 1005);
  expect(screen.getByRole("status")).toHaveTextContent("−5s · 16:45");
  await user.click(skipBack);
  expect(video).toHaveProperty("currentTime", 1000);
  expect(screen.getByRole("status")).toHaveTextContent("−5s · 16:40");
});

test("repeated seeks replace one feedback overlay and restart its timer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    invokeMock
      .mockResolvedValueOnce({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      })
      .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    const video = await screen.findByLabelText("Playing clip.mp4");
    Object.defineProperty(video, "duration", {
      configurable: true,
      value: 120,
    });
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      writable: true,
      value: 30,
    });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);

    fireEvent.keyDown(window, { key: "ArrowRight" });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("+5s · 0:40");

    act(() => vi.advanceTimersByTime(1_999));
    expect(screen.getByRole("status")).toBeVisible();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

// VLC's A-B loop: one key marks where the range starts, another where it
// ends, and from then on only that stretch of the video plays.
test("marks a range with B and E and plays only that range", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = (await screen.findByLabelText(
    "Playing clip.mp4",
  )) as HTMLVideoElement;
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 10,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);

  const start = screen.getByRole("button", { name: "Mark range start" });
  expect(start).toHaveAttribute("aria-keyshortcuts", "B");
  expect(start.querySelector(".key-hint")).toHaveTextContent("B");
  const end = screen.getByRole("button", { name: "Mark range end" });
  expect(end).toHaveAttribute("aria-keyshortcuts", "E");
  expect(end.querySelector(".key-hint")).toHaveTextContent("E");
  expect(screen.queryByLabelText("Range start marker")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Range end marker")).not.toBeInTheDocument();

  fireEvent.keyDown(window, { key: "b" });
  expect(
    screen.getByRole("button", { name: "Range start: 0:10" }),
  ).toHaveAttribute("aria-pressed", "true");
  // A start alone is marked, and loops from there to the end of the file.
  expect(screen.getByLabelText("Range start marker")).toBeInTheDocument();
  vi.mocked(HTMLMediaElement.prototype.play).mockClear();
  fireEvent.ended(video);
  fireEvent.seeked(video);
  expect(video).toHaveProperty("currentTime", 10);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
  expect(screen.queryByLabelText("Range end marker")).not.toBeInTheDocument();

  video.currentTime = 30;
  fireEvent.timeUpdate(video);
  fireEvent.keyDown(window, { key: "e" });
  fireEvent.seeked(video);
  expect(
    screen.getByRole("button", { name: "Range end: 0:30" }),
  ).toHaveAttribute("aria-pressed", "true");
  const startMarker = screen.getByLabelText("Range start marker");
  const endMarker = screen.getByLabelText("Range end marker");
  expect(startMarker).toHaveClass("player-range-marker");
  expect(startMarker).toHaveStyle({ left: `${(10 / 120) * 100}%` });
  expect(endMarker).toHaveStyle({ left: "25%" });
  // Closing the range goes straight back to its start.
  expect(video).toHaveProperty("currentTime", 10);

  // Reaching the end of the range plays it again from the start.
  video.currentTime = 30.2;
  fireEvent.timeUpdate(video);
  expect(video).toHaveProperty("currentTime", 10);
  fireEvent.seeked(video);

  // Inside the range, playback is left alone.
  video.currentTime = 20;
  fireEvent.timeUpdate(video);
  expect(video).toHaveProperty("currentTime", 20);

  // A range that runs to the end of the file loops rather than advancing.
  vi.mocked(HTMLMediaElement.prototype.play).mockClear();
  fireEvent.ended(video);
  expect(video).toHaveProperty("currentTime", 10);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
});

test("an end marked alone loops from the start of the video", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "v1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = (await screen.findByLabelText(/^Playing /)) as HTMLVideoElement;
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 30,
  });
  fireEvent.loadedMetadata(video);
  fireEvent.timeUpdate(video);
  fireEvent.keyDown(window, { key: "e" });
  fireEvent.seeked(video);
  expect(screen.getByLabelText("Range end marker")).toBeInTheDocument();
  expect(screen.queryByLabelText("Range start marker")).not.toBeInTheDocument();
  video.currentTime = 30.2;
  fireEvent.timeUpdate(video);
  expect(video).toHaveProperty("currentTime", 0);
});

test("clears the range when moving to another video", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `clip-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  const first = (await screen.findByLabelText(
    "Playing clip-1.mp4",
  )) as HTMLVideoElement;
  Object.defineProperty(first, "duration", { configurable: true, value: 120 });
  Object.defineProperty(first, "currentTime", {
    configurable: true,
    writable: true,
    value: 10,
  });
  fireEvent.loadedMetadata(first);
  fireEvent.timeUpdate(first);
  fireEvent.keyDown(window, { key: "b" });
  first.currentTime = 30;
  fireEvent.timeUpdate(first);
  fireEvent.keyDown(window, { key: "e" });
  expect(screen.getByRole("button", { name: "Range end: 0:30" })).toBeVisible();
  expect(screen.getByLabelText("Range start marker")).toBeInTheDocument();
  expect(screen.getByLabelText("Range end marker")).toBeInTheDocument();

  fireEvent.keyDown(window, { key: "PageDown" });
  const second = await screen.findByLabelText("Playing clip-2.mp4");
  expect(
    screen.getByRole("button", { name: "Mark range start" }),
  ).toHaveAttribute("aria-pressed", "false");
  expect(
    screen.getByRole("button", { name: "Mark range end" }),
  ).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByLabelText("Range start marker")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Range end marker")).not.toBeInTheDocument();

  // The old range no longer pulls playback back.
  Object.defineProperty(second, "duration", { configurable: true, value: 120 });
  Object.defineProperty(second, "currentTime", {
    configurable: true,
    writable: true,
    value: 40,
  });
  fireEvent.timeUpdate(second);
  expect(second).toHaveProperty("currentTime", 40);

  // Going back clears it too.
  fireEvent.keyDown(window, { key: "b" });
  fireEvent.keyDown(window, { key: "PageUp" });
  await screen.findByLabelText("Playing clip-1.mp4");
  expect(
    screen.getByRole("button", { name: "Mark range start" }),
  ).toHaveAttribute("aria-pressed", "false");
});

// Seek size stays predictable across clips rather than changing with length.
test("uses the same five-second skip buttons on short and long videos", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `clip-${number}.mp4`,
    extension: "mp4",
  }));
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    })
    .mockResolvedValue({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));

  // A long video still uses the same five-second skip action.
  const first = await screen.findByLabelText("Playing clip-1.mp4");
  Object.defineProperty(first, "duration", {
    configurable: true,
    value: 36000,
  });
  Object.defineProperty(first, "currentTime", {
    configurable: true,
    writable: true,
    value: 1200,
  });
  fireEvent.loadedMetadata(first);
  fireEvent.timeUpdate(first);
  expect(
    await screen.findByRole("button", { name: /Skip back 5 seconds/ }),
  ).toBeVisible();
  fireEvent.keyDown(window, { key: "ArrowRight" });
  expect(first).toHaveProperty("currentTime", 1205);
  expect(screen.getByRole("status")).toHaveTextContent("+5s · 20:05");

  // A short clip uses the same action instead of selecting a fraction of its
  // own duration.
  fireEvent.keyDown(window, { key: "PageDown" });
  const second = await screen.findByLabelText("Playing clip-2.mp4");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  Object.defineProperty(second, "duration", { configurable: true, value: 20 });
  Object.defineProperty(second, "currentTime", {
    configurable: true,
    writable: true,
    value: 10,
  });
  fireEvent.loadedMetadata(second);
  fireEvent.timeUpdate(second);
  expect(
    await screen.findByRole("button", { name: /Skip forward 5 seconds/ }),
  ).toBeVisible();
  fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect(second).toHaveProperty("currentTime", 5);
});

test("shows the seek guide from J and its button, then dismisses it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    invokeMock
      .mockResolvedValueOnce({
        query: "clip",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
      })
      .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "clip{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play clip.mp4" }),
    );
    await screen.findByLabelText("Playing clip.mp4");
    const guideButton = screen.getByRole("button", {
      name: "Show seek shortcut guide",
    });
    expect(guideButton).toHaveAttribute("aria-keyshortcuts", "J");
    expect(guideButton.querySelector(".key-hint")).toHaveTextContent("J");
    await user.click(guideButton);
    expect(
      screen.getByRole("region", { name: "Seek shortcut guide" }),
    ).toBeVisible();
    const focusedElement = document.activeElement;
    fireEvent.keyDown(window, { key: "j" });
    expect(document.activeElement).toBe(focusedElement);
    expect(
      screen.getByRole("region", { name: "Seek shortcut guide" }),
    ).toBeVisible();
    act(() => vi.advanceTimersByTime(4_999));
    expect(
      screen.getByRole("region", { name: "Seek shortcut guide" }),
    ).toBeVisible();
    act(() => vi.advanceTimersByTime(1));
    expect(
      screen.queryByRole("region", { name: "Seek shortcut guide" }),
    ).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("shows J's seek guide in fullscreen while the controls stay hidden", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("AppleWebKit Mac OS X");
  try {
    await playForFullscreen();
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() =>
      expect(document.querySelector(".player-shell")).toHaveClass("fullscreen"),
    );
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
    const focusedElement = document.activeElement;

    fireEvent.keyDown(window, { key: "j" });
    expect(
      screen.getByRole("region", { name: "Seek shortcut guide" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Video controls")).toHaveClass("idle");
    expect(document.activeElement).toBe(focusedElement);
  } finally {
    reportFullscreen(false);
    userAgent.mockRestore();
    vi.useRealTimers();
  }
});

test("pauses and steps an approximate web frame on the first press", async () => {
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = (await screen.findByLabelText(
    "Playing clip.mp4",
  )) as HTMLVideoElement;
  Object.defineProperty(video, "duration", { configurable: true, value: 120 });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    writable: true,
    value: 20,
  });
  vi.mocked(HTMLMediaElement.prototype.play).mockClear();
  vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
  fireEvent.loadedMetadata(video);
  await screen.findByRole("button", { name: "Pause" });
  expect(
    screen.getByRole("button", { name: /Step backward one frame/ }),
  ).toHaveAttribute("aria-keyshortcuts", ",");
  expect(
    screen
      .getByRole("button", { name: /Step forward one frame/ })
      .querySelector(".key-hint"),
  ).toHaveTextContent(".");
  fireEvent.timeUpdate(video);

  fireEvent.keyDown(window, { key: "." });
  expect(video.currentTime).toBeCloseTo(20 + 1 / 30, 12);
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent(
    "+1 frame (approx.) · 0:20",
  );

  fireEvent.keyDown(window, { key: "." });
  expect(video.currentTime).toBeCloseTo(20 + 2 / 30, 12);
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
  fireEvent.keyDown(window, { key: "," });
  expect(video.currentTime).toBeCloseTo(20 + 1 / 30, 12);

  await user.click(
    screen.getByRole("button", { name: /Step backward one frame/ }),
  );
  expect(video.currentTime).toBeCloseTo(20, 12);
});

test("uses mpv frame-step commands and native OSD feedback", async () => {
  let nativeTime = 20;
  let reportNullTime = false;
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "step_native_video") {
      if (reportNullTime) return Promise.resolve(null);
      nativeTime += (args as { forward: boolean }).forward ? 1 / 25 : -1 / 25;
      return Promise.resolve(nativeTime);
    }
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "native.mkv", extension: "mkv" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: nativeTime,
        paused: false,
        ended: false,
        frameRate: 25,
      });
    }
    return Promise.resolve();
  });
  const steps = () =>
    invokeMock.mock.calls
      .filter(([command]) => command === "step_native_video")
      .map(([, args]) => (args as { forward: boolean }).forward);
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mkv" }),
  );
  await screen.findByLabelText("Playing native.mkv");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("native_playback_state"),
  );
  expect(
    screen.getByRole("button", { name: /Step forward one frame/ }),
  ).toHaveAttribute("aria-keyshortcuts", ".");

  fireEvent.keyDown(window, { key: "." });
  await waitFor(() => expect(steps().at(-1)).toBe(true));
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("+1 frame · 0:20"),
  );
  expect(invokeMock).toHaveBeenCalledWith("show_native_video_text", {
    message: "+1 frame · 0:20",
    durationMs: 2000,
  });

  fireEvent.keyDown(window, { key: "," });
  await waitFor(() => expect(steps().at(-1)).toBe(false));
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("−1 frame · 0:20"),
  );
  await user.click(
    screen.getByRole("button", { name: /Step forward one frame/ }),
  );
  await waitFor(() => expect(steps().at(-1)).toBe(true));

  // When mpv cannot report where the step landed, the feedback falls back to
  // the estimate and says so instead of presenting a guess as measured.
  reportNullTime = true;
  fireEvent.keyDown(window, { key: "." });
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent(
      "+1 frame (approx.) · 0:20",
    ),
  );

  // The estimate does not stay pending: the next poll reporting the true
  // frame position is accepted instead of being rejected forever.
  await waitFor(() =>
    expect(screen.getByRole("slider", { name: "Video timeline" })).toHaveValue(
      "20.04",
    ),
  );
});

test("a failed native OSD message leaves playback running", async () => {
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "native.mkv", extension: "mkv" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "native_video_rotation") return Promise.resolve(0);
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 20,
        paused: false,
        ended: false,
      });
    }
    if (command === "show_native_video_text")
      return Promise.reject(new Error("OSD unavailable"));
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mkv" }),
  );
  await screen.findByLabelText("Playing native.mkv");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("native_playback_state"),
  );

  fireEvent.keyDown(window, { key: "j" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith(
      "show_native_video_text",
      expect.anything(),
    ),
  );
  expect(await screen.findByLabelText("Playing native.mkv")).toBeVisible();
  expect(screen.queryByText("This video could not be played")).toBeNull();
});

test("adds rapid native arrow seeks while backend position polling is stale", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let nativeTime = 1000;
    const releaseSeeks: Array<() => void> = [];
    invokeMock.mockImplementation((command: string, args?: unknown) => {
      if (command === "search_videos")
        return Promise.resolve({
          query: "native",
          page: 1,
          pageSize: 24,
          totalResults: 1,
          totalPages: 1,
          results: [
            { id: "video-1", fileName: "native.mkv", extension: "mkv" },
          ],
        });
      if (command === "prepare_video")
        return Promise.resolve({
          filePath: "/Videos/native.mkv",
          playbackBackend: "native",
          subtitles: [],
        });
      if (command === "native_video_rotation") return Promise.resolve(0);
      if (command === "native_playback_state")
        return Promise.resolve({
          duration: 3600,
          currentTime: nativeTime,
          paused: false,
          ended: false,
        });
      if (command === "seek_native_video") {
        const seconds = (args as { seconds: number }).seconds;
        return new Promise<void>((resolve) => {
          releaseSeeks.push(() => {
            nativeTime = seconds;
            resolve();
          });
        });
      }
      return Promise.resolve();
    });
    const polls = () =>
      invokeMock.mock.calls.filter(
        ([command]) => command === "native_playback_state",
      ).length;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<App />);
    await user.type(screen.getByRole("searchbox"), "native{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play native.mkv" }),
    );
    await screen.findByLabelText("Playing native.mkv");
    await waitFor(() =>
      expect(screen.getByText("16:40 / 1:00:00")).toBeVisible(),
    );

    // A poll in flight when the first seek resolves reports the old position
    // afterwards, and must not drag the request back.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    const pollsBefore = polls();
    vi.advanceTimersByTime(300);
    releaseSeeks.splice(0).forEach((release) => release());
    await act(async () => {});
    expect(polls()).toBeGreaterThan(pollsBefore);
    expect(screen.getByText("16:45 / 1:00:00")).toBeVisible();

    // The second press builds on the first while its own poll is still stale.
    fireEvent.keyDown(window, { key: "ArrowRight" });
    vi.advanceTimersByTime(300);
    await act(async () => {});
    expect(screen.getByText("16:50 / 1:00:00")).toBeVisible();
    releaseSeeks.splice(0).forEach((release) => release());
    await act(async () => {});

    const seeks = invokeMock.mock.calls
      .filter(([command]) => command === "seek_native_video")
      .map(([, args]) => (args as { seconds: number }).seconds);
    expect(seeks).toEqual([1005, 1010]);
    expect(screen.getByRole("status")).toHaveTextContent("+5s · 16:50");
  } finally {
    vi.useRealTimers();
  }
});

test("plays the playlist Toka was launched with and leaves it to come back to", async () => {
  const results = [1, 2].map((number) => ({
    id: `video-${number}`,
    fileName: `launched-${number}.mp4`,
    extension: "mp4",
  }));
  launchIntentMock.mockResolvedValue({
    page: {
      query: "summer.m3u8",
      page: 1,
      pageSize: 24,
      totalResults: 2,
      totalPages: 1,
      results,
    },
  });
  invokeMock.mockResolvedValue({ filePath: "/Videos/launched-1.mp4" });
  const user = userEvent.setup();
  render(<App />);

  // The playlist plays on its own, from its first entry, without anything being
  // searched for or clicked.
  expect(await screen.findByLabelText("Playing launched-1.mp4")).toBeVisible();
  expect(screen.getByText("Playlist video 1 of 2")).toBeVisible();
  expect(screen.getByRole("button", { name: "Playlist 2" })).toBeVisible();
  expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain(
    "search_videos",
  );

  // And its entries are the list a viewer coming out of the player lands on,
  // the same as a search's results would be.
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(
    screen.getByRole("button", { name: "Play launched-2.mp4" }),
  ).toBeVisible();
});

test("filters a launched folder of videos and images with the media toggle", async () => {
  launchIntentMock.mockResolvedValue({
    page: {
      query: "Holiday",
      page: 1,
      pageSize: 24,
      totalResults: 3,
      totalPages: 1,
      results: [
        { id: "video-1", fileName: "beach.mp4", extension: "mp4" },
        { id: "image-1", fileName: "sunset.jpg", extension: "jpg" },
        { id: "video-2", fileName: "pier.mkv", extension: "mkv" },
      ],
    },
  });
  invokeMock.mockResolvedValue({ filePath: "/Holiday/beach.mp4" });
  const user = userEvent.setup();
  render(<App />);

  // A mixed folder starts as it always has, playing everything in it.
  expect(await screen.findByLabelText("Playing beach.mp4")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Back to results" }));
  expect(screen.getByRole("button", { name: "Both" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(screen.getByRole("button", { name: "Play sunset.jpg" })).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Videos" }));
  expect(
    screen.queryByRole("button", { name: "Play sunset.jpg" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Play beach.mp4" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Play pier.mkv" })).toBeVisible();

  fireEvent.keyDown(window, { key: "2", ctrlKey: true });
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Play beach.mp4" }),
    ).not.toBeInTheDocument(),
  );
  expect(screen.getByRole("button", { name: "Play sunset.jpg" })).toBeVisible();

  // Nothing is searched for: the folder is the list being filtered.
  expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain(
    "search_videos",
  );
});

test("reports a launch playlist it cannot play and leaves the search ready", async () => {
  launchIntentMock.mockRejectedValue({
    kind: "Playlist",
    message: "summer.m3u8 lists no videos Toka can play.",
  });
  render(<App />);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "summer.m3u8 lists no videos Toka can play.",
  );
  expect(screen.getByRole("searchbox")).toHaveFocus();
});

test("keeps counting the idle delay across a pause and resume of playback", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  const shell = document.querySelector(".player-shell")!;
  fireEvent.play(video);
  await user.hover(video);
  await act(async () => {
    vi.advanceTimersByTime(1500);
  });
  // A short video ends and the next (or the same, looped) one starts, which
  // flips playback off and on again. That must not restart the countdown, or a
  // video shorter than the delay would never let the cursor hide.
  fireEvent.pause(video);
  await act(async () => {
    vi.advanceTimersByTime(20);
  });
  fireEvent.play(video);
  await act(async () => {
    vi.advanceTimersByTime(700);
  });
  expect(shell).toHaveClass("cursor-hidden");
});

test("hides the cursor when it rests on the video during playback", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 1,
      totalPages: 1,
      results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
    })
    .mockResolvedValueOnce({ filePath: "/Videos/clip.mp4" });
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play clip.mp4" }),
  );
  const video = await screen.findByLabelText("Playing clip.mp4");
  const shell = document.querySelector(".player-shell")!;
  fireEvent.play(video);
  await act(async () => {
    vi.advanceTimersByTime(10);
  });
  expect(shell).not.toHaveClass("cursor-hidden");
  // Resting the pointer on the picture hides the cursor after a short idle.
  await user.hover(video);
  await act(async () => {
    vi.advanceTimersByTime(2100);
  });
  expect(shell).toHaveClass("cursor-hidden");
  // Moving brings it back.
  fireEvent.mouseMove(video);
  await act(async () => {
    vi.advanceTimersByTime(10);
  });
  expect(shell).not.toHaveClass("cursor-hidden");
  // When the pointer is not over the picture it stays visible even after idle.
  fireEvent.mouseLeave(video);
  window.dispatchEvent(
    new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }),
  );
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(shell).not.toHaveClass("cursor-hidden");
  // Paused playback never hides.
  await user.hover(video);
  fireEvent.pause(video);
  await act(async () => {
    vi.advanceTimersByTime(3000);
  });
  expect(shell).not.toHaveClass("cursor-hidden");
  vi.useRealTimers();
});

test("hides the cursor when it rests on an image and restores it on movement", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  invokeMock.mockImplementation((command: string) =>
    command === "search_videos"
      ? Promise.resolve({
          query: "pic",
          page: 1,
          pageSize: 24,
          totalResults: 1,
          totalPages: 1,
          results: [{ id: "image-1", fileName: "pic.jpg", extension: "jpg" }],
        })
      : Promise.resolve({
          filePath: "/Photos/pic.jpg",
          playbackBackend: "web",
        }),
  );
  render(<App />);
  await user.click(screen.getByRole("button", { name: "Images" }));
  await user.type(screen.getByRole("searchbox"), "pic{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play pic.jpg" }));
  const image = await screen.findByLabelText("Playing pic.jpg");
  const shell = document.querySelector(".player-shell")!;
  await act(async () => {
    vi.advanceTimersByTime(10);
  });
  await user.hover(image);
  await act(async () => {
    vi.advanceTimersByTime(2100);
  });
  expect(shell).toHaveClass("cursor-hidden");
  fireEvent.mouseMove(image);
  await act(async () => {
    vi.advanceTimersByTime(10);
  });
  expect(shell).not.toHaveClass("cursor-hidden");
  vi.useRealTimers();
});

test("makes the results grid responsive and fills the width with as many thumbnails as fit", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 2,
    totalPages: 1,
    results: [
      { id: "video-1", fileName: "clip-1.mp4", extension: "mp4" },
      { id: "video-2", fileName: "clip-2.mp4", extension: "mp4" },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  const grid = await screen.findByRole("list", { name: "Video results" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT}px`,
  );
  expect(getComputedStyle(grid).gridTemplateColumns).toContain(
    "minmax(var(--thumbnail-size, 180px), var(--thumbnail-size, 180px))",
  );
  // The grid should use auto-fill/minmax via the CSS variable.
  expect(grid).toBeVisible();
});

test("lets the app use the full available width", () => {
  render(<App />);

  expect(getComputedStyle(screen.getByRole("main")).width).toBe(
    "calc(100% - 80px)",
  );
});

test("keeps result actions from shrinking into tall buttons", async () => {
  externalPlayersMock.mockResolvedValueOnce([{ command: "vlc", name: "VLC" }]);
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 84,
    totalPages: 4,
    results: [
      { id: "video-1", fileName: "clip-1.mp4", extension: "mp4" },
      { id: "video-2", fileName: "clip-2.mp4", extension: "mp4" },
    ],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");

  const openInPlayer = await screen.findByRole("button", {
    name: "Open in player",
  });
  const summary = openInPlayer.closest(".results-summary");
  expect(summary).toBeInTheDocument();
  expect(getComputedStyle(summary!).flexWrap).toBe("wrap");

  for (const control of summary!.querySelectorAll<HTMLElement>(
    ".playlist-button",
  )) {
    expect(getComputedStyle(control).flexShrink).toBe("0");
    expect(getComputedStyle(control).whiteSpace).toBe("nowrap");
  }
});

test("resizes thumbnails with the larger and smaller controls", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  const grid = await screen.findByRole("list", { name: "Video results" });
  const larger = await screen.findByRole("button", {
    name: "Larger thumbnails",
  });
  const smaller = await screen.findByRole("button", {
    name: "Smaller thumbnails",
  });
  const thumbnailControls = screen.getByRole("group", {
    name: "Thumbnail size",
  });
  expect(getComputedStyle(thumbnailControls).marginTop).toBe("8px");
  expect(smaller.querySelector(".thumbnail-size-icon")).toHaveClass(
    "thumbnail-size-smaller",
  );
  expect(larger.querySelector(".thumbnail-size-icon")).toHaveClass(
    "thumbnail-size-larger",
  );
  expect(smaller.querySelector(".control-label:not(.key-hint)")).toBeNull();
  expect(larger.querySelector(".control-label:not(.key-hint)")).toBeNull();
  expect(larger).toHaveAttribute("aria-keyshortcuts", "+");
  expect(smaller).toHaveAttribute("aria-keyshortcuts", "-");
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT}px`,
  );

  await user.click(larger);
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT + THUMBNAIL_SIZE_STEP}px`,
  );

  await user.click(smaller);
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT}px`,
  );

  await user.click(smaller);
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT - THUMBNAIL_SIZE_STEP}px`,
  );
});

test("resizes thumbnails with the plus and minus hotkeys", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  const grid = await screen.findByRole("list", { name: "Video results" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT}px`,
  );

  fireEvent.keyDown(window, { key: "+" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT + THUMBNAIL_SIZE_STEP}px`,
  );

  fireEvent.keyDown(window, { key: "=" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT + THUMBNAIL_SIZE_STEP * 2}px`,
  );

  fireEvent.keyDown(window, { key: "-" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT + THUMBNAIL_SIZE_STEP}px`,
  );

  // While the search field holds focus, typing should not resize.
  const search = screen.getByRole("searchbox");
  search.focus();
  fireEvent.keyDown(search, { key: "+" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_DEFAULT + THUMBNAIL_SIZE_STEP}px`,
  );
});

test("clamps thumbnail size and disables controls at the limits", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  const grid = await screen.findByRole("list", { name: "Video results" });
  const larger = await screen.findByRole("button", {
    name: "Larger thumbnails",
  });
  const smaller = await screen.findByRole("button", {
    name: "Smaller thumbnails",
  });

  // The default is 180px. Six steps should expose the three new smaller sizes
  // below the old 120px minimum and stop at the new 60px floor.
  for (let index = 0; index < 6; index += 1)
    fireEvent.keyDown(window, { key: "-" });
  expect(THUMBNAIL_SIZE_MIN).toBe(60);
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_MIN}px`,
  );
  expect(smaller).toBeDisabled();
  expect(larger).not.toBeDisabled();

  // Increase to the maximum.
  for (let index = 0; index < 20; index += 1)
    fireEvent.keyDown(window, { key: "+" });
  expect(grid.style.getPropertyValue("--thumbnail-size")).toBe(
    `${THUMBNAIL_SIZE_MAX}px`,
  );
  expect(larger).toBeDisabled();
  expect(smaller).not.toBeDisabled();
});
test("defaults media type to videos and toggles with shortcuts", async () => {
  invokeMock.mockResolvedValue(searchPage("holiday"));
  const user = userEvent.setup();
  render(<App />);

  const videos = screen.getByRole("button", { name: "Videos" });
  const images = screen.getByRole("button", { name: "Images" });
  const both = screen.getByRole("button", { name: "Both" });
  expect(videos).toHaveAttribute("aria-keyshortcuts", "Ctrl+1");
  expect(images).toHaveAttribute("aria-keyshortcuts", "Ctrl+2");
  expect(both).toHaveAttribute("aria-keyshortcuts", "Ctrl+3");
  expect(videos).toHaveAttribute("aria-pressed", "true");
  expect(images).toHaveAttribute("aria-pressed", "false");
  expect(both).toHaveAttribute("aria-pressed", "false");

  await user.type(screen.getByRole("searchbox"), "holiday{Enter}");
  expect(
    await screen.findByRole("button", { name: "Play holiday.mp4" }),
  ).toBeVisible();
  const lastMediaType = () => {
    const call = invokeMock.mock.calls
      .filter(([c]) => c === "search_videos")
      .at(-1);
    return (call?.[1] as { request: { mediaType: string } })?.request.mediaType;
  };
  expect(lastMediaType()).toBe("videos");

  await user.click(images);
  expect(images).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(lastMediaType()).toBe("images"));

  fireEvent.keyDown(window, { key: "3", ctrlKey: true });
  await waitFor(() => expect(lastMediaType()).toBe("both"));
  expect(both).toHaveAttribute("aria-pressed", "true");

  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  await waitFor(() => expect(lastMediaType()).toBe("videos"));
});

test("shows image results and handles slideshow controls", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const imagePage = {
    query: "sunset",
    page: 1,
    pageSize: 24,
    totalResults: 2,
    totalPages: 1,
    results: [
      { id: "img-1", fileName: "sunset.jpg", extension: "jpg" },
      { id: "img-2", fileName: "beach.png", extension: "png" },
    ],
  };
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") return Promise.resolve(imagePage);
    if (command === "prepare_video")
      return Promise.resolve({
        filePath: "/Photos/sunset.jpg",
        playbackBackend: "web",
      });
    return Promise.resolve();
  });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  try {
    render(<App />);
    // switch to images before searching
    await user.click(screen.getByRole("button", { name: "Images" }));
    await user.type(screen.getByRole("searchbox"), "sunset{Enter}");
    expect(
      await screen.findByRole("button", { name: "Play sunset.jpg" }),
    ).toBeVisible();
    expect(screen.getByText("2 images")).toBeVisible();
    // play first image
    invokeMock.mockResolvedValueOnce({
      filePath: "/Photos/sunset.jpg",
      playbackBackend: "web",
    });
    await user.click(screen.getByRole("button", { name: "Play sunset.jpg" }));
    const image = await screen.findByLabelText("Playing sunset.jpg");
    expect(image.tagName).toBe("IMG");
    expect(image).toHaveAttribute("src", "asset:///Photos/sunset.jpg");
    expect(screen.getByText("Playlist image 1 of 2")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Show seek shortcut guide" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Playback speed" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Decrease volume" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("slider", { name: "Volume" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Increase volume" }),
    ).not.toBeInTheDocument();
    for (const name of ["Mute", "Half volume", "Full volume"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    for (const key of [
      "j",
      "-",
      "=",
      "+",
      "ArrowDown",
      "ArrowUp",
      "0",
      "5",
      "1",
    ]) {
      const event = new KeyboardEvent("keydown", { key, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }

    // images stay on screen for the slideshow interval, so their timeline is
    // an active scrubber rather than a disabled video-specific control
    const timeline = screen.getByLabelText("Image timeline");
    expect(timeline).toBeEnabled();
    expect(timeline).toHaveAttribute("max", "3");
    expect(timeline).toHaveValue("0");

    const duration = screen.getByRole("button", {
      name: "Image duration: 3 seconds",
    });
    expect(duration).toHaveAttribute("aria-keyshortcuts", "D");
    expect(duration.querySelector(".key-hint")).toHaveTextContent("D");
    await user.click(duration);
    expect(
      screen.getByRole("button", { name: "Image duration: 5 seconds" }),
    ).toBeVisible();
    expect(timeline).toHaveAttribute("max", "5");
    fireEvent.keyDown(window, { key: "d" });
    expect(
      screen.getByRole("button", { name: "Image duration: 10 seconds" }),
    ).toBeVisible();
    expect(timeline).toHaveAttribute("max", "10");

    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(timeline).toHaveValue("1.5");
    fireEvent.change(timeline, { target: { value: "2.25" } });
    expect(timeline).toHaveValue("2.25");
    timeline.focus();
    fireEvent.keyDown(timeline, { key: "ArrowRight" });
    expect(screen.getByLabelText("Playing sunset.jpg")).toBeVisible();

    // video-specific controls are omitted rather than left as disabled controls
    expect(screen.queryByLabelText("Playback speed")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show seek shortcut guide" }),
    ).not.toBeInTheDocument();

    // slideshow control with shortcut S
    const slideshowButton = screen.getByRole("button", {
      name: "Pause slideshow",
    });
    expect(slideshowButton).toHaveAttribute("aria-keyshortcuts", "S");
    expect(slideshowButton).toHaveAttribute("aria-pressed", "true");

    // pause slideshow
    await user.click(slideshowButton);
    expect(
      screen.getByRole("button", { name: "Play slideshow" }),
    ).toBeVisible();

    // resume
    fireEvent.keyDown(window, { key: "s" });
    expect(
      await screen.findByRole("button", { name: "Pause slideshow" }),
    ).toBeVisible();

    // arrow navigation
    invokeMock.mockResolvedValueOnce({
      filePath: "/Photos/beach.png",
      playbackBackend: "web",
    });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByLabelText("Playing beach.png")).toBeVisible();
    expect(
      ((await screen.findByLabelText("Playing beach.png")) as HTMLImageElement)
        .tagName,
    ).toBe("IMG");

    invokeMock.mockResolvedValueOnce({
      filePath: "/Photos/sunset.jpg",
      playbackBackend: "web",
    });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(await screen.findByLabelText("Playing sunset.jpg")).toBeVisible();

    // space toggles slideshow pause/play for images
    fireEvent.keyDown(window, { key: " " });
    expect(
      screen.getByRole("button", { name: "Play slideshow" }),
    ).toBeVisible();
    fireEvent.keyDown(window, { key: " " });
    expect(
      screen.getByRole("button", { name: "Pause slideshow" }),
    ).toBeVisible();

    // choose the shortest setting before checking the existing auto-advance
    // behavior, since the duration choice persists across images
    await user.click(
      screen.getByRole("button", { name: "Image duration: 10 seconds" }),
    );
    expect(
      screen.getByRole("button", { name: "Image duration: 1 second" }),
    ).toBeVisible();

    // auto-advance after interval
    const beachAgain = {
      filePath: "/Photos/beach.png",
      playbackBackend: "web",
    };
    invokeMock.mockImplementation((command: string) => {
      if (command === "prepare_video") return Promise.resolve(beachAgain);
      return Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect(await screen.findByLabelText("Playing beach.png")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

test("fits an image inside the player in windowed and fullscreen modes", async () => {
  const userAgent = vi
    .spyOn(window.navigator, "userAgent", "get")
    .mockReturnValue("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15");
  const imagePage = {
    query: "portrait",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "image-1", fileName: "portrait.jpg", extension: "jpg" }],
  };
  invokeMock.mockImplementation((command: string) =>
    command === "search_videos"
      ? Promise.resolve(imagePage)
      : Promise.resolve({
          filePath: "/Photos/portrait.jpg",
          playbackBackend: "web",
        }),
  );
  const user = userEvent.setup();

  try {
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Images" }));
    await user.type(screen.getByRole("searchbox"), "portrait{Enter}");
    await user.click(
      await screen.findByRole("button", { name: "Play portrait.jpg" }),
    );

    const image = await screen.findByLabelText("Playing portrait.jpg");
    const shell = image.closest(".player-shell");
    expect(shell).toBeInTheDocument();
    expect(shell).toHaveClass("image-player");
    expect(getComputedStyle(shell!).display).toBe("grid");
    const imageStyle = getComputedStyle(image);
    expect(imageStyle.display).toBe("block");
    expect(imageStyle.width).toBe("100%");
    expect(imageStyle.height).toBe("100%");
    expect(imageStyle.maxWidth).toBe("100%");
    expect(imageStyle.maxHeight).toBe("100%");
    expect(imageStyle.objectFit).toBe("contain");
    expect(imageStyle.objectPosition).toBe("center");

    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() => expect(shell).toHaveClass("fullscreen"));
    expect(getComputedStyle(image).maxHeight).toBe(
      "calc(100% - var(--scrubber-sliver))",
    );
  } finally {
    userAgent.mockRestore();
  }
});

test("a pause that lands as a looped native video ends is not undone by the restart", async () => {
  let ended = false;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "native-1", fileName: "native.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 2,
        currentTime: 2,
        paused: false,
        ended,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mp4" }),
  );
  await user.click(await screen.findByRole("button", { name: "Pause" }));
  fireEvent.keyDown(window, { key: "l" });
  expect(loopControl()).toHaveAccessibleName("Loop: current video");
  invokeMock.mockClear();

  // The engine reports the end only after the viewer has paused: the poll
  // must not take that for the video running out underneath a playing viewer.
  ended = true;
  await new Promise((resolve) => setTimeout(resolve, 800));

  expect(invokeMock).not.toHaveBeenCalledWith("seek_native_video", {
    seconds: 0,
  });
  expect(invokeMock).not.toHaveBeenCalledWith("set_native_paused", {
    paused: false,
  });
  expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
});

test("a scrub during a loop restart seek still resumes native playback", async () => {
  let ended = false;
  const releaseSeeks: Array<() => void> = [];
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "native-1", fileName: "native.mp4", extension: "mp4" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mp4",
        playbackBackend: "native",
      });
    }
    if (command === "seek_native_video") {
      return new Promise<void>((resolve) => {
        releaseSeeks.push(() => resolve());
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 2,
        currentTime: 2,
        paused: false,
        ended,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mp4" }),
  );
  await screen.findByLabelText("Playing native.mp4");
  fireEvent.keyDown(window, { key: "l" });
  expect(loopControl()).toHaveAccessibleName("Loop: current video");
  invokeMock.mockClear();

  ended = true;
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("seek_native_video", {
      seconds: 0,
    }),
  );
  ended = false;
  // The scrub supersedes the restart's position, not its intent to play.
  fireEvent.change(screen.getByRole("slider", { name: "Video timeline" }), {
    target: { value: "1" },
  });
  await act(async () => {
    releaseSeeks.forEach((release) => release());
  });

  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("set_native_paused", {
      paused: false,
    }),
  );
  expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
});

test("a native frame step rejected after a file change fails nothing", async () => {
  let rejectStep!: (reason: unknown) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 2,
        totalPages: 1,
        results: [1, 2].map((number) => ({
          id: `video-${number}`,
          fileName: `clip-${number}.mkv`,
          extension: "mkv",
        })),
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/clip.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "step_native_video") {
      return new Promise<number>((_resolve, reject) => {
        rejectStep = reject;
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 20,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(await screen.findByRole("button", { name: "Play all" }));
  await screen.findByLabelText("Playing clip-1.mkv");

  fireEvent.keyDown(window, { key: "." });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("step_native_video", {
      forward: true,
    }),
  );
  fireEvent.keyDown(window, { key: "PageDown" });
  await screen.findByLabelText("Playing clip-2.mkv");
  await act(async () => {
    rejectStep(new Error("mpv closed the file"));
  });

  expect(await screen.findByLabelText("Playing clip-2.mkv")).toBeVisible();
  expect(screen.queryByText("This video could not be played")).toBeNull();
});

test("a native frame step rejected after a newer seek fails nothing", async () => {
  let rejectStep!: (reason: unknown) => void;
  invokeMock.mockImplementation((command: string) => {
    if (command === "search_videos") {
      return Promise.resolve({
        query: "native",
        page: 1,
        pageSize: 24,
        totalResults: 1,
        totalPages: 1,
        results: [{ id: "video-1", fileName: "native.mkv", extension: "mkv" }],
      });
    }
    if (command === "prepare_video") {
      return Promise.resolve({
        filePath: "/Videos/native.mkv",
        playbackBackend: "native",
        subtitles: [],
      });
    }
    if (command === "step_native_video") {
      return new Promise<number>((_resolve, reject) => {
        rejectStep = reject;
      });
    }
    if (command === "native_playback_state") {
      return Promise.resolve({
        duration: 120,
        currentTime: 20,
        paused: false,
        ended: false,
      });
    }
    return Promise.resolve();
  });
  const user = userEvent.setup();
  render(<App />);
  await user.type(screen.getByRole("searchbox"), "native{Enter}");
  await user.click(
    await screen.findByRole("button", { name: "Play native.mkv" }),
  );
  await screen.findByLabelText("Playing native.mkv");
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("native_playback_state"),
  );

  fireEvent.keyDown(window, { key: "." });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("step_native_video", {
      forward: true,
    }),
  );
  // The seek supersedes the step, so only the seek's own outcome matters.
  // It builds on the step's estimate, which is still awaiting its answer.
  fireEvent.keyDown(window, { key: "ArrowRight" });
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("seek_native_video", {
      seconds: 20 + 1 / 30 + 5,
    }),
  );
  await act(async () => {
    rejectStep(new Error("mpv dropped the step"));
  });

  expect(await screen.findByLabelText("Playing native.mkv")).toBeVisible();
  expect(screen.queryByText("This video could not be played")).toBeNull();
});

test("clearing the search returns to the home screen", async () => {
  invokeMock.mockResolvedValueOnce({
    query: "clip",
    page: 1,
    pageSize: 24,
    totalResults: 1,
    totalPages: 1,
    results: [{ id: "video-1", fileName: "clip.mp4", extension: "mp4" }],
  });
  const user = userEvent.setup();
  const { container } = render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await screen.findByRole("button", { name: "Play clip.mp4" });
  expect(container.querySelector("main.initial")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(container.querySelector("main.initial")).not.toBeNull();
});

test("a pagination failure after clearing the search keeps the home screen", async () => {
  let rejectMore: (reason: unknown) => void = () => {};
  const callbacks: (() => void)[] = [];
  invokeMock
    .mockResolvedValueOnce({
      query: "clip",
      page: 1,
      pageSize: 24,
      totalResults: 25,
      totalPages: 2,
      results: [{ id: "first", fileName: "clip-1.mp4", extension: "mp4" }],
    })
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectMore = reject;
      }),
    );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.classList.contains("load-more-marker")) {
          callbacks.push(() =>
            this.callback(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            ),
          );
        }
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [];
    },
  );
  const user = userEvent.setup();
  const { container } = render(<App />);
  await user.type(screen.getByRole("searchbox"), "clip{Enter}");
  await screen.findByRole("button", { name: "Play clip-1.mp4" });
  await waitFor(() => expect(callbacks.length).toBeGreaterThan(0));
  act(() => callbacks[callbacks.length - 1]());
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  await act(async () => {
    rejectMore({ kind: "Provider", message: "late failure" });
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(container.querySelector("main.initial")).not.toBeNull();
});
