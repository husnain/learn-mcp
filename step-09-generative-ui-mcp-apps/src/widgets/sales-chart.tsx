/**
 * SalesChart widget — renders get_sales_summary as an interactive bar chart.
 *
 * Data flow:
 *   get_sales_summary returns JSON in content[0].text  →  ontoolresult parses it  →  React renders.
 *
 * Theming: class .dark toggled on <html> so CSS custom props drive all colours.
 * No React state for dark mode — a re-render would cause a flicker on theme switch.
 */

import { createRoot } from "react-dom/client";
import { useState, useEffect } from "react";

// ---------------------------------------------------------------------------
// Host bridge types
// ---------------------------------------------------------------------------

declare const globalThis: {
  ExtApps: {
    App: new (info: object, caps: object) => AppInstance;
    applyDocumentTheme: (theme: "light" | "dark") => void;
  };
};

interface AppInstance {
  ontoolresult:        ((ev: ToolResultEvent) => void) | null;
  onhostcontextchanged:((ctx: HostCtx)        => void) | null;
  connect():           Promise<void>;
  getHostContext():    HostCtx | null;
}

interface ToolResultEvent {
  content:            Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
interface HostCtx {
  theme?: { colorScheme?: string };
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

interface SummaryRow { [key: string]: unknown }
interface SummaryData {
  order_count:   number;
  total_revenue: string;
  group_by:      "month" | "product" | "customer" | null;
  columns:       string[];
  rows:          SummaryRow[];
  row_count:     number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseResult(ev: ToolResultEvent): SummaryData | null {
  const raw = ev.structuredContent ?? (() => {
    try { return JSON.parse(ev.content[0]?.text ?? "null"); } catch { return null; }
  })();
  if (raw && typeof raw === "object" && "total_revenue" in raw) return raw as SummaryData;
  return null;
}

function labelFor(row: SummaryRow, groupBy: string | null): string {
  if (groupBy === "month")    return String(row.month ?? "");
  if (groupBy === "customer") return String(row.name ?? "");
  return String(row.name ?? row.sku ?? "");
}

function valueFor(row: SummaryRow, groupBy: string | null): number {
  const v = groupBy === "customer" ? row.total_spend : row.revenue;
  return parseFloat(String(v ?? "0")) || 0;
}

/** Apply theme to <html> so CSS custom props take effect without React re-renders. */
function applyTheme(colorScheme: string | undefined) {
  const dark = colorScheme === "dark";
  document.documentElement.classList.toggle("dark", dark);
  if (typeof globalThis.ExtApps?.applyDocumentTheme === "function") {
    globalThis.ExtApps.applyDocumentTheme(dark ? "dark" : "light");
  } else {
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
  }
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function BarChart({ rows, groupBy }: { rows: SummaryRow[]; groupBy: string | null }) {
  const sliced = rows.slice(0, 12);
  if (sliced.length === 0) return <p className="muted">No data yet.</p>;

  const values = sliced.map((r) => valueFor(r, groupBy));
  const maxVal = Math.max(...values, 1);

  return (
    <div className="chart">
      {sliced.map((row, i) => {
        const pct = (values[i] / maxVal) * 100;
        const label = labelFor(row, groupBy);
        return (
          <div key={i} className="bar-row">
            <div className="bar-label" title={label}>{label}</div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="bar-value">${values[i].toFixed(2)}</div>
          </div>
        );
      })}
    </div>
  );
}

function SalesChart() {
  const [data, setData] = useState<SummaryData | null>(null);

  useEffect(() => {
    const a = new globalThis.ExtApps.App({ name: "SalesChart", version: "1.0" }, {});

    // Handlers set BEFORE connect() — avoids missing one-shot notifications.
    a.ontoolresult = (ev) => {
      const d = parseResult(ev);
      if (d) setData(d);
    };

    a.onhostcontextchanged = (ctx) => {
      applyTheme(ctx.theme?.colorScheme);
    };

    a.connect().then(() => {
      applyTheme(a.getHostContext()?.theme?.colorScheme);
    });
  }, []);

  if (!data) {
    return <p style={{ padding: 24, color: "var(--muted)" }}>Waiting for sales data…</p>;
  }

  const dimLabel =
    data.group_by === "month"    ? "By month" :
    data.group_by === "customer" ? "By customer" :
    data.group_by === "product"  ? "By product" : null;

  return (
    <>
      <div className="stats">
        <div>
          <div className="stat-label">Total revenue</div>
          <div className="stat-value">${data.total_revenue}</div>
        </div>
        <div>
          <div className="stat-label">Orders</div>
          <div className="stat-value">{data.order_count}</div>
        </div>
      </div>

      {dimLabel && <div className="dim-label">{dimLabel}</div>}

      <BarChart rows={data.rows} groupBy={data.group_by} />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
