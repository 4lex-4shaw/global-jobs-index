"""Fetch boards and fold them into the append-only store."""

from __future__ import annotations

import queue
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, wait

from jobdir.http import Client
from jobdir.models import Board, FetchResult
from jobdir.schedule import (
    advance_cursor,
    blocked_until,
    board_key,
    clear_failure,
    fast_boards,
    load_state,
    note_failure,
    save_state,
    workday_boards,
)
from jobdir.sources import ADAPTERS
from jobdir.storage import Store, utc_now

SOURCE_LIMITS = {
    "greenhouse": 8,
    "ashby": 8,
    "lever": 6,
    "workable": 2,
    "smartrecruiters": 3,
    "recruitee": 4,
    "personio": 4,
    "rippling": 4,
    "workday": 6,
    "usajobs": 1,
    "commoncrawl": 1,
}


def run_pipeline(
    store: Store,
    boards: list[Board],
    *,
    sources: set[str] | None = None,
    include_commoncrawl: bool = False,
    cc_records: int = 30,
    client: Client | None = None,
    checkpoint: str | None = None,
    resume: bool = False,
    on_batch=None,
    batch_size: int = 1000,
    budget_seconds: float | None = None,
    grace_seconds: float = 40 * 60,
    state_path: str | None = None,
    adapters: dict | None = None,
    monotonic=time.monotonic,
    max_in_flight: int | None = None,
) -> dict:
    """Pull boards.

    A time budget stops new fetches early so the caller can still commit.
    Boards that were not pulled are left untouched, including their open or
    closed status. Closure runs only for a board whose fetch completed.
    """
    client = client or Client()
    adapters = adapters or ADAPTERS
    selected = [board for board in boards if sources is None or board.source in sources]
    if include_commoncrawl and (sources is None or "commoncrawl" in sources):
        if not any(board.source == "commoncrawl" for board in selected):
            selected.append(
                Board(company="Common Crawl", source="commoncrawl", board_id="commoncrawl", sector="other")
            )
    checkpoint_path = None
    if checkpoint:
        from pathlib import Path

        checkpoint_path = Path(checkpoint)
        if resume and checkpoint_path.exists():
            done = {line.strip() for line in checkpoint_path.read_text(encoding="utf-8").splitlines() if line.strip()}
            selected = [board for board in selected if board_key(board) not in done]
            print(f"resume: skipping {len(done)} finished boards, {len(selected)} left", flush=True)
        checkpoint_path.parent.mkdir(parents=True, exist_ok=True)

    refresh = load_state(state_path) if state_path else None
    fast, slow, slow_index = _split_queue(selected, refresh)
    queue = fast + slow
    cursor_start = int(refresh.get("workday_cursor") or 0) if refresh else 0
    recorded_slow: set[int] = set()
    run_id = store.start_run()
    observed_at = utc_now()
    semaphores = {name: threading.Semaphore(limit) for name, limit in SOURCE_LIMITS.items()}
    default_sem = threading.Semaphore(4)
    summaries: list[dict] = []
    lock = threading.Lock()
    started = monotonic()
    deadline = started + budget_seconds if budget_seconds else None
    stopped_early = False

    def _fetch(board: Board) -> FetchResult:
        adapter = adapters.get(board.source)
        if adapter is None:
            return FetchResult(
                source=board.source,
                board_id=board.board_id,
                success=False,
                complete=False,
                error=f"no adapter for {board.source}",
            )
        if board.source == "commoncrawl":
            adapter.records = cc_records
        sem = semaphores.get(board.source, default_sem)
        with sem:
            return adapter.fetch(board, client)

    def _record(board: Board, result: FetchResult) -> None:
        summary = store.apply(run_id, result, observed_at=observed_at)
        summary["skipped"] = result.skipped
        summaries.append(summary)
        label = "skip" if result.skipped else ("ok" if result.success else "FAIL")
        print(
            f"{label:4} {len(summaries):5}/{len(queue):<5} {board.source:16} {board.board_id[:40]:40} "
            f"seen={summary['seen']:5} closed={summary['closed']:4} {summary['error'][:120]}",
            flush=True,
        )
        if refresh is not None:
            if result.success and not result.skipped:
                clear_failure(refresh, board)
            elif not result.success:
                note_failure(refresh, board, result.error)
            index = slow_index.get(board_key(board))
            if index is not None:
                recorded_slow.add(index)
        if result.success and checkpoint_path and not result.skipped:
            with lock:
                with checkpoint_path.open("a", encoding="utf-8") as handle:
                    handle.write(board_key(board) + "\n")
        if on_batch and batch_size and len(summaries) % batch_size == 0:
            if refresh is not None and state_path:
                save_state(state_path, refresh)
            on_batch(len(summaries))

    total_cap = max(1, min(max_in_flight or 12, len(queue) or 1))
    # Workday gets its own slots so a long fast-board pass cannot freeze the cursor.
    slow_cap = min(4, total_cap)
    fast_cap = min(8, total_cap)
    pending: dict = {}
    fast_iter = _Cursor(fast)
    slow_iter = _Cursor(slow)

    def _take(board: Board, pool: _DaemonPool) -> None:
        if refresh is not None and blocked_until(refresh, board):
            until = blocked_until(refresh, board)
            _record(
                board,
                FetchResult(
                    source=board.source,
                    board_id=board.board_id,
                    success=True,
                    complete=False,
                    skipped=True,
                    error=f"skipped dead token until {until}",
                ),
            )
            return
        pending[pool.submit(_fetch, board)] = board

    def submit_more(pool: _DaemonPool) -> None:
        nonlocal stopped_early
        while len(pending) < total_cap:
            if deadline is not None and monotonic() >= deadline:
                stopped_early = True
                return
            n_slow = sum(1 for board in pending.values() if board.source == "workday")
            submitted = False
            if n_slow < slow_cap:
                board = slow_iter.next()
                if board is not None:
                    _take(board, pool)
                    submitted = True
            if not submitted and len(pending) < total_cap:
                fast_room = total_cap if slow_iter.done else fast_cap
                if (len(pending) - n_slow) < fast_room:
                    board = fast_iter.next()
                    if board is not None:
                        _take(board, pool)
                        submitted = True
            # Fast boards are exhausted, so workday may use the leftover slots.
            if not submitted and len(pending) < total_cap:
                board = slow_iter.next()
                if board is not None:
                    _take(board, pool)
                    submitted = True
            if not submitted:
                if not fast_iter.done or not slow_iter.done:
                    stopped_early = True
                return

    if queue:
        pool = _DaemonPool(total_cap)
        submit_more(pool)
        while pending:
            timeout = None
            if deadline is not None and monotonic() >= deadline:
                timeout = max(0.0, deadline + grace_seconds - monotonic())
            finished, _ = wait(set(pending), timeout=timeout, return_when=FIRST_COMPLETED)
            if not finished:
                stopped_early = True
                break
            for future in finished:
                board = pending.pop(future)
                try:
                    result = future.result()
                except Exception as exc:  # noqa: BLE001
                    result = FetchResult(
                        source=board.source,
                        board_id=board.board_id,
                        success=False,
                        complete=False,
                        error=f"{type(exc).__name__}: {exc}",
                    )
                _record(board, result)
            submit_more(pool)

    if refresh is not None and slow_index:
        refresh["workday_cursor"] = advance_cursor(cursor_start, len(slow_index), recorded_slow)
    if refresh is not None and state_path:
        refresh["updated_at"] = observed_at
        refresh["stopped_early"] = stopped_early
        save_state(state_path, refresh)

    stats = store.counts()
    stats["boards_selected"] = len(queue)
    stats["boards_pulled"] = len(summaries)
    stats["boards_ok"] = sum(1 for item in summaries if item["success"] and not item.get("skipped"))
    stats["boards_failed"] = sum(1 for item in summaries if not item["success"])
    stats["stopped_early"] = stopped_early
    stats["elapsed_seconds"] = round(monotonic() - started, 1)
    if refresh is not None:
        stats["workday_cursor"] = refresh.get("workday_cursor", 0)
    stats["errors"] = [
        {"source": item["source"], "board_id": item["board_id"], "error": item["error"]}
        for item in summaries
        if item["error"] and not item["success"]
    ][:40]
    store.finish_run(run_id, stats)
    return stats


def _split_queue(boards: list[Board], refresh: dict | None) -> tuple[list[Board], list[Board], dict[str, int]]:
    fast = fast_boards(boards)
    slow = workday_boards(boards)
    slow_index = {board_key(board): index for index, board in enumerate(slow)}
    if refresh is None or not slow:
        return fast, slow, slow_index
    cursor = int(refresh.get("workday_cursor") or 0) % len(slow)
    return fast, slow[cursor:] + slow[:cursor], slow_index


class _Cursor:
    def __init__(self, boards: list[Board]) -> None:
        self._iter = iter(boards)
        self.done = not boards

    def next(self) -> Board | None:
        if self.done:
            return None
        try:
            return next(self._iter)
        except StopIteration:
            self.done = True
            return None


class _DaemonPool:
    """Fetch threads are daemons so a budget overrun can still exit and commit.

    Abandoned fetches only talk to the network. Results are applied on the
    calling thread, and only for futures that finished inside the grace period.
    """

    def __init__(self, workers: int) -> None:
        self._queue: queue.Queue = queue.Queue()
        self._threads = [
            threading.Thread(target=self._worker, name=f"jobdir-fetch-{index}", daemon=True)
            for index in range(workers)
        ]
        for thread in self._threads:
            thread.start()

    def _worker(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                return
            fn, args, future = item
            if not future.set_running_or_notify_cancel():
                continue
            try:
                result = fn(*args)
            except BaseException as exc:  # noqa: BLE001
                future.set_exception(exc)
            else:
                future.set_result(result)

    def submit(self, fn, *args) -> Future:
        future: Future = Future()
        self._queue.put((fn, args, future))
        return future
