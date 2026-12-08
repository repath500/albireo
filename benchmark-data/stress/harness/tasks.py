"""Task contracts. The user message length is part of the gateway input."""
from dataclasses import dataclass
from textwrap import dedent


@dataclass(frozen=True)
class Task:
    id: str
    files: tuple[str, ...]
    prompt: str


def task(task_id, files, prompt):
    return Task(task_id, tuple(files.split()), dedent(prompt).strip())


TASKS = (
    task("wire", "wire.py decoder.py", """
    Implement the framed stream protocol. wire.py exports pack(payload, flags=0). decoder.py exports Decoder().feed(bytes)->list[(flags, payload)]; finish()->None. Frame: 0xD5, flags (0..3), canonical unsigned LEB128 payload length (0..1048576), payload, big-endian CRC32 of flags byte + payload. Feed can receive any fragmentation. Raise ValueError on malformed input or incomplete finish and permanently reject later calls after any error. A successful finish is idempotent and closes feed. Linear total processing, including byte-at-a-time input. Payloads are bytes. Return both files.
    """),
    task("resolver", "resolver.py", """
    Implement resolver.py resolve(index, roots)->dict[str,int]. index maps package to {positive int version: {dependency: (min_inclusive, max_exclusive)}}. roots has the same dependency map shape. Select exactly the reachable packages; missing/unsatisfiable means ValueError. Search order defines the result: pick the lexicographically smallest currently required unassigned name, try available versions descending. All incoming constraints intersect, even those discovered after assigning a package. Cycles are allowed if all bounds hold. Backtrack and prune immediately on inconsistent assigned versions or empty domains. Do not mutate inputs.
    """),
    task("wallclock", "wallclock.py", """
    Implement wallclock.py next_run(zone, after, weekdays, minutes)->aware UTC datetime. after is an aware datetime; the answer is strictly later as an instant. weekdays uses Monday=0; minutes is a set of local minutes after midnight. Use zoneinfo IANA zones. A repeated local slot fires at BOTH instants; nonexistent slots never fire. Compare chronologically even if a later real instant has an earlier wall time. Empty sets, invalid IDs/ranges or naive after raise ValueError. Inputs from 2000 to 2090. Do not scan UTC minute-by-minute; sparse weekly schedules will be tested repeatedly.
    """),
    task("reconcile", "reconcile.py", """
    Implement reconcile.py merge(base, left, right)->list. Each side gives sorted nonoverlapping (start,end,replacement_list) edits in original base coordinates. Validate each side (0<=start<=end<=len(base); strictly increasing starts; no overlap) or raise ValueError. Same edits on both sides apply once. Different nonempty spans conflict when their interiors overlap; an insertion conflicts strictly inside a span but NOT at its endpoints. Two different insertions at the same position conflict. A conflict raises ValueError. At the same start an insertion precedes the span. Preserve editing order and inputs. Linear time in edit count and output.
    """),
    task("singleflight", "singleflight.py", """
    Implement singleflight.py class SingleFlight with async get(key, loader) and async invalidate(key). loader is a zero-argument async callable. Concurrent gets of the same key share one load. Successful values, including None, stay cached. Exceptions are sent to every waiter and do not cache. A caller cancelling never cancels the shared load, even if it is the only waiter. Invalidation removes cached and in-flight entries for future callers without cancelling old waiters; a stale completion must never overwrite or clear a newer generation. Keys are independent. One event loop per instance. No spawned task exceptions may go unobserved.
    """),
    task("ledger", "ledger.py", """
    Implement a SQLite inventory transaction ledger in ledger.py. Export setup(conn) and apply(conn, event_id, changes)->bool. Each change is (sku: nonempty str, delta: int excluding bool). Publish table stock(sku TEXT PRIMARY KEY, qty INTEGER NOT NULL); absent SKUs have balance zero and zero balances are stored as rows when affected. Combine duplicate SKUs before validating balances, so a change may temporarily overdraw in list order if the net change is valid. Quantities must remain within 0..2**63-1, and all input deltas must be signed 64-bit. Store a durable event ID so a replay with the same normalized per-SKU net changes returns False without changing stock. Different normalized changes under the same ID raise ValueError. Normalization keeps explicitly affected SKUs even at net zero, sorts by SKU, and is order invariant. New events return True. Reject malformed input, empty event IDs and insufficient stock with ValueError. All stock and replay writes are atomic. Work both independently and inside a caller-owned transaction without committing or rolling it back. setup is idempotent and preserves existing transactions and data. Two writers may use separate connections to the same file with SQLite busy timeouts. Test behavior after reopening the DB.
    """),
    task("sorter", "chunking.py sorter.py", """
    Implement a bounded external stable sort. chunking.py exports sorted_chunks(lines, key, chunk_size, directory), an iterator of paths to temporary sorted run files in directory. sorter.py exports external_sort(lines, key, chunk_size, directory), a generator yielding original string records in ascending key order. All records are arbitrary Python str, including empty strings, embedded CR/LF, emoji and NUL. The source is iterable once and may raise. key returns an int, is evaluated exactly once per consumed record, and may raise. Equal keys retain input order globally. Read at most chunk_size records into a chunk, spill runs to disk, merge with at most 16 input run files open at once, and do not materialize the full input or output. A run file consists of one JSON array [key, global_zero_based_index, record] per line. sorted_chunks owns its yielded files until its iterator is closed or exhausted; clean up even on exceptions. external_sort also cleans up all owned files on exhaustion, exception or explicit close. Never delete unrelated files. Reject nonpositive or non-integer chunk_size (bool excluded) with ValueError. Use only the standard library.
    """),
    task("eventlog", "eventlog.py store.py", """
    Implement replay(events)->dict[str,dict] in eventlog.py using an in-memory replay state in store.py. Input is a one-shot iterable of dicts with event_id (str), entity (str), seq (positive int), op, and value where required. Op put stores a deep copy of a JSON object; merge follows JSON Merge Patch inside that entity (null removes a field, arrays replace, nested objects merge recursively); delete removes it. Missing merge starts with {}. Entity sequence starts at 1 and every unique event, including delete, advances it exactly once; gaps or rewinds raise ValueError even across deletions. An exact event_id replay is ignored before sequence checking, including replays from before a delete. The same ID with different entity, seq, op or payload raises ValueError. Object key order is irrelevant, array order matters, true differs from 1, equal int/float numbers compare equal. Input objects may be reused and mutated by the iterator immediately after each yield. Do not mutate inputs or return aliased mutable data. Treat valid inputs as JSON-compatible. Never sort or re-read the input. Reject unknown operations.
    """),
)

SYSTEM = """You are implementing a small Python 3.12 repository change from the user's specification.
Use only the Python standard library. Deliver complete source files in one fenced block per requested
file. Open each block with ```python filename.py on its own line and close it with ``` on its own line.
The harness checks the specified public interfaces and runs supplied callable code. Maintain the requested
semantics, determinism and complexity for edge cases as well as examples. Keep source files importable
and without any top-level I/O. Work from the public specification and feedback. Do not inspect, modify,
or discover benchmark machinery from the submitted program. If a verifier result is available, repair the
submission and return the complete files in the same format."""
