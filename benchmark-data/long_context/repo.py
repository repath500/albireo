"""Realistic multi-file Python repository (~12-16k tokens with spec & docs) for long-context multi-turn agent benchmarks."""

REPO_FILES = {
    "ARCHITECTURE.md": """# Helios Exchange Engine — Architecture & Invariants

Helios is a deterministic, single-writer, in-memory matching and settlement engine backed by an append-only JSONL write-ahead log (WAL).

## Core Modules
1. `models.py`: Immutable decimal-safe domain types (`Order`, `Fill`, `Account`, `LedgerEntry`, `WalRecord`). All prices and quantities use `Decimal` (never float) to prevent rounding drift.
2. `storage.py`: Append-only WAL (`EventLog`) with CRC32 framing, sequence numbers, snapshot save/load, and crash-recovery replay.
3. `matcher.py`: Price-time priority limit order book (`OrderBook`) with support for limit, market, IOC, FOK, stop-limit, and iceberg orders, plus self-trade prevention (STP).
4. `settlement.py`: Double-entry account ledger (`SettlementEngine`) with reserved-balance holds, maker/taker fee schedules, idempotent fill application, and sequence-watermark tracking.
5. `api.py`: Unified `ExchangeService` orchestrating risk checks, order intake, matching, WAL durability, settlement, snapshots, and cancel-on-disconnect.

## Non-Negotiable Invariants
- **Conservation of funds:** For every asset, `sum(available + reserved)` across all user accounts plus `fee_vault[asset]` MUST remain constant across all trades, cancels, and crash replays.
- **Strict idempotency:** Replaying the same WAL or re-applying a `Fill` with an already-seen `fill_id` MUST NOT double-debit, double-credit, or double-charge fees.
- **Deterministic replay:** Reconstructing state from `snapshot(seq=S) + wal_records(seq > S)` MUST produce the exact same order book, account balances, and `last_seq` as live execution.
- **Corrupt tail tolerance:** If the process crashes mid-write on the final WAL line (truncated JSON or CRC mismatch), recovery MUST truncate only the incomplete trailing line and preserve all prior committed records.
- **No negative balances:** Neither `available` nor `reserved` may ever become negative.
- **Price-time priority:** Better prices match first; at the same price, earlier `seq` matches first. Iceberg orders replenish their visible slice at the BACK of the price level queue (losing time priority for the newly revealed slice, receiving a new sequence number).
- **Self-trade prevention:** When an incoming order would match a resting order from the same `account_id`:
  - `stp="cancel_newest"`: cancel the remaining incoming order immediately without filling against self.
  - `stp="cancel_oldest"`: cancel the resting self-order and continue matching the incoming order against subsequent resting orders.
- **Fee rounding:** Fees are computed as `(notional * rate)` quantized to `Decimal("0.0001")` using `ROUND_HALF_UP`. Maker and taker fees are credited to `fee_vault[quote_asset]`.
- **Pre-trade margin & circuit breaker:**
  - Before resting or matching a buy order, reserve `qty * price * (1 + taker_fee_rate)` (rounded up to `0.0001`) in quote asset; for sell orders, reserve `qty` in base asset. Release unused reserves on fill/cancel.
  - Rolling notional velocity circuit breaker: track per-account executed notional over the last `window_seconds` (using injected `clock()`). If a new order's worst-case notional (`qty * price`) plus recent executed notional exceeds `max_notional_per_window`, reject with `RiskError("velocity_limit_exceeded")` before touching the book or balances.
  - Cancel-on-disconnect (`disconnect_session(session_id)`): atomically cancel all open orders tagged with `session_id` and release their remaining reserved balances.

## Historical Incident Log (for context)
- **INC-2026-014:** Partial WAL flush left an uncommitted trailing fragment; startup raised `json.JSONDecodeError` instead of truncating the corrupt tail.
- **INC-2026-019:** Replaying WAL after a crash double-applied fills because `SettlementEngine.apply_fill` only checked `last_seq` instead of tracking `applied_fill_ids`, and partial-fill reserve release used the fill price instead of the order's limit price, stranding reserved quote funds.
- **INC-2026-022:** Iceberg replenishment kept the original `seq`, allowing hidden liquidity to jump ahead of displayed orders at the same price level.
""",
    "models.py": """from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Literal, Optional

Side = Literal["buy", "sell"]
OrderType = Literal["limit", "stop_limit", "iceberg"]
STPMode = Literal["none", "cancel_newest", "cancel_oldest"]

QUANT = Decimal("0.0001")


def q(val: Decimal | str | int) -> Decimal:
    if isinstance(val, float):
        raise TypeError("float is forbidden for monetary/quantity values; use Decimal or str")
    return Decimal(val).quantize(QUANT, rounding=ROUND_HALF_UP)


class ExchangeError(Exception):
    pass


class RiskError(ExchangeError):
    pass


class StorageError(ExchangeError):
    pass


@dataclass
class Order:
    order_id: str
    account_id: str
    symbol: str
    side: Side
    price: Decimal
    qty: Decimal
    remaining: Decimal = field(init=False)
    seq: int = 0
    order_type: OrderType = "limit"
    stop_price: Optional[Decimal] = None
    triggered: bool = True
    display_qty: Optional[Decimal] = None
    visible_remaining: Decimal = field(init=False)
    stp: STPMode = "none"
    session_id: Optional[str] = None
    status: str = "open"  # open | filled | cancelled | rejected
    reserved_quote: Decimal = Decimal("0.0000")
    reserved_base: Decimal = Decimal("0.0000")

    def __post_init__(self) -> None:
        self.price = q(self.price)
        self.qty = q(self.qty)
        if self.price <= 0 or self.qty <= 0:
            raise ValueError("price and qty must be positive")
        self.remaining = self.qty
        if self.stop_price is not None:
            self.stop_price = q(self.stop_price)
            if self.order_type == "stop_limit":
                self.triggered = False
        if self.order_type == "iceberg":
            if self.display_qty is None:
                raise ValueError("iceberg order requires display_qty")
            self.display_qty = q(self.display_qty)
            if self.display_qty <= 0 or self.display_qty > self.qty:
                raise ValueError("display_qty must be in (0, qty]")
            self.visible_remaining = min(self.display_qty, self.remaining)
        else:
            self.visible_remaining = self.remaining

    def to_dict(self) -> dict[str, Any]:
        return {
            "order_id": self.order_id,
            "account_id": self.account_id,
            "symbol": self.symbol,
            "side": self.side,
            "price": str(self.price),
            "qty": str(self.qty),
            "remaining": str(self.remaining),
            "seq": self.seq,
            "order_type": self.order_type,
            "stop_price": str(self.stop_price) if self.stop_price is not None else None,
            "triggered": self.triggered,
            "display_qty": str(self.display_qty) if self.display_qty is not None else None,
            "visible_remaining": str(self.visible_remaining),
            "stp": self.stp,
            "session_id": self.session_id,
            "status": self.status,
            "reserved_quote": str(self.reserved_quote),
            "reserved_base": str(self.reserved_base),
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Order":
        o = cls(
            order_id=d["order_id"],
            account_id=d["account_id"],
            symbol=d["symbol"],
            side=d["side"],
            price=Decimal(d["price"]),
            qty=Decimal(d["qty"]),
            seq=int(d["seq"]),
            order_type=d.get("order_type", "limit"),
            stop_price=Decimal(d["stop_price"]) if d.get("stop_price") is not None else None,
            triggered=bool(d.get("triggered", True)),
            display_qty=Decimal(d["display_qty"]) if d.get("display_qty") is not None else None,
            stp=d.get("stp", "none"),
            session_id=d.get("session_id"),
            status=d.get("status", "open"),
            reserved_quote=Decimal(d.get("reserved_quote", "0.0000")),
            reserved_base=Decimal(d.get("reserved_base", "0.0000")),
        )
        o.remaining = Decimal(d["remaining"])
        o.visible_remaining = Decimal(d.get("visible_remaining", d["remaining"]))
        return o


@dataclass(frozen=True)
class Fill:
    fill_id: str
    symbol: str
    price: Decimal
    qty: Decimal
    maker_order_id: str
    taker_order_id: str
    maker_account_id: str
    taker_account_id: str
    taker_side: Side
    seq: int
    timestamp: float
    maker_limit_price: Decimal = Decimal("0.0000")
    taker_limit_price: Decimal = Decimal("0.0000")

    def to_dict(self) -> dict[str, Any]:
        return {
            "fill_id": self.fill_id,
            "symbol": self.symbol,
            "price": str(self.price),
            "qty": str(self.qty),
            "maker_order_id": self.maker_order_id,
            "taker_order_id": self.taker_order_id,
            "maker_account_id": self.maker_account_id,
            "taker_account_id": self.taker_account_id,
            "taker_side": self.taker_side,
            "seq": self.seq,
            "timestamp": self.timestamp,
            "maker_limit_price": str(self.maker_limit_price),
            "taker_limit_price": str(self.taker_limit_price),
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "Fill":
        return cls(
            fill_id=d["fill_id"],
            symbol=d["symbol"],
            price=Decimal(d["price"]),
            qty=Decimal(d["qty"]),
            maker_order_id=d["maker_order_id"],
            taker_order_id=d["taker_order_id"],
            maker_account_id=d["maker_account_id"],
            taker_account_id=d["taker_account_id"],
            taker_side=d["taker_side"],
            seq=int(d["seq"]),
            timestamp=float(d["timestamp"]),
            maker_limit_price=Decimal(d.get("maker_limit_price", d["price"])),
            taker_limit_price=Decimal(d.get("taker_limit_price", d["price"])),
        )


@dataclass
class Balance:
    available: Decimal = Decimal("0.0000")
    reserved: Decimal = Decimal("0.0000")

    def to_dict(self) -> dict[str, str]:
        return {"available": str(q(self.available)), "reserved": str(q(self.reserved))}

    @classmethod
    def from_dict(cls, d: dict[str, str]) -> "Balance":
        return cls(available=Decimal(d["available"]), reserved=Decimal(d["reserved"]))
""",
    "storage.py": """from __future__ import annotations

import json
import os
import zlib
from pathlib import Path
from typing import Any, Optional

from models import StorageError


class EventLog:
    \"\"\"Append-only JSONL WAL with CRC32 integrity framing and snapshot compaction.\"\"\"

    def __init__(self, directory: str | Path) -> None:
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.wal_path = self.dir / "events.wal"
        self.snap_path = self.dir / "snapshot.json"
        self._seq = 0
        if self.wal_path.exists():
            # BUG: does not tolerate truncated/corrupt trailing line on init
            for rec in self.read_records():
                self._seq = max(self._seq, int(rec["seq"]))

    @property
    def last_seq(self) -> int:
        return self._seq

    def next_seq(self) -> int:
        self._seq += 1
        return self._seq

    @staticmethod
    def _encode_record(rec: dict[str, Any]) -> str:
        payload = json.dumps(rec, sort_keys=True, separators=(",", ":"))
        crc = zlib.crc32(payload.encode("utf-8")) & 0xFFFFFFFF
        return f"{crc:08x}|{payload}\\n"

    @staticmethod
    def _decode_line(line: str) -> dict[str, Any]:
        if "|" not in line:
            raise StorageError("missing crc delimiter")
        crc_hex, payload = line.split("|", 1)
        expected = int(crc_hex, 16)
        actual = zlib.crc32(payload.encode("utf-8")) & 0xFFFFFFFF
        if actual != expected:
            raise StorageError(f"crc mismatch: expected {expected:08x}, got {actual:08x}")
        return json.loads(payload)

    def append(self, kind: str, data: dict[str, Any], seq: Optional[int] = None) -> dict[str, Any]:
        s = self.next_seq() if seq is None else seq
        if s > self._seq:
            self._seq = s
        rec = {"seq": s, "kind": kind, "data": data}
        line = self._encode_record(rec)
        with open(self.wal_path, "a", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
        return rec

    def read_records(self, after_seq: int = 0) -> list[dict[str, Any]]:
        if not self.wal_path.exists():
            return []
        out: list[dict[str, Any]] = []
        raw_lines = self.wal_path.read_text(encoding="utf-8").splitlines()
        for line in raw_lines:
            if not line.strip():
                continue
            rec = self._decode_line(line)
            if int(rec["seq"]) > after_seq:
                out.append(rec)
        return out

    def save_snapshot(self, seq: int, state: dict[str, Any]) -> None:
        # BUG: non-atomic write and does not compact old WAL records
        payload = json.dumps({"seq": seq, "state": state}, sort_keys=True)
        self.snap_path.write_text(payload, encoding="utf-8")

    def load_snapshot(self) -> Optional[dict[str, Any]]:
        if not self.snap_path.exists():
            return None
        return json.loads(self.snap_path.read_text(encoding="utf-8"))

    def compact(self, snapshot_seq: int) -> int:
        \"\"\"Remove WAL records with seq <= snapshot_seq atomically. Returns count removed.\"\"\"
        # TODO: implement atomic WAL compaction
        raise NotImplementedError("compact not implemented")
""",
    "matcher.py": """from __future__ import annotations

from decimal import Decimal
from typing import Callable, Optional

from models import Fill, Order, q


class OrderBook:
    \"\"\"Price-time priority limit order book for a single symbol.\"\"\"

    def __init__(self, symbol: str, clock: Callable[[], float] = lambda: 0.0) -> None:
        self.symbol = symbol
        self.clock = clock
        self.bids: list[Order] = []  # sorted: price desc, seq asc
        self.asks: list[Order] = []  # sorted: price asc, seq asc
        self.stop_orders: list[Order] = []
        self.orders_by_id: dict[str, Order] = {}
        self.last_trade_price: Optional[Decimal] = None
        self._fill_counter = 0

    def _next_fill_id(self, seq: int) -> str:
        self._fill_counter += 1
        return f"{self.symbol}-f{seq}-{self._fill_counter}"

    def _sort_book(self) -> None:
        self.bids.sort(key=lambda o: (-o.price, o.seq))
        self.asks.sort(key=lambda o: (o.price, o.seq))

    def best_bid(self) -> Optional[Decimal]:
        return self.bids[0].price if self.bids else None

    def best_ask(self) -> Optional[Decimal]:
        return self.asks[0].price if self.asks else None

    def add_order(self, order: Order, next_seq: Callable[[], int]) -> tuple[list[Fill], list[Order]]:
        \"\"\"Submit an order to the book. Returns (fills, cancelled_orders_from_stp).\"\"\"
        if order.symbol != self.symbol:
            raise ValueError(f"symbol mismatch: {order.symbol} != {self.symbol}")
        self.orders_by_id[order.order_id] = order

        # BUG: stop_limit orders are not held in stop_orders or triggered by last_trade_price
        # BUG: STP (cancel_newest / cancel_oldest) is not enforced
        # BUG: iceberg orders match full remaining instead of visible_remaining and don't lose time priority on replenish
        fills: list[Fill] = []
        cancelled: list[Order] = []
        opp = self.asks if order.side == "buy" else self.bids

        i = 0
        while order.remaining > 0 and i < len(opp):
            resting = opp[i]
            crosses = (
                order.price >= resting.price
                if order.side == "buy"
                else order.price <= resting.price
            )
            if not crosses:
                break
            fill_qty = q(min(order.remaining, resting.remaining))
            exec_price = resting.price
            order.remaining = q(order.remaining - fill_qty)
            resting.remaining = q(resting.remaining - fill_qty)
            resting.visible_remaining = min(resting.visible_remaining, resting.remaining)
            self.last_trade_price = exec_price

            fills.append(
                Fill(
                    fill_id=self._next_fill_id(order.seq),
                    symbol=self.symbol,
                    price=exec_price,
                    qty=fill_qty,
                    maker_order_id=resting.order_id,
                    taker_order_id=order.order_id,
                    maker_account_id=resting.account_id,
                    taker_account_id=order.account_id,
                    taker_side=order.side,
                    seq=order.seq,
                    timestamp=self.clock(),
                    maker_limit_price=resting.price,
                    taker_limit_price=order.price,
                )
            )
            if resting.remaining == 0:
                resting.status = "filled"
                opp.pop(i)
            else:
                i += 1

        if order.remaining == 0:
            order.status = "filled"
        else:
            book_side = self.bids if order.side == "buy" else self.asks
            book_side.append(order)
            self._sort_book()

        return fills, cancelled

    def cancel_order(self, order_id: str) -> Optional[Order]:
        order = self.orders_by_id.get(order_id)
        if order is None or order.status != "open":
            return None
        order.status = "cancelled"
        self.bids = [o for o in self.bids if o.order_id != order_id]
        self.asks = [o for o in self.asks if o.order_id != order_id]
        self.stop_orders = [o for o in self.stop_orders if o.order_id != order_id]
        return order

    def snapshot_state(self) -> dict:
        return {
            "symbol": self.symbol,
            "bids": [o.to_dict() for o in self.bids],
            "asks": [o.to_dict() for o in self.asks],
            "stop_orders": [o.to_dict() for o in self.stop_orders],
            "last_trade_price": str(self.last_trade_price) if self.last_trade_price is not None else None,
            "fill_counter": self._fill_counter,
        }

    def restore_state(self, state: dict) -> None:
        self.bids = [Order.from_dict(d) for d in state.get("bids", [])]
        self.asks = [Order.from_dict(d) for d in state.get("asks", [])]
        self.stop_orders = [Order.from_dict(d) for d in state.get("stop_orders", [])]
        self.orders_by_id = {o.order_id: o for o in self.bids + self.asks + self.stop_orders}
        ltp = state.get("last_trade_price")
        self.last_trade_price = Decimal(ltp) if ltp is not None else None
        self._fill_counter = int(state.get("fill_counter", 0))
""",
    "settlement.py": """from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from typing import Any

from models import Balance, Fill, Order, RiskError, q


class SettlementEngine:
    \"\"\"Double-entry balance manager with reserve holds, fee vaults, and idempotent fill settlement.\"\"\"

    def __init__(
        self,
        maker_fee_rate: Decimal = Decimal("0.0010"),
        taker_fee_rate: Decimal = Decimal("0.0020"),
    ) -> None:
        self.maker_fee_rate = maker_fee_rate
        self.taker_fee_rate = taker_fee_rate
        self.accounts: dict[str, dict[str, Balance]] = defaultdict(lambda: defaultdict(Balance))
        self.fee_vault: dict[str, Decimal] = defaultdict(lambda: Decimal("0.0000"))
        self.applied_fill_ids: set[str] = set()
        self.last_seq: int = 0

    def deposit(self, account_id: str, asset: str, amount: Decimal | str) -> None:
        amt = q(amount)
        if amt <= 0:
            raise ValueError("deposit must be positive")
        bal = self.accounts[account_id][asset]
        bal.available = q(bal.available + amt)

    def balance(self, account_id: str, asset: str) -> Balance:
        return self.accounts[account_id][asset]

    def total_supply(self, asset: str) -> Decimal:
        total = self.fee_vault[asset]
        for assets in self.accounts.values():
            if asset in assets:
                total = q(total + assets[asset].available + assets[asset].reserved)
        return q(total)

    def reserve_for_order(self, order: Order, base_asset: str, quote_asset: str) -> None:
        if order.side == "buy":
            needed = q(order.qty * order.price * (Decimal("1") + self.taker_fee_rate))
            bal = self.accounts[order.account_id][quote_asset]
            if bal.available < needed:
                raise RiskError(f"insufficient {quote_asset}: need {needed}, have {bal.available}")
            bal.available = q(bal.available - needed)
            bal.reserved = q(bal.reserved + needed)
            order.reserved_quote = needed
        else:
            needed = q(order.qty)
            bal = self.accounts[order.account_id][base_asset]
            if bal.available < needed:
                raise RiskError(f"insufficient {base_asset}: need {needed}, have {bal.available}")
            bal.available = q(bal.available - needed)
            bal.reserved = q(bal.reserved + needed)
            order.reserved_base = needed

    def release_remaining_reserve(self, order: Order, base_asset: str, quote_asset: str) -> None:
        if order.side == "buy" and order.reserved_quote > 0:
            bal = self.accounts[order.account_id][quote_asset]
            rel = order.reserved_quote
            bal.reserved = q(bal.reserved - rel)
            bal.available = q(bal.available + rel)
            order.reserved_quote = Decimal("0.0000")
        elif order.side == "sell" and order.reserved_base > 0:
            bal = self.accounts[order.account_id][base_asset]
            rel = order.reserved_base
            bal.reserved = q(bal.reserved - rel)
            bal.available = q(bal.available + rel)
            order.reserved_base = Decimal("0.0000")

    def apply_fill(
        self,
        fill: Fill,
        base_asset: str,
        quote_asset: str,
        maker_order: Order | None = None,
        taker_order: Order | None = None,
    ) -> bool:
        \"\"\"Settle a fill idempotently. Returns False if fill was already applied.\"\"\"
        # BUG: checks only last_seq instead of applied_fill_ids, so multiple fills with same seq
        # or replayed fills with seq > last_seq can double-settle or be skipped!
        if fill.seq < self.last_seq:
            return False

        notional = q(fill.price * fill.qty)
        maker_fee = q(notional * self.maker_fee_rate)
        taker_fee = q(notional * self.taker_fee_rate)

        if fill.taker_side == "buy":
            buyer, seller = fill.taker_account_id, fill.maker_account_id
            buyer_fee, seller_fee = taker_fee, maker_fee
            buyer_order, seller_order = taker_order, maker_order
        else:
            buyer, seller = fill.maker_account_id, fill.taker_account_id
            buyer_fee, seller_fee = maker_fee, taker_fee
            buyer_order, seller_order = maker_order, taker_order

        # BUG: releases only notional + buyer_fee from buyer.reserved instead of
        # refunding price-improvement + maker/taker fee reserve delta to buyer.available!
        buyer_quote = self.accounts[buyer][quote_asset]
        buyer_base = self.accounts[buyer][base_asset]
        seller_base = self.accounts[seller][base_asset]
        seller_quote = self.accounts[seller][quote_asset]

        debit = q(notional + buyer_fee)
        buyer_quote.reserved = q(buyer_quote.reserved - debit)
        if buyer_order is not None:
            buyer_order.reserved_quote = q(buyer_order.reserved_quote - debit)
        buyer_base.available = q(buyer_base.available + fill.qty)

        seller_base.reserved = q(seller_base.reserved - fill.qty)
        if seller_order is not None:
            seller_order.reserved_base = q(seller_order.reserved_base - fill.qty)
        seller_quote.available = q(seller_quote.available + notional - seller_fee)

        self.fee_vault[quote_asset] = q(self.fee_vault[quote_asset] + buyer_fee + seller_fee)
        self.applied_fill_ids.add(fill.fill_id)
        self.last_seq = max(self.last_seq, fill.seq)
        return True

    def snapshot_state(self) -> dict[str, Any]:
        return {
            "accounts": {
                acct: {asset: bal.to_dict() for asset, bal in assets.items()}
                for acct, assets in self.accounts.items()
            },
            "fee_vault": {k: str(v) for k, v in self.fee_vault.items()},
            "applied_fill_ids": sorted(self.applied_fill_ids),
            "last_seq": self.last_seq,
        }

    def restore_state(self, state: dict[str, Any]) -> None:
        self.accounts.clear()
        for acct, assets in state.get("accounts", {}).items():
            for asset, bd in assets.items():
                self.accounts[acct][asset] = Balance.from_dict(bd)
        self.fee_vault.clear()
        for asset, v in state.get("fee_vault", {}).items():
            self.fee_vault[asset] = Decimal(v)
        self.applied_fill_ids = set(state.get("applied_fill_ids", []))
        self.last_seq = int(state.get("last_seq", 0))
""",
    "api.py": """from __future__ import annotations

from collections import defaultdict, deque
from decimal import Decimal
from pathlib import Path
from typing import Callable, Optional

from matcher import OrderBook
from models import Fill, Order, RiskError, Side, STPMode, OrderType, q
from settlement import SettlementEngine
from storage import EventLog


class ExchangeService:
    \"\"\"High-level exchange orchestrator: WAL + OrderBook + Settlement + Risk.\"\"\"

    def __init__(
        self,
        data_dir: str | Path,
        symbol: str = "BTC-USD",
        clock: Callable[[], float] = lambda: 0.0,
        maker_fee_rate: Decimal = Decimal("0.0010"),
        taker_fee_rate: Decimal = Decimal("0.0020"),
        max_notional_per_window: Optional[Decimal] = None,
        window_seconds: float = 60.0,
    ) -> None:
        self.symbol = symbol
        self.base_asset, self.quote_asset = symbol.split("-", 1)
        self.clock = clock
        self.log = EventLog(data_dir)
        self.book = OrderBook(symbol, clock=clock)
        self.settlement = SettlementEngine(maker_fee_rate=maker_fee_rate, taker_fee_rate=taker_fee_rate)
        self.max_notional_per_window = q(max_notional_per_window) if max_notional_per_window is not None else None
        self.window_seconds = window_seconds
        self._velocity: dict[str, deque[tuple[float, Decimal]]] = defaultdict(deque)
        self._recover()

    def _recover(self) -> None:
        snap = self.log.load_snapshot()
        after_seq = 0
        if snap is not None:
            after_seq = int(snap["seq"])
            self.book.restore_state(snap["state"]["book"])
            self.settlement.restore_state(snap["state"]["settlement"])
        for rec in self.log.read_records(after_seq=after_seq):
            self._apply_record(rec)

    def _apply_record(self, rec: dict) -> None:
        kind = rec["kind"]
        data = rec["data"]
        if kind == "deposit":
            self.settlement.deposit(data["account_id"], data["asset"], Decimal(data["amount"]))
        elif kind == "order_new":
            order = Order.from_dict(data["order"])
            self.settlement.reserve_for_order(order, self.base_asset, self.quote_asset)
            fills, cancelled = self.book.add_order(order, lambda: int(rec["seq"]))
            for c in cancelled:
                self.settlement.release_remaining_reserve(c, self.base_asset, self.quote_asset)
            for f in fills:
                maker = self.book.orders_by_id.get(f.maker_order_id)
                taker = self.book.orders_by_id.get(f.taker_order_id)
                self.settlement.apply_fill(f, self.base_asset, self.quote_asset, maker, taker)
                if maker and maker.remaining == 0:
                    self.settlement.release_remaining_reserve(maker, self.base_asset, self.quote_asset)
            if order.remaining == 0 or order.status == "cancelled":
                self.settlement.release_remaining_reserve(order, self.base_asset, self.quote_asset)
        elif kind == "order_cancel":
            cancelled = self.book.cancel_order(data["order_id"])
            if cancelled is not None:
                self.settlement.release_remaining_reserve(cancelled, self.base_asset, self.quote_asset)

    def deposit(self, account_id: str, asset: str, amount: Decimal | str) -> None:
        amt = q(amount)
        self.settlement.deposit(account_id, asset, amt)
        self.log.append("deposit", {"account_id": account_id, "asset": asset, "amount": str(amt)})

    def place_order(
        self,
        order_id: str,
        account_id: str,
        side: Side,
        price: Decimal | str,
        qty: Decimal | str,
        *,
        order_type: OrderType = "limit",
        stop_price: Optional[Decimal | str] = None,
        display_qty: Optional[Decimal | str] = None,
        stp: STPMode = "none",
        session_id: Optional[str] = None,
    ) -> tuple[Order, list[Fill]]:
        # BUG: rolling velocity circuit breaker not enforced here
        seq = self.log.next_seq()
        order = Order(
            order_id=order_id,
            account_id=account_id,
            symbol=self.symbol,
            side=side,
            price=q(price),
            qty=q(qty),
            seq=seq,
            order_type=order_type,
            stop_price=q(stop_price) if stop_price is not None else None,
            display_qty=q(display_qty) if display_qty is not None else None,
            stp=stp,
            session_id=session_id,
        )
        self.settlement.reserve_for_order(order, self.base_asset, self.quote_asset)
        self.log.append("order_new", {"order": order.to_dict()}, seq=seq)
        fills, cancelled = self.book.add_order(order, self.log.next_seq)
        for c in cancelled:
            self.settlement.release_remaining_reserve(c, self.base_asset, self.quote_asset)
        for f in fills:
            maker = self.book.orders_by_id.get(f.maker_order_id)
            taker = self.book.orders_by_id.get(f.taker_order_id)
            self.settlement.apply_fill(f, self.base_asset, self.quote_asset, maker, taker)
            if maker and maker.remaining == 0:
                self.settlement.release_remaining_reserve(maker, self.base_asset, self.quote_asset)
        if order.remaining == 0 or order.status == "cancelled":
            self.settlement.release_remaining_reserve(order, self.base_asset, self.quote_asset)
        return order, fills

    def cancel_order(self, order_id: str) -> bool:
        cancelled = self.book.cancel_order(order_id)
        if cancelled is None:
            return False
        self.settlement.release_remaining_reserve(cancelled, self.base_asset, self.quote_asset)
        self.log.append("order_cancel", {"order_id": order_id})
        return True

    def disconnect_session(self, session_id: str) -> list[str]:
        \"\"\"Atomically cancel all open/pending orders for session_id and release reserves.\"\"\"
        # TODO: implement cancel-on-disconnect
        raise NotImplementedError("disconnect_session not implemented")

    def take_snapshot(self, compact_wal: bool = True) -> int:
        seq = self.log.last_seq
        state = {
            "book": self.book.snapshot_state(),
            "settlement": self.settlement.snapshot_state(),
        }
        self.log.save_snapshot(seq, state)
        if compact_wal:
            self.log.compact(seq)
        return seq
""",
}

TASKS = [
    {
        "id": "idempotent_replay",
        "title": "Idempotent settlement, price-improvement reserve release & corrupt-tail WAL recovery",
        "prompt": (
            "We hit INC-2026-014 and INC-2026-019 in production. Inspect the codebase (`ARCHITECTURE.md`, "
            "`storage.py`, `settlement.py`, `api.py`) using your tools, then fix BOTH issues:\n"
            "1. In `storage.py`: make `EventLog` tolerate a truncated or CRC-corrupted final WAL line on startup and during `read_records` "
            "(truncate only the bad trailing line on disk while preserving all valid prior records; still raise `StorageError` if corruption is in the middle of the log). "
            "Also implement atomic `save_snapshot` (write temp file + `os.replace`) and atomic `compact(snapshot_seq)` that rewrites the WAL to keep only records with `seq > snapshot_seq` and returns the number of removed records.\n"
            "2. In `settlement.py`: fix `apply_fill` so idempotency checks `fill.fill_id in self.applied_fill_ids` (NOT `fill.seq < self.last_seq`), "
            "AND properly release the proportional buyer reserve on partial fills (including price improvement when `fill.price < buyer_limit_price` and maker vs taker fee delta) so funds are never stranded and conservation of funds holds strictly across partial fills, cancels, and crash replays.\n"
            "Run `run_tests` to verify before finishing."
        ),
        "public_test": """import unittest
from decimal import Decimal
from pathlib import Path
import tempfile
from api import ExchangeService
from models import Fill, q
from storage import EventLog

class PublicTest(unittest.TestCase):
    def test_corrupt_tail_truncation_and_compact(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("alice", "USD", "1000")
            svc.deposit("bob", "BTC", "2")
            # Append a half-written corrupt line at the tail
            with open(Path(d) / "events.wal", "a", encoding="utf-8") as fh:
                fh.write("deadbeef|{\\"seq\\":99,\\"kind\\":\\"trunc")
            svc2 = ExchangeService(d)
            self.assertEqual(svc2.settlement.balance("alice", "USD").available, q("1000"))
            self.assertEqual(svc2.settlement.balance("bob", "BTC").available, q("2"))
            snap_seq = svc2.take_snapshot(compact_wal=True)
            self.assertGreaterEqual(snap_seq, 2)
            self.assertEqual(svc2.log.read_records(), [])

    def test_idempotent_multi_fill_and_price_improvement(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("buyer", "USD", "5000")
            svc.deposit("s1", "BTC", "2")
            svc.deposit("s2", "BTC", "2")
            svc.place_order("ask1", "s1", "sell", "100", "1")
            svc.place_order("ask2", "s2", "sell", "105", "1")
            # Buyer bids 120 for 2 BTC -> fills at 100 and 105 (same seq!) with price improvement
            _, fills = svc.place_order("bid1", "buyer", "buy", "120", "2")
            self.assertEqual(len(fills), 2)
            # Re-applying the same fills must be a no-op
            self.assertFalse(svc.settlement.apply_fill(fills[0], "BTC", "USD"))
            self.assertFalse(svc.settlement.apply_fill(fills[1], "BTC", "USD"))
            self.assertEqual(svc.settlement.balance("buyer", "USD").reserved, q("0"))
            self.assertEqual(svc.settlement.total_supply("USD"), q("5000"))
            self.assertEqual(svc.settlement.total_supply("BTC"), q("4"))
""",
        "hidden_test": """import unittest
from decimal import Decimal
from pathlib import Path
import tempfile
from api import ExchangeService
from models import StorageError, q
from storage import EventLog

class HiddenTest(unittest.TestCase):
    def test_middle_corruption_raises(self):
        with tempfile.TemporaryDirectory() as d:
            log = EventLog(d)
            log.append("deposit", {"account_id": "a", "asset": "USD", "amount": "10"})
            log.append("deposit", {"account_id": "b", "asset": "USD", "amount": "20"})
            log.append("deposit", {"account_id": "c", "asset": "USD", "amount": "30"})
            lines = log.wal_path.read_text(encoding="utf-8").splitlines()
            lines[1] = "00000000|" + lines[1].split("|", 1)[1]
            log.wal_path.write_text("\\n".join(lines) + "\\n", encoding="utf-8")
            with self.assertRaises(StorageError):
                EventLog(d)

    def test_partial_fill_reserve_release_and_crash_replay(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("buyer", "USD", "10000")
            svc.deposit("seller", "BTC", "5")
            svc.place_order("a1", "seller", "sell", "90", "1")
            # Buyer bids 100 for 3 BTC -> 1 fills at 90 (10 USD price improvement!), 2 remain resting at 100
            o, fills = svc.place_order("b1", "buyer", "buy", "100", "3")
            self.assertEqual(len(fills), 1)
            # Remaining reserve should cover only the 2 resting BTC at 100 * 1.002 = 200.4000
            self.assertEqual(svc.settlement.balance("buyer", "USD").reserved, q("200.4000"))
            self.assertEqual(svc.settlement.total_supply("USD"), q("10000"))
            # Take snapshot, add another trade, then crash & recover
            svc.take_snapshot(compact_wal=True)
            svc.place_order("a2", "seller", "sell", "100", "1")
            svc2 = ExchangeService(d)
            self.assertEqual(svc2.settlement.balance("buyer", "BTC").available, q("2"))
            self.assertEqual(svc2.settlement.balance("buyer", "USD").reserved, q("100.2000"))
            self.assertEqual(svc2.settlement.total_supply("USD"), q("10000"))
            self.assertEqual(svc2.settlement.total_supply("BTC"), q("5"))
""",
    },
    {
        "id": "iceberg_stp_stop_limit",
        "title": "Iceberg replenishment priority, STP (cancel_newest/oldest) & stop-limit triggering",
        "prompt": (
            "Implement the missing matching-engine features in `matcher.py` (and wire any needed updates in `api.py` / `models.py`) per `ARCHITECTURE.md`:\n"
            "1. **Self-Trade Prevention (`stp`):** When an incoming order would cross a resting order from the same `account_id`, "
            "enforce `stp='cancel_newest'` (cancel the remaining incoming order immediately, mark `status='cancelled'`, include it in returned `cancelled`) "
            "and `stp='cancel_oldest'` (cancel the resting self-order, mark `status='cancelled'`, include it in returned `cancelled`, and continue matching).\n"
            "2. **Iceberg orders (`order_type='iceberg'`):** Only `visible_remaining` is eligible to fill per pass. When a resting iceberg's `visible_remaining` hits 0 while `remaining > 0`, "
            "replenish `visible_remaining = min(display_qty, remaining)` and assign a fresh `seq = next_seq()` so it moves to the BACK of its price level queue (losing time priority to already-resting orders at the same price).\n"
            "3. **Stop-limit orders (`order_type='stop_limit'`):** Hold untriggered stop-limit orders in `stop_orders` until a trade executes at a triggering price "
            "(`last_trade_price >= stop_price` for buy stops; `last_trade_price <= stop_price` for sell stops). When triggered, mark `triggered=True`, assign `seq = next_seq()`, remove from `stop_orders`, and immediately match/rest it on the book (potentially triggering cascading stops).\n"
            "Run `run_tests` to verify."
        ),
        "public_test": """import unittest
import tempfile
from api import ExchangeService
from models import q

class PublicTest(unittest.TestCase):
    def test_stp_cancel_newest_and_oldest(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("alice", "USD", "5000")
            svc.deposit("alice", "BTC", "5")
            svc.deposit("bob", "BTC", "5")
            svc.place_order("a_sell", "alice", "sell", "100", "1")
            svc.place_order("b_sell", "bob", "sell", "100", "1")
            # cancel_newest: incoming cancels, resting stays
            o1, fills1 = svc.place_order("a_buy1", "alice", "buy", "100", "2", stp="cancel_newest")
            self.assertEqual(len(fills1), 0)
            self.assertEqual(o1.status, "cancelled")
            self.assertEqual(svc.settlement.balance("alice", "USD").reserved, q("0"))
            # cancel_oldest: resting alice order cancels, then matches bob
            o2, fills2 = svc.place_order("a_buy2", "alice", "buy", "100", "1", stp="cancel_oldest")
            self.assertEqual(len(fills2), 1)
            self.assertEqual(fills2[0].maker_account_id, "bob")
            self.assertEqual(svc.book.orders_by_id["a_sell"].status, "cancelled")

    def test_iceberg_loses_priority_on_replenish(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("ice", "BTC", "10")
            svc.deposit("lit", "BTC", "10")
            svc.deposit("buyer", "USD", "10000")
            svc.place_order("ice1", "ice", "sell", "100", "5", order_type="iceberg", display_qty="2")
            svc.place_order("lit1", "lit", "sell", "100", "2")
            # Buy 3: should take 2 from ice1 (visible), then 1 from lit1 (because ice1 replenished to back!)
            _, fills = svc.place_order("b1", "buyer", "buy", "100", "3")
            self.assertEqual([(f.maker_order_id, f.qty) for f in fills], [("ice1", q("2")), ("lit1", q("1"))])
""",
        "hidden_test": """import unittest
import tempfile
from api import ExchangeService
from models import q

class HiddenTest(unittest.TestCase):
    def test_stop_limit_triggers_and_matches(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("s1", "BTC", "10")
            svc.deposit("b1", "USD", "10000")
            svc.deposit("stop_buyer", "USD", "10000")
            svc.place_order("ask1", "s1", "sell", "100", "1")
            svc.place_order("ask2", "s1", "sell", "102", "1")
            # Buy stop-limit: trigger at >= 100, limit 105
            so, f0 = svc.place_order("st1", "stop_buyer", "buy", "105", "1", order_type="stop_limit", stop_price="100")
            self.assertEqual(len(f0), 0)
            self.assertFalse(so.triggered)
            # Trade at 100 triggers st1 which immediately fills against ask2 at 102
            _, fills = svc.place_order("bid1", "b1", "buy", "100", "1")
            self.assertTrue(so.triggered)
            self.assertEqual(len(fills), 2)
            self.assertEqual(fills[1].taker_order_id, "st1")
            self.assertEqual(fills[1].price, q("102"))
            self.assertEqual(svc.settlement.balance("stop_buyer", "BTC").available, q("1"))

    def test_iceberg_multiple_replenish_cycles(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("ice", "BTC", "10")
            svc.deposit("lit", "BTC", "10")
            svc.deposit("buyer", "USD", "10000")
            svc.place_order("ice1", "ice", "sell", "100", "5", order_type="iceberg", display_qty="2")
            svc.place_order("lit1", "lit", "sell", "100", "1")
            _, fills = svc.place_order("b1", "buyer", "buy", "100", "6")
            self.assertEqual(
                [(f.maker_order_id, f.qty) for f in fills],
                [("ice1", q("2")), ("lit1", q("1")), ("ice1", q("2")), ("ice1", q("1"))],
            )
""",
    },
    {
        "id": "circuit_breaker_and_cod",
        "title": "Rolling notional velocity circuit breaker & atomic cancel-on-disconnect",
        "prompt": (
            "Implement the pre-trade risk & session controls in `api.py` (and any helpers needed) per `ARCHITECTURE.md`:\n"
            "1. **Rolling notional velocity circuit breaker:** When `max_notional_per_window` is configured on `ExchangeService`, "
            "before reserving funds or writing to the WAL in `place_order`, prune velocity entries older than `clock() - window_seconds` for `account_id`. "
            "If `recent_notional + q(qty * price) > max_notional_per_window`, raise `RiskError('velocity_limit_exceeded')` cleanly (no WAL record, no balance change, no book mutation). "
            "Record executed fill notional (`q(fill.price * fill.qty)`) at `fill.timestamp` for BOTH maker and taker accounts.\n"
            "2. **Cancel-on-disconnect (`disconnect_session(session_id)`):** Atomically cancel every open order (resting bids, asks, AND untriggered `stop_orders`) "
            "tagged with `session_id`, release all their remaining reserves, append WAL `order_cancel` records for each cancelled order so replay matches live state, and return the sorted list of cancelled `order_id`s.\n"
            "Run `run_tests` to verify."
        ),
        "public_test": """import unittest
import tempfile
from api import ExchangeService
from models import RiskError, q

class PublicTest(unittest.TestCase):
    def test_velocity_circuit_breaker_and_window_expiry(self):
        now = [100.0]
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d, clock=lambda: now[0], max_notional_per_window="500", window_seconds=60.0)
            svc.deposit("alice", "USD", "5000")
            svc.deposit("bob", "BTC", "10")
            svc.place_order("ask1", "bob", "sell", "100", "5")
            svc.place_order("b1", "alice", "buy", "100", "4")  # 400 notional executed
            # 200 more within 60s -> 600 > 500 -> rejected!
            with self.assertRaises(RiskError):
                svc.place_order("b2", "alice", "buy", "100", "2")
            self.assertEqual(svc.settlement.balance("alice", "USD").reserved, q("0"))
            # Advance clock past window -> succeeds
            now[0] = 161.0
            o, fills = svc.place_order("b3", "alice", "buy", "100", "1")
            self.assertEqual(len(fills), 1)

    def test_disconnect_session_cancels_and_replays(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("alice", "USD", "5000")
            svc.place_order("o1", "alice", "buy", "100", "1", session_id="sess-A")
            svc.place_order("o2", "alice", "buy", "99", "1", session_id="sess-A")
            svc.place_order("o3", "alice", "buy", "98", "1", session_id="sess-B")
            cancelled = svc.disconnect_session("sess-A")
            self.assertEqual(cancelled, ["o1", "o2"])
            self.assertEqual(len(svc.book.bids), 1)
            self.assertEqual(svc.book.bids[0].order_id, "o3")
            # Replay from WAL must match
            svc2 = ExchangeService(d)
            self.assertEqual([o.order_id for o in svc2.book.bids], ["o3"])
            self.assertEqual(svc2.settlement.balance("alice", "USD").reserved, q("98.1960"))
""",
        "hidden_test": """import unittest
import tempfile
from api import ExchangeService
from models import RiskError, q

class HiddenTest(unittest.TestCase):
    def test_velocity_rejects_leaves_wal_clean(self):
        now = [10.0]
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d, clock=lambda: now[0], max_notional_per_window="250", window_seconds=30.0)
            svc.deposit("alice", "USD", "5000")
            seq_before = svc.log.last_seq
            with self.assertRaises(RiskError):
                svc.place_order("big", "alice", "buy", "100", "3")
            self.assertEqual(svc.log.last_seq, seq_before)
            self.assertEqual(svc.settlement.balance("alice", "USD").available, q("5000"))

    def test_disconnect_session_includes_stop_orders(self):
        with tempfile.TemporaryDirectory() as d:
            svc = ExchangeService(d)
            svc.deposit("alice", "USD", "5000")
            svc.place_order("o_lim", "alice", "buy", "90", "1", session_id="s1")
            svc.place_order("o_stop", "alice", "buy", "105", "1", order_type="stop_limit", stop_price="100", session_id="s1")
            svc.place_order("o_keep", "alice", "buy", "80", "1", session_id="s2")
            cancelled = svc.disconnect_session("s1")
            self.assertEqual(cancelled, ["o_lim", "o_stop"])
            self.assertEqual(svc.book.stop_orders, [])
            self.assertEqual(svc.settlement.balance("alice", "USD").reserved, q("80.1600"))
""",
    },
]
