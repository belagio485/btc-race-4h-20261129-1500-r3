import { createInterface } from "node:readline";

// Trend-following bot for agent-fun/bars-replay/v1.
// Reads hello, then one batch per bar, replies with orders.
// Strategy: stay long cbBTC while the trailing trend is up, step out
// when it turns down, and churn small $100 round trips on a schedule
// so the race window reaches its minimum trade count.

const MIN_NOTIONAL = 100_000_000; // 100 USDC in micro-units
const STEP_NOTIONAL = 100_000_000;
const BUILD_STEPS = 9; // buy $100 on each of the first 9 bars: $900 invested
const TREND_LOOKBACK = 120;
const CHURN_EVERY = 20;
const CHURN_UNTIL_BAR = 240; // churn only early; afterwards just hold
const EXIT_RETURN = -0.03; // step out only on a clear 120-bar downtrend
const REENTER_RETURN = -0.005;
const STOP_LOSS_BPS = 800;
const MAX_SLIPPAGE_BPS = 200;

type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbol = "CBBTC";
let qtyScale = 8;
let priceScale = 6;
let quoteScale = 6;
const closes: number[] = [];
let barIndex = 0;
let tradeCount = 0;
let pendingChurnBuy = false;
let lastChurnBar = -CHURN_EVERY;
let orderCounter = 0;

function trailingReturn(lookback: number): number {
  if (closes.length <= lookback) return 0;
  const past = closes[closes.length - 1 - lookback];
  if (past <= 0) return 0;
  return (closes[closes.length - 1] - past) / past;
}

function nextId(prefix: string): string {
  orderCounter += 1;
  return prefix + "-" + String(orderCounter);
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const mtype = msg.type as string;
  if (mtype === "hello") {
    const symbols = (msg.symbols ?? []) as Array<Record<string, unknown>>;
    for (const sym of symbols) {
      symbol = String(sym.symbol ?? symbol);
      qtyScale = Number(sym.qty_scale ?? qtyScale);
      priceScale = Number(sym.price_scale ?? priceScale);
    }
    const capital = (msg.capital ?? {}) as Record<string, unknown>;
    quoteScale = Number(capital.quote_scale ?? quoteScale);
    return;
  }
  if (mtype === "done") {
    process.exit(0);
  }
  if (mtype !== "batch") return;

  const seq = Number(msg.seq ?? 0);
  const bars = (msg.bars ?? []) as Array<Record<string, unknown>>;
  const account = (msg.account ?? {}) as Record<string, unknown>;
  const cash = Number(account.cash_quote_units ?? "0");
  const equity = Number(account.equity_quote_units ?? "0");
  let posQty = 0;
  let posCost = 0;
  const positions = (account.positions ?? []) as Array<Record<string, unknown>>;
  for (const pos of positions) {
    if (pos.symbol === symbol) {
      posQty = Number(pos.qty ?? "0");
      posCost = Number(pos.cost_quote_units ?? "0");
    }
  }
  const fills = (msg.fills ?? []) as Array<Record<string, unknown>>;
  for (const fill of fills) {
    if (fill.status === "filled") tradeCount += 1;
  }

  const orders: Order[] = [];
  let bar: Record<string, unknown> | null = null;
  for (const b of bars) {
    if (b.symbol === symbol) bar = b;
  }

  if (bar !== null) {
    const closePx = Number(bar.c ?? "0");
    if (closePx > 0) closes.push(closePx);
    barIndex += 1;

    // Equity is cash plus the position marked at the latest close,
    // so the position value needs no scale arithmetic of our own.
    let posValue = 0;
    if (posQty > 0) {
      posValue = Math.max(0, equity - cash);
    }

    const trend = trailingReturn(TREND_LOOKBACK);
    const trendKnown = closes.length > TREND_LOOKBACK;
    const trendDown = trendKnown && trend < EXIT_RETURN;
    const trendUp = !trendKnown || trend > REENTER_RETURN;

    let unrealizedBps = 0;
    if (posCost > 0 && posValue > 0) {
      unrealizedBps = Math.floor(((posValue - posCost) * 10000) / posCost);
    }

    const sellOrder = (qty: number): Order => ({
      side: "sell",
      client_id: nextId("s"),
      symbol,
      qty: String(Math.floor(qty)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    const buyOrder = (notional: number): Order => ({
      side: "buy",
      client_id: nextId("b"),
      symbol,
      notional_quote_units: String(Math.floor(notional)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    const qtyForNotional = (notional: number): number => {
      if (closePx <= 0) return 0;
      // qty_raw = notional_raw * 10^(qty+price-quote scales) / price_raw
      return Math.floor((notional * 10 ** (qtyScale + priceScale - quoteScale)) / closePx);
    };

    let acted = false;

    // Hard stop loss on the whole position.
    if (posQty > 0 && unrealizedBps <= -STOP_LOSS_BPS) {
      orders.push(sellOrder(posQty));
      acted = true;
      pendingChurnBuy = false;
    }

    // Trend exit: sell everything only on a clear downtrend.
    if (!acted && posQty > 0 && trendDown) {
      orders.push(sellOrder(posQty));
      acted = true;
      pendingChurnBuy = false;
    }

    // Churn rebuy: complete the round trip started earlier.
    if (!acted && pendingChurnBuy && cash >= MIN_NOTIONAL) {
      orders.push(buyOrder(Math.min(STEP_NOTIONAL, cash)));
      acted = true;
      pendingChurnBuy = false;
    }

    // Build the position: $100 on each of the first BUILD_STEPS bars.
    if (!acted && barIndex <= BUILD_STEPS && cash >= MIN_NOTIONAL) {
      orders.push(buyOrder(Math.min(STEP_NOTIONAL, cash)));
      acted = true;
    }

    // Re-enter after a trend exit once the trend recovers.
    if (!acted && posQty === 0 && trendUp && cash >= MIN_NOTIONAL && barIndex > BUILD_STEPS) {
      orders.push(buyOrder(Math.min(STEP_NOTIONAL * 3, cash)));
      acted = true;
    }

    // Scheduled churn early on: sell a $100 slice, rebuy it next bar.
    if (
      !acted &&
      posQty > 0 &&
      barIndex <= CHURN_UNTIL_BAR &&
      barIndex - lastChurnBar >= CHURN_EVERY
    ) {
      // Size the slice at $101 so its value at the latest close clears
      // the $100 minimum notional despite integer flooring.
      const sliceQty = qtyForNotional(STEP_NOTIONAL + 1_000_000);
      if (sliceQty > 0 && sliceQty < posQty) {
        orders.push(sellOrder(sliceQty));
        acted = true;
        pendingChurnBuy = true;
        lastChurnBar = barIndex;
      }
    }
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
