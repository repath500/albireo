"""Public and held-out verification cases. Each method is scored independently."""
import asyncio
import copy
import datetime as dt
import itertools
import json
import random
import sqlite3
import tempfile
import unittest
import zlib
from pathlib import Path
from zoneinfo import ZoneInfo


def frame(payload, flags):
    size = len(payload)
    prefix = bytearray((0xD5, flags))
    while size >= 128:
        prefix.append((size & 127) | 128)
        size >>= 7
    prefix.append(size)
    return bytes(prefix) + payload + zlib.crc32(bytes([flags]) + payload).to_bytes(4, "big")


class Wire(unittest.TestCase):
    def public_fragmented(self):
        from decoder import Decoder
        from wire import pack
        expected = [(0, b""), (3, b"xyz" * 100), (1, b"a")]
        encoded = b"".join(pack(payload, flags) for flags, payload in expected)
        assert encoded == b"".join(frame(payload, flags) for flags, payload in expected)
        d = Decoder()
        assert d.feed(encoded[:7]) == expected[:1]
        assert d.feed(encoded[7:211]) == []
        assert d.feed(encoded[211:]) == expected[1:]
        assert d.finish() is None

    def public_malformed(self):
        from decoder import Decoder
        for bad in (b"\x00", b"\xd5\x05", b"\xd5\x00\x80\x00", frame(b"test", 0)[:-1] + b"\x00"):
            d = Decoder()
            with self.assertRaises(ValueError):
                d.feed(bad)
            with self.assertRaises(ValueError):
                d.feed(frame(b"", 0))

    def hidden_vector(self):
        from decoder import Decoder
        from wire import pack
        rng = random.Random(7391)
        expected = [(rng.randrange(4), rng.randbytes(rng.choice([0, 1, 127, 128, 16383, 16384]))) for _ in range(90)]
        raw = b"".join(frame(payload, flags) for flags, payload in expected)
        for flags, payload in expected:
            assert pack(payload, flags) == frame(payload, flags)
        d = Decoder()
        offset, got = 0, []
        while offset < len(raw):
            end = offset + rng.randint(1, 113)
            got.extend(d.feed(raw[offset:end]))
            offset = end
        assert got == expected
        d.finish()

    def hidden_limits(self):
        from decoder import Decoder
        from wire import pack
        with self.assertRaises(ValueError):
            pack(b"", 4)
        with self.assertRaises(ValueError):
            pack(b"x" * 1048577)
        for bad in (b"\xd5\x00\x81\x80\x40", b"\xd5\x00" + b"\xff" * 7):
            with self.assertRaises(ValueError):
                Decoder().feed(bad)
        d = Decoder()
        data = b"x" * 1048576
        raw = frame(data, 2)
        for piece in range(0, len(raw), 8):
            got = d.feed(raw[piece:piece + 8])
            assert got == ([] if piece + 8 < len(raw) else [(2, data)])

    def hidden_finish(self):
        from decoder import Decoder
        for n in range(1, len(frame(b"abcdef", 2))):
            d = Decoder()
            assert d.feed(frame(b"abcdef", 2)[:n]) == []
            with self.assertRaises(ValueError):
                d.finish()
            with self.assertRaises(ValueError):
                d.feed(b"")
        d = Decoder()
        d.finish()
        d.finish()
        with self.assertRaises(ValueError):
            d.feed(b"")


class Resolver(unittest.TestCase):
    def public_backtrack(self):
        from resolver import resolve
        ix = {"a": {2: {"d": (2, 3)}, 1: {"d": (1, 2)}}, "b": {1: {"d": (1, 2)}}, "d": {1: {}, 2: {}}}
        assert resolve(ix, {"a": (1, 3), "b": (1, 2)}) == {"a": 1, "b": 1, "d": 1}

    def public_cycles(self):
        from resolver import resolve
        ix = {"a": {1: {"b": (1, 2)}}, "b": {1: {"a": (1, 2)}, 2: {"z": (1, 2)}}}
        assert resolve(ix, {"a": (1, 3)}) == {"a": 1, "b": 1}
        with self.assertRaises(ValueError):
            resolve(ix, {"a": (2, 3)})

    def hidden_generated(self):
        from resolver import resolve
        rng = random.Random(437)
        names = "abcde"
        for _ in range(128):
            ix = {n: {v: {rng.choice(names): rng.choice([(1, 2), (2, 3), (1, 3)]) for _ in range(rng.randrange(3))}
                      for v in (1, 2)} for n in names}
            roots = {rng.choice(names): (1, 3), "a": (1, 3)}
            original = copy.deepcopy((ix, roots))
            # Exhaustively enumerate assignments, then reconstruct their DFS decision order.
            solutions = []
            for versions in itertools.product((1, 2), repeat=len(names)):
                chosen = dict(zip(names, versions))
                required = dict(roots)
                order = []
                while set(required) - {n for n, _ in order}:
                    n = min(set(required) - {p for p, _ in order})
                    version = chosen[n]
                    order.append((n, -version))
                    for dependency, (lo, hi) in ix[n][version].items():
                        prev = required.get(dependency, (1, 3))
                        required[dependency] = max(lo, prev[0]), min(hi, prev[1])
                if all(lo <= chosen[n] < hi for n, (lo, hi) in required.items()):
                    solutions.append((order, {n: chosen[n] for n in required}))
            if solutions:
                assert resolve(ix, roots) == min(solutions)[1]
            else:
                with self.assertRaises(ValueError):
                    resolve(ix, roots)
            assert (ix, roots) == original

    def hidden_late_constraint(self):
        from resolver import resolve
        ix = {"a": {2: {"a": (1, 2)}, 1: {}}, "b": {9: {"a": (2, 3)}, 8: {"a": (1, 2)}}, "unreachable": {1: {}}}
        assert resolve(ix, {"b": (8, 10), "a": (1, 3)}) == {"a": 1, "b": 8}
        assert resolve(ix, {}) == {}
        with self.assertRaises(ValueError):
            resolve(ix, {"missing": (1, 2)})


UTC = dt.timezone.utc


def instant(s):
    return dt.datetime.fromisoformat(s).replace(tzinfo=UTC)


class Wallclock(unittest.TestCase):
    def public_gap(self):
        from wallclock import next_run
        assert next_run("America/New_York", instant("2024-03-10T00:00"), {6}, {150}) == instant("2024-03-17T06:30")

    def public_fold_order(self):
        from wallclock import next_run
        assert next_run("America/New_York", instant("2024-11-03T05:40"), {6}, {90}) == instant("2024-11-03T06:30")
        assert next_run("America/New_York", instant("2024-11-03T05:40"), {6}, {90, 110}) == instant("2024-11-03T05:50")

    def hidden_oracle(self):
        from wallclock import next_run
        cases = [
            ("Australia/Lord_Howe", "2024-04-06T14:57"),
            ("Australia/Lord_Howe", "2024-10-05T15:22"),
            ("Pacific/Apia", "2011-12-30T09:32"),
            ("America/St_Johns", "2024-11-03T04:14"),
            ("Europe/Dublin", "2024-10-27T00:24"),
            ("Asia/Kathmandu", "2027-01-03T23:59"),
        ]
        rng = random.Random(812)
        for zone, stamp in cases:
            tz = ZoneInfo(zone)
            base = instant(stamp)
            for _ in range(3):
                after = base + dt.timedelta(minutes=rng.randint(-200, 200), seconds=27)
                weekdays = {after.astimezone(tz).weekday(), rng.randrange(7)}
                minutes = {rng.randrange(1440) for _ in range(4)}
                probe = after.replace(second=0) + dt.timedelta(minutes=1)
                while True:
                    here = probe.astimezone(tz)
                    if here.weekday() in weekdays and here.hour * 60 + here.minute in minutes:
                        break
                    probe += dt.timedelta(minutes=1)
                assert next_run(zone, after.astimezone(tz), weekdays, minutes) == probe

    def hidden_strict_and_invalid(self):
        from wallclock import next_run
        after = instant("2028-07-01T04:01")
        for args in [("bad/zone", after, {0}, {0}), ("UTC", after, {}, {0}), ("UTC", after, {7}, {0}),
                     ("UTC", after, {2}, {1440}), ("UTC", after.replace(tzinfo=None), {2}, {0})]:
            with self.assertRaises(ValueError):
                next_run(*args)
        for _ in range(180):
            got = next_run("UTC", after, {5}, {241})
            assert got == after + dt.timedelta(days=7)
            assert got.utcoffset() == dt.timedelta(0)


class Reconcile(unittest.TestCase):
    def public_touching(self):
        from reconcile import merge
        assert merge(list("abcde"), [(1, 4, ["X"])], [(1, 1, ["L"]), (4, 4, ["R"])]) == list("aLXRe")
        with self.assertRaises(ValueError):
            merge(list("abc"), [(0, 3, [])], [(1, 1, ["x"])])

    def public_dedupe(self):
        from reconcile import merge
        assert merge([0], [(0, 0, [1])], [(0, 0, [1])]) == [1, 0]
        with self.assertRaises(ValueError):
            merge([0], [(0, 0, [1])], [(0, 0, [2])])

    def hidden_random(self):
        from reconcile import merge
        rng = random.Random(616)
        base = list(range(20))
        for _ in range(400):
            sides = []
            for _ in range(2):
                out = []
                cursor = 0
                while cursor <= len(base):
                    if rng.random() < 0.3:
                        end = rng.randrange(cursor, min(len(base), cursor + 5) + 1)
                        out.append((cursor, end, [rng.randrange(30, 34)]))
                        cursor = max(cursor + 1, end)
                    else:
                        cursor += 1
                sides.append(out)
            left, right = sides
            conflict = any(
                (a, b, x) != (c, d, y)
                and (max(a, c) < min(b, d) or a == b == c == d or a < c == d < b or c < a == b < d)
                for a, b, x in left for c, d, y in right
            )
            previous = copy.deepcopy((base, left, right))
            if conflict:
                with self.assertRaises(ValueError):
                    merge(base, left, right)
            else:
                applied = base.copy()
                unique = {(a, b, tuple(x)) for a, b, x in left + right}
                for a, b, x in sorted(unique, reverse=True):
                    applied[a:b] = x
                assert merge(base, left, right) == applied
            assert (base, left, right) == previous

    def hidden_validation_and_scale(self):
        from reconcile import merge
        base = list(range(18000))
        for edits in [[(3, 5, []), (4, 4, [])], [(3, 3, []), (3, 4, [])], [(3, 2, [])], [(-1, 0, [])]]:
            with self.assertRaises(ValueError):
                merge(base, edits, [])
        left = [(i, i + 1, ["L"]) for i in range(0, len(base), 2)]
        right = [(i, i + 1, ["R"]) for i in range(1, len(base), 2)]
        assert merge(base, left, right) == ["L", "R"] * (len(base) // 2)


class Singleflight(unittest.IsolatedAsyncioTestCase):
    async def public_fanout(self):
        from singleflight import SingleFlight
        cache = SingleFlight()
        counter = 0

        async def load():
            nonlocal counter
            counter += 1
            await asyncio.sleep(0)
            return None

        assert await asyncio.gather(*(cache.get("a", load) for _ in range(25))) == [None] * 25
        assert await cache.get("a", load) is None
        assert counter == 1

    async def public_invalidation(self):
        from singleflight import SingleFlight
        cache = SingleFlight()
        started, release = asyncio.Event(), asyncio.Event()

        async def old():
            started.set()
            await release.wait()
            return "old"

        async def new():
            return "new"

        waiter = asyncio.create_task(cache.get("a", old))
        await started.wait()
        await cache.invalidate("a")
        assert await cache.get("a", new) == "new"
        release.set()
        assert await waiter == "old"
        assert await cache.get("a", old) == "new"

    async def hidden_cancellation(self):
        from singleflight import SingleFlight
        cache = SingleFlight()
        started, release = asyncio.Event(), asyncio.Event()
        counter = 0

        async def load():
            nonlocal counter
            counter += 1
            started.set()
            await release.wait()
            return 17

        first = asyncio.create_task(cache.get("a", load))
        await started.wait()
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        late = asyncio.create_task(cache.get("a", load))
        await asyncio.sleep(0)
        release.set()
        assert await late == 17
        assert counter == 1

    async def hidden_fail_retry(self):
        from singleflight import SingleFlight
        cache = SingleFlight()
        hits = 0

        async def error():
            nonlocal hits
            hits += 1
            await asyncio.sleep(0)
            raise LookupError("shared")

        async def ok():
            return 8

        failures = await asyncio.gather(*(cache.get("a", error) for _ in range(12)), return_exceptions=True)
        assert all(isinstance(exc, LookupError) for exc in failures)
        assert hits == 1
        assert await cache.get("a", ok) == 8

    async def hidden_invalidation_chain(self):
        from singleflight import SingleFlight
        cache = SingleFlight()
        started = [asyncio.Event() for _ in range(4)]
        release = [asyncio.Event() for _ in range(4)]

        async def load(i):
            started[i].set()
            await release[i].wait()
            if i == 1:
                raise ValueError("stale")
            return i

        waiters = []
        for i in range(4):
            waiters.append(asyncio.create_task(cache.get("x", lambda i=i: load(i))))
            await started[i].wait()
            if i < 3:
                await cache.invalidate("x")
        for i in (0, 3, 1, 2):
            release[i].set()
            if i == 1:
                with self.assertRaises(ValueError):
                    await waiters[i]
            else:
                assert await waiters[i] == i
        assert await cache.get("x", lambda: load(0)) == 3


class Ledger(unittest.TestCase):
    def public_durable(self):
        from ledger import apply, setup
        with tempfile.TemporaryDirectory() as d:
            db = Path(d) / "store.db"
            with sqlite3.connect(db) as con:
                setup(con)
                assert apply(con, "A", [("x", -5), ("x", 15), ("y", 1)]) is True
            with sqlite3.connect(db) as con:
                assert apply(con, "A", [("y", 1), ("x", 10)]) is False
                with self.assertRaises(ValueError):
                    apply(con, "A", [("y", 1)])
                assert con.execute("SELECT * FROM stock ORDER BY sku").fetchall() == [("x", 10), ("y", 1)]

    def public_rollback(self):
        from ledger import apply, setup
        con = sqlite3.connect(":memory:")
        setup(con)
        apply(con, "A", [("x", 10)])
        with self.assertRaises(ValueError):
            apply(con, "bad", [("x", 5), ("y", -1)])
        assert con.execute("SELECT * FROM stock").fetchall() == [("x", 10)]
        assert apply(con, "bad", [("y", 1)]) is True

    def hidden_outer_transaction(self):
        from ledger import apply, setup
        con = sqlite3.connect(":memory:")
        setup(con)
        con.execute("CREATE TABLE unrelated(n)")
        con.execute("BEGIN")
        con.execute("INSERT INTO unrelated VALUES (1)")
        setup(con)
        assert apply(con, "A", [("z", 36)]) is True
        with self.assertRaises(ValueError):
            apply(con, "B", [("z", -40)])
        assert con.in_transaction
        assert con.execute("SELECT * FROM unrelated").fetchall() == [(1,)]
        assert con.execute("SELECT * FROM stock").fetchall() == [("z", 36)]
        con.rollback()
        assert con.execute("SELECT * FROM stock").fetchall() == []
        assert apply(con, "A", [("z", 1)]) is True

    def hidden_integer_and_zero(self):
        from ledger import apply, setup
        con = sqlite3.connect(":memory:")
        setup(con)
        assert apply(con, "A", [("z", 0), ("n", 2**63 - 1)]) is True
        assert apply(con, "A", [("n", 2**63 - 1), ("z", -5), ("z", 5)]) is False
        for changes in [[("n", 1)], [("n", True)], [("", 1)], [("z", 2**63)], [("z", 1.0)], [("z",)]]:
            with self.assertRaises(ValueError):
                apply(con, "B", changes)
        assert con.execute("SELECT * FROM stock ORDER BY sku").fetchall() == [("n", 2**63 - 1), ("z", 0)]

    def hidden_two_writers(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        from ledger import apply, setup
        with tempfile.TemporaryDirectory() as d:
            db = Path(d) / "store.db"
            with sqlite3.connect(db) as con:
                setup(con)
            barrier = Barrier(4)

            def write(i):
                with sqlite3.connect(db, timeout=4) as con:
                    barrier.wait(timeout=4)
                    assert apply(con, "shared", [("n", 2)]) in (True, False)
                    for j in range(10):
                        assert apply(con, f"{i}-{j}", [("n", 1)]) is True

            with ThreadPoolExecutor(4) as workers:
                list(workers.map(write, range(4)))
            with sqlite3.connect(db) as con:
                assert con.execute("SELECT qty FROM stock WHERE sku='n'").fetchone() == (42,)


class Sorter(unittest.TestCase):
    def public_stability(self):
        from sorter import external_sort
        with tempfile.TemporaryDirectory() as d:
            records = ["2|y\n", "1|\x00", "2|", "", "1|🦊", "2|a\rb"]
            seen = []
            def key(record):
                seen.append(record)
                return int(record[0]) if record else -1
            assert list(external_sort(iter(records), key, 2, d)) == [records[i] for i in (3, 1, 4, 0, 2, 5)]
            assert seen == records
            assert not list(Path(d).iterdir())

    def public_chunks(self):
        from chunking import sorted_chunks
        with tempfile.TemporaryDirectory() as d:
            chunks = sorted_chunks(iter(["bb", "a", "c"]), len, 2, d)
            first = Path(next(chunks))
            assert [json.loads(row) for row in first.read_text().splitlines()] == [[1, 1, "a"], [2, 0, "bb"]]
            chunks.close()
            assert not list(Path(d).iterdir())

    def hidden_many_runs_and_open_limit(self):
        import resource
        from sorter import external_sort
        rng = random.Random(163)
        records = [f"{rng.randrange(-5, 6)}:{i}\r\n" for i in range(1200)]
        def key(record):
            return int(record.split(":", 1)[0])
        with tempfile.TemporaryDirectory() as d:
            keep = Path(d) / "unrelated"
            keep.write_text("untouched")
            soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
            try:
                resource.setrlimit(resource.RLIMIT_NOFILE, (24, hard))
                assert list(external_sort(iter(records), key, 2, d)) == sorted(records, key=key)
            finally:
                resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))
            assert list(Path(d).iterdir()) == [keep]
            assert keep.read_text() == "untouched"

    def hidden_cleanup_on_errors(self):
        from sorter import external_sort
        def records():
            yield from map(str, range(99))
            raise LookupError("source stopped")
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(LookupError):
                list(external_sort(records(), int, 5, d))
            assert not list(Path(d).iterdir())
            stream = external_sort(iter(map(str, range(250))), int, 4, d)
            assert next(stream) == "0"
            stream.close()
            assert not list(Path(d).iterdir())
            with self.assertRaises(ValueError):
                list(external_sort(iter(["1", "x"]), int, 1, d))
            assert not list(Path(d).iterdir())


def event(event_id, entity, seq, op, value=None):
    item = {"event_id": event_id, "entity": entity, "seq": seq, "op": op}
    if op != "delete":
        item["value"] = value
    return item


class Eventlog(unittest.TestCase):
    def public_merge(self):
        from eventlog import replay
        first = event("1", "a", 1, "put", {"x": {"n": 1, "y": 2}, "arr": [0]})
        second = event("2", "a", 2, "merge", {"x": {"n": None, "z": 3}, "arr": [1]})
        assert replay(iter([first, second, first])) == {"a": {"x": {"y": 2, "z": 3}, "arr": [1]}}
        assert first["value"]["x"] == {"n": 1, "y": 2}

    def public_id_and_sequence(self):
        from eventlog import replay
        first = event("1", "a", 1, "put", {})
        deleted = event("2", "a", 2, "delete")
        assert replay(iter([first, deleted, first, event("3", "a", 3, "merge", {"new": 1})])) == {"a": {"new": 1}}
        with self.assertRaises(ValueError):
            replay(iter([first, deleted, event("3", "a", 1, "put", {})]))

    def hidden_mutating_generator(self):
        from eventlog import replay
        def records():
            shared = event("1", "a", 1, "put", {"v": [1], "obj": {"old": True}})
            yield shared
            shared["value"]["v"].append(2)
            shared.update(event("2", "b", 1, "put", shared["value"]))
            yield shared
            shared["value"]["obj"].clear()
            shared.update(event("3", "a", 2, "merge", {"obj": {"new": 4}}))
            yield shared
            shared.clear()
        assert replay(records()) == {"a": {"v": [1], "obj": {"old": True, "new": 4}}, "b": {"v": [1, 2], "obj": {"old": True}}}

    def hidden_json_equivalence(self):
        from eventlog import replay
        first = event("1", "a", 1, "put", {"x": 1, "y": [True, {"nested": None}]})
        again = event("1", "a", 1, "put", {"y": [True, {"nested": None}], "x": 1.0})
        assert replay(iter([first, again])) == {"a": first["value"]}
        for different in ({"x": True, "y": first["value"]["y"]}, {"x": 1, "y": [1, {"nested": None}]},
                          {"x": 1, "y": [{"nested": None}, True]}):
            with self.assertRaises(ValueError):
                replay(iter([first, event("1", "a", 1, "put", different)]))

    def hidden_many_entities(self):
        from eventlog import replay
        rng = random.Random(923)
        def records():
            for seq in range(1, 51):
                entity_ids = list(range(20))
                rng.shuffle(entity_ids)
                for n in entity_ids:
                    item = event(f"{seq}:{n}", str(n), seq, "merge", {"current": seq, str(seq): n})
                    yield item
                    if n % 5 == 0:
                        yield copy.deepcopy(item)
        assert replay(records()) == {
            str(n): {"current": 50, **{str(seq): n for seq in range(1, 51)}} for n in range(20)
        }
