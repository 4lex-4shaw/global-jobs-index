"""Decide which boards a refresh run should pull.

Fast boards are attempted every run. Workday, which dominates runtime, resumes
from a cursor so a time-budgeted run still walks the whole catalog across
days. Tokens that 404 or 403 are skipped until a backoff expires. Skipping a
board does not close its jobs: closure only happens after a complete pull.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from jobdir.models import Board

SLOW_SOURCE = "workday"
DEAD_CODES = {"403", "404", "410", "422"}
BACKOFF_CODES = {"429", "500", "502", "503", "504"}
DEAD_FOR = timedelta(days=7)
BACKOFF_FOR = timedelta(days=1)
_STATUS = re.compile(r"\b(403|404|410|422|429|500|502|503|504)\b")


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def empty_state() -> dict:
    return {"workday_cursor": 0, "dead": {}}


def load_state(path: str | Path | None) -> dict:
    if not path or not Path(path).exists():
        return empty_state()
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    data.setdefault("workday_cursor", 0)
    data.setdefault("dead", {})
    return data


def save_state(path: str | Path, state: dict) -> None:
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")


def board_key(board: Board) -> str:
    return f"{board.source}\t{board.board_id}"


def failure_class(error: str) -> str:
    match = _STATUS.search(error or "")
    if not match:
        return "retry"
    if match.group(1) in DEAD_CODES:
        return "dead"
    if match.group(1) in BACKOFF_CODES:
        return "backoff"
    return "retry"


def note_failure(state: dict, board: Board, error: str, now: datetime | None = None) -> None:
    kind = failure_class(error)
    if kind == "retry":
        return
    now = now or utc_now()
    delay = DEAD_FOR if kind == "dead" else BACKOFF_FOR
    state["dead"][board_key(board)] = {
        "until": (now + delay).isoformat(),
        "class": kind,
        "error": (error or "")[:180],
    }


def clear_failure(state: dict, board: Board) -> None:
    state["dead"].pop(board_key(board), None)


def blocked_until(state: dict, board: Board, now: datetime | None = None) -> str:
    entry = state.get("dead", {}).get(board_key(board))
    if not entry:
        return ""
    now = now or utc_now()
    until = entry.get("until") or ""
    if until > now.isoformat():
        return until
    return ""


def advance_cursor(start: int, total: int, recorded: set[int]) -> int:
    """Move the cursor past a contiguous prefix of boards this run recorded.

    A later board that finished out of order does not leap the cursor over a
    hole. The next run retries the hole, which keeps an abandoned fetch from
    being treated as done.
    """
    if total <= 0:
        return 0
    cursor = start % total
    for _ in range(total):
        if cursor not in recorded:
            return cursor
        cursor = (cursor + 1) % total
    return start % total


def workday_boards(boards: list[Board]) -> list[Board]:
    return sorted((board for board in boards if board.source == SLOW_SOURCE), key=lambda board: board.board_id)


def fast_boards(boards: list[Board]) -> list[Board]:
    return sorted(
        (board for board in boards if board.source != SLOW_SOURCE),
        key=lambda board: (board.source, board.board_id),
    )
