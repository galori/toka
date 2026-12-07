import { videoThumbnail } from "./api";

export type ThumbnailLoader = (resultId: string) => Promise<string>;

type ThumbnailJob = {
  resultId: string;
  resolve: (path: string) => void;
  reject: (reason: unknown) => void;
};

export const THUMBNAIL_CONCURRENCY = 2;

/** Why a queued thumbnail request rejected: nobody wanted it any more. */
export class ThumbnailCancelled extends Error {
  constructor() {
    super("The thumbnail request was cancelled.");
    this.name = "ThumbnailCancelled";
  }
}

export class ThumbnailQueue {
  private readonly queued: ThumbnailJob[] = [];
  private readonly pending = new Map<string, Promise<string>>();
  private readonly completed = new Map<string, string>();
  // How many callers still want each result that has not started yet.
  private readonly interest = new Map<string, number>();
  private active = 0;

  constructor(
    private readonly loadThumbnail: ThumbnailLoader,
    private readonly concurrency = THUMBNAIL_CONCURRENCY,
  ) {}

  load(resultId: string): Promise<string> {
    const completed = this.completed.get(resultId);
    if (completed) return Promise.resolve(completed);

    const pending = this.pending.get(resultId);
    if (pending) {
      // Interest only matters while the job is still queued.
      const waiting = this.interest.get(resultId);
      if (waiting !== undefined) this.interest.set(resultId, waiting + 1);
      return pending;
    }

    const promise = new Promise<string>((resolve, reject) => {
      this.queued.push({ resultId, resolve, reject });
    });
    this.pending.set(resultId, promise);
    this.interest.set(resultId, 1);
    this.pump();
    return promise;
  }

  /**
   * Withdraws one caller's interest in a result. Once nobody wants a result
   * that has not started, it leaves the queue so scrolling past or replacing
   * a large result list does not leave the visible tiles waiting behind
   * hundreds of thumbnails nobody will see. Work already started is never
   * interrupted. Returns whether the request left the queue.
   */
  cancel(resultId: string): boolean {
    const index = this.queued.findIndex((job) => job.resultId === resultId);
    if (index < 0) return false;
    const remaining = (this.interest.get(resultId) ?? 1) - 1;
    if (remaining > 0) {
      this.interest.set(resultId, remaining);
      return false;
    }
    const [job] = this.queued.splice(index, 1);
    this.interest.delete(resultId);
    this.pending.delete(resultId);
    job.reject(new ThumbnailCancelled());
    return true;
  }

  private pump() {
    while (this.active < this.concurrency && this.queued.length > 0) {
      const job = this.queued.shift();
      if (!job) return;
      this.active += 1;
      this.interest.delete(job.resultId);

      void this.loadThumbnail(job.resultId)
        .then((path) => {
          this.completed.set(job.resultId, path);
          job.resolve(path);
        })
        .catch(job.reject)
        .finally(() => {
          this.active -= 1;
          this.pending.delete(job.resultId);
          this.pump();
        });
    }
  }
}

export const thumbnailQueue = new ThumbnailQueue(videoThumbnail);
