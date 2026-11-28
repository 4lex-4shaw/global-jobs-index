"""Refresh scheduling: time budget, dead tokens, and partial-run closure."""

from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path

from jobdir.models import Board, FetchResult, JobObservation
from jobdir.pipeline import run_pipeline
from jobdir.schedule import advance_cursor, failure_class, load_state
from jobdir.storage import Store


def _board(source: str, board_id: str) -> Board:
    return Board(company=board_id, source=source, board_id=board_id)


def _obs(board: Board, source_job_id: str = "1") -> JobObservation:
    return JobObservation(
        source=board.source,
        board_id=board.board_id,
        source_job_id=source_job_id,
        company="Acme",
        title="Engineer",
        apply_url=f"https://example.com/{board.board_id}/{source_job_id}",
    )


class Clock:
    def __init__(self) -> None:
        self.t = 0.0

    def __call__(self) -> float:
        return self.t


class ScheduleTests(unittest.TestCase):
    def test_failure_class(self):
        self.assertEqual(failure_class("HttpError: 404 https://example"), "dead")
        self.assertEqual(failure_class("HttpError: 429 slow down"), "backoff")
        self.assertEqual(failure_class("timed out"), "retry")

    def test_cursor_does_not_skip_a_hole(self):
        self.assertEqual(advance_cursor(0, 5, {0, 1, 3}), 2)
        self.assertEqual(advance_cursor(0, 3, {0, 1, 2}), 0)
        self.assertEqual(advance_cursor(2, 4, set()), 2)
        self.assertEqual(advance_cursor(2, 4, {2, 3}), 0)

    def test_budget_does_not_close_unpulled_boards(self):
        class Adapter:
            def fetch(self, board, client):
                time.sleep(0.2)
                return FetchResult(
                    source=board.source,
                    board_id=board.board_id,
                    success=True,
                    complete=True,
                    observations=[],
                )

        with tempfile.TemporaryDirectory() as tmp:
            store = Store(str(Path(tmp) / "jobs.sqlite"))
            run_id = store.start_run()
            pulled = _board("ashby", "aaa")
            untouched = _board("ashby", "zzz")
            for board in (pulled, untouched):
                store.apply(
                    run_id,
                    FetchResult(
                        source=board.source,
                        board_id=board.board_id,
                        success=True,
                        complete=True,
                        observations=[_obs(board)],
                    ),
                )
            stats = run_pipeline(
                store,
                [pulled, untouched],
                budget_seconds=0.05,
                grace_seconds=2,
                adapters={"ashby": Adapter()},
                batch_size=0,
                max_in_flight=1,
            )
            pulled_status = store.conn.execute(
                "SELECT status FROM listings WHERE board_id = 'aaa'"
            ).fetchone()["status"]
            untouched_status = store.conn.execute(
                "SELECT status FROM listings WHERE board_id = 'zzz'"
            ).fetchone()["status"]
            self.assertEqual(pulled_status, "closed")
            self.assertEqual(untouched_status, "open")
            self.assertTrue(stats["stopped_early"])
            self.assertEqual(stats["boards_pulled"], 1)
            store.close()

    def test_dead_token_is_skipped_and_not_closed(self):
        calls = []

        class Adapter:
            def fetch(self, board, client):
                calls.append(board.board_id)
                return FetchResult(
                    source=board.source,
                    board_id=board.board_id,
                    success=False,
                    complete=False,
                    error="HttpError: 404 missing",
                )

        with tempfile.TemporaryDirectory() as tmp:
            store = Store(str(Path(tmp) / "jobs.sqlite"))
            state_path = Path(tmp) / "refresh_state.json"
            board = _board("ashby", "gone")
            run_id = store.start_run()
            store.apply(
                run_id,
                FetchResult(
                    source="ashby",
                    board_id="gone",
                    success=True,
                    complete=True,
                    observations=[_obs(board)],
                ),
            )
            run_pipeline(store, [board], state_path=str(state_path), adapters={"ashby": Adapter()}, batch_size=0)
            self.assertEqual(calls, ["gone"])
            self.assertEqual(
                store.conn.execute("SELECT status FROM listings WHERE board_id = 'gone'").fetchone()["status"],
                "open",
            )
            state = load_state(state_path)
            self.assertEqual(failure_class(state["dead"]["ashby\tgone"]["error"]), "dead")
            calls.clear()
            run_pipeline(store, [board], state_path=str(state_path), adapters={"ashby": Adapter()}, batch_size=0)
            self.assertEqual(calls, [])
            self.assertEqual(
                store.conn.execute("SELECT status FROM listings WHERE board_id = 'gone'").fetchone()["status"],
                "open",
            )
            store.close()

    def test_workday_cursor_resumes(self):
        seen = []

        class Adapter:
            def fetch(self, board, client):
                seen.append(board.board_id)
                time.sleep(0.15)
                return FetchResult(
                    source=board.source,
                    board_id=board.board_id,
                    success=True,
                    complete=True,
                    observations=[_obs(board)],
                )

        boards = [_board("workday", name) for name in ("a", "b", "c")]
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(str(Path(tmp) / "jobs.sqlite"))
            state_path = str(Path(tmp) / "refresh_state.json")
            run_pipeline(
                store,
                boards,
                budget_seconds=0.05,
                grace_seconds=2,
                state_path=state_path,
                adapters={"workday": Adapter()},
                batch_size=0,
                max_in_flight=1,
            )
            state = load_state(state_path)
            self.assertEqual(seen, ["a"])
            self.assertEqual(state["workday_cursor"], 1)
            seen.clear()
            run_pipeline(
                store,
                boards,
                budget_seconds=0.05,
                grace_seconds=2,
                state_path=state_path,
                adapters={"workday": Adapter()},
                batch_size=0,
                max_in_flight=1,
            )
            self.assertEqual(seen, ["b"])
            store.close()


if __name__ == "__main__":
    unittest.main()
