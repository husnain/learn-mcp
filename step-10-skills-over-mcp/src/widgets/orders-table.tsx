/**
 * OrdersTable widget — renders the result of list_orders as an interactive table.
 *
 * Data flow:
 *   list_orders returns JSON in content[0].text  →  ontoolresult parses it  →  React renders.
 *   "Load more" calls list_orders again via callServerTool (server-side pagination,
 *   not a second full tool invocation in Claude's context).
 *
 * Theming: class .dark toggled on <html> so CSS custom props drive all colours.
 * Payload: each page is capped at 20 rows; additional pages are fetched on demand.
 */

import { createRoot } from "react-dom/client";
import { useState, useEffect, useCallback } from "react";

// ---------------------------------------------------------------------------
// Host bridge types (resolved at runtime from the inlined ext-apps bundle)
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
  sendMessage(msg: { role: string; content: Array<{ type: string; text: string }> }): void;
  callServerTool(args: { name: string; arguments: Record<string, unknown> }): Promise<ToolCallResult>;
}

interface ToolResultEvent {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
interface HostCtx {
  theme?: { colorScheme?: string };
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

interface OrderRow {
  id:            string;
  customer_name: string;
  status:        string;
  line_count:    number;
  total:         string;
  created_at:    string;
}
interface OrdersPage {
  orders:      OrderRow[];
  has_more:    boolean;
  next_cursor: string | null;
  total:       number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Parse JSON safely; returns null on failure. */
function parseResult(ev: ToolResultEvent): OrdersPage | null {
  // Prefer structuredContent (forwarded by some hosts); fall back to content text.
  const raw = ev.structuredContent ?? (() => {
    try { return JSON.parse(ev.content[0]?.text ?? "null"); } catch { return null; }
  })();
  if (raw && typeof raw === "object" && "orders" in raw) return raw as OrdersPage;
  return null;
}

function fmt(dateStr: string) {
  try {
    return new Date(dateStr).toLocaleDateString(undefined, {
      month: "short", day: "numeric", year: "numeric",
    });
  } catch {
    return dateStr.slice(0, 10);
  }
}

/** Apply theme to <html> so CSS custom props take effect without React re-renders. */
function applyTheme(colorScheme: string | undefined) {
  const dark = colorScheme === "dark";
  document.documentElement.classList.toggle("dark", dark);
  // applyDocumentTheme also sets data-theme + colorScheme; use it if available.
  if (typeof globalThis.ExtApps?.applyDocumentTheme === "function") {
    globalThis.ExtApps.applyDocumentTheme(dark ? "dark" : "light");
  } else {
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

function OrdersTable() {
  const [page, setPage]           = useState<OrdersPage | null>(null);
  const [extra, setExtra]         = useState<OrderRow[]>([]);
  const [cursor, setCursor]       = useState<string | null>(null);
  const [loading, setLoading]     = useState(false);
  const [app, setApp]             = useState<AppInstance | null>(null);

  useEffect(() => {
    const a = new globalThis.ExtApps.App({ name: "OrdersTable", version: "1.0" }, {});

    // Register handlers BEFORE connect() — the skill warns handlers set after
    // connect() may miss one-shot notifications already fired by the host.
    a.ontoolresult = (ev) => {
      const data = parseResult(ev);
      if (!data) return;
      setPage(data);
      setExtra([]);
      setCursor(data.next_cursor);
    };

    a.onhostcontextchanged = (ctx) => {
      applyTheme(ctx.theme?.colorScheme);
    };

    a.connect().then(() => {
      applyTheme(a.getHostContext()?.theme?.colorScheme);
      setApp(a);
    });
  }, []);

  const loadMore = useCallback(async () => {
    if (!app || !cursor) return;
    setLoading(true);
    try {
      const res = await app.callServerTool({ name: "list_orders", arguments: { cursor, limit: 20 } });
      // callServerTool returns structuredContent directly when the server provides it
      const data: OrdersPage | null =
        (res.structuredContent as OrdersPage | undefined) ??
        (() => { try { return JSON.parse(res.content[0]?.text ?? "null") as OrdersPage; } catch { return null; } })();
      if (!data) return;
      setExtra((prev) => [...prev, ...data.orders]);
      setCursor(data.next_cursor);
    } finally {
      setLoading(false);
    }
  }, [app, cursor]);

  if (!page) {
    return <p style={{ padding: 24, color: "var(--muted)" }}>Waiting for order data…</p>;
  }

  const rows = [...page.orders, ...extra];

  return (
    <>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 8 }}>
        <strong style={{ fontSize: 15 }}>Orders</strong>
        <span className="muted">
          {rows.length} shown{page.has_more || cursor ? " · more available" : ""}
        </span>
      </div>

      <div className="tbl-wrap">
        <table>
          <thead>
            <tr>
              <th>Customer</th>
              <th>Status</th>
              <th className="tc">Items</th>
              <th>Total</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.id}>
                <td className="truncate" title={o.customer_name}>{o.customer_name}</td>
                <td>
                  <span className={`badge badge-${o.status}`}>{o.status}</span>
                </td>
                <td className="tc">{o.line_count}</td>
                <td className="num">${o.total}</td>
                <td className="muted">{fmt(o.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {cursor && (
        <button className="load-more" onClick={loadMore} disabled={loading}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
