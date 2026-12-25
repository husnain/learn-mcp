/**
 * OrderForm widget — renders an order-placement form linked to get_order_form_context.
 *
 * Data flow (read):
 *   get_order_form_context returns JSON in content[0].text  →  ontoolresult populates form.
 *
 * Data flow (write) — the key pattern this widget demonstrates:
 *   submit  →  app.callServerTool("create_order", {...})
 *           →  host proxies to MCP server  →  create_order handler (database write)
 *           →  result back to widget
 *   The order is created without going through Claude's reasoning chain.
 *   After success, app.updateModelContext tells Claude about the new order silently.
 *
 * Theming: class .dark toggled on <html> so CSS custom props drive all colours.
 */

import { createRoot } from "react-dom/client";
import { useState, useEffect, useCallback } from "react";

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
  ontoolresult:         ((ev: ToolResultEvent)  => void) | null;
  onhostcontextchanged: ((ctx: HostCtx)         => void) | null;
  connect():            Promise<void>;
  getHostContext():     HostCtx | null;
  callServerTool(args: { name: string; arguments: Record<string, unknown> }): Promise<ToolCallResult>;
  updateModelContext?(params: { content?: Array<{ type: string; text: string }> }): Promise<void>;
}

interface ToolResultEvent {
  content:            Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
interface ToolCallResult {
  content:            Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?:           boolean;
}
interface HostCtx {
  theme?: { colorScheme?: string };
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

interface Product {
  id: string; sku: string; name: string;
  unit_price: string; stock_qty: number; category: string;
}
interface Customer { id: string; name: string }
interface FormContext { products: Product[]; customers: Customer[] }
interface LineItem { sku: string; qty: number }

interface CreatedItem {
  sku: string; name: string; quantity: number;
  unit_price: string; line_total: string;
}
interface CreatedOrder {
  id: string; customer_name: string; status: string;
  placed_at: string; items: CreatedItem[]; total: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseFormContext(ev: ToolResultEvent): FormContext | null {
  const raw = ev.structuredContent ?? (() => {
    try { return JSON.parse(ev.content[0]?.text ?? "null"); } catch { return null; }
  })();
  if (raw && typeof raw === "object" && "products" in raw) return raw as FormContext;
  return null;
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

function fmtDate(iso: string) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: "short", day: "numeric", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso.slice(0, 16).replace("T", " "); }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

function OrderForm() {
  const [ctx,      setCtx]      = useState<FormContext | null>(null);
  const [app,      setApp]      = useState<AppInstance | null>(null);
  const [customer, setCustomer] = useState("");
  const [items,    setItems]    = useState<LineItem[]>([{ sku: "", qty: 1 }]);
  const [loading,  setLoading]  = useState(false);
  const [order,    setOrder]    = useState<CreatedOrder | null>(null);
  const [error,    setError]    = useState<string | null>(null);

  useEffect(() => {
    const a = new globalThis.ExtApps.App({ name: "OrderForm", version: "1.0" }, {});

    // Handlers set BEFORE connect() — avoids missing one-shot notifications.
    a.ontoolresult = (ev) => {
      const d = parseFormContext(ev);
      if (!d) return;
      setCtx(d);
      if (d.products.length > 0) setItems([{ sku: d.products[0].sku, qty: 1 }]);
      if (d.customers.length > 0) setCustomer(d.customers[0].name);
      // Reset any previous result when new context arrives.
      setOrder(null);
      setError(null);
    };

    a.onhostcontextchanged = (hctx) => {
      applyTheme(hctx.theme?.colorScheme);
    };

    a.connect().then(() => {
      applyTheme(a.getHostContext()?.theme?.colorScheme);
      setApp(a);
    });
  }, []);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!app || !ctx) return;

    const validItems = items.filter((i) => i.sku && i.qty > 0);
    if (!customer || validItems.length === 0) return;

    setLoading(true);
    setError(null);

    try {
      // ── Core pattern: call the server tool directly from the widget ──────────
      // Route: widget  →  host (callServerTool)  →  MCP server  →  create_order
      // The database write happens in the same MCP handler that serves any other
      // client. No Claude reasoning step in between — the widget owns this action.
      const res = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_name: customer,
          items: validItems.map((i) => ({ sku: i.sku, quantity: i.qty })),
        },
      });

      if (res.isError) {
        setError(res.content[0]?.text ?? "Order creation failed.");
        return;
      }

      // Prefer structuredContent (typed, no re-parsing); fall back to text.
      const created: CreatedOrder =
        (res.structuredContent as CreatedOrder | undefined) ??
        JSON.parse(res.content[0].text) as CreatedOrder;

      setOrder(created);

      // Update Claude's context silently so follow-up questions work.
      // Not all hosts support this — ignore failures.
      const summary =
        `Order ${created.id} placed for ${created.customer_name}. ` +
        created.items.map((i) => `${i.quantity}× ${i.name}`).join(", ") + `. ` +
        `Total: $${created.total}. Status: ${created.status}.`;
      app.updateModelContext?.({ content: [{ type: "text", text: summary }] })
        .catch(() => {/* host may not support it */});

    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [app, ctx, customer, items]);

  function resetForm() {
    setOrder(null);
    setError(null);
    if (ctx) {
      setItems([{ sku: ctx.products[0]?.sku ?? "", qty: 1 }]);
      setCustomer(ctx.customers[0]?.name ?? "");
    }
  }

  // ── Loading state ──────────────────────────────────────────────────────────
  if (!ctx) {
    return <p style={{ padding: 24, color: "var(--muted)" }}>Loading form…</p>;
  }

  // ── Success state — confirmed order ───────────────────────────────────────
  if (order) {
    return (
      <>
        <div className="success-panel">
          <div className="order-title">Order confirmed</div>
          <div className="order-meta">
            #{order.id.slice(0, 8)} · {order.customer_name} · {fmtDate(order.placed_at)}
          </div>
          <ul className="order-items">
            {order.items.map((it, i) => (
              <li key={i}>
                {it.quantity}× {it.name}
                <span className="muted"> · ${it.line_total}</span>
              </li>
            ))}
          </ul>
          <div className="order-total">Total: ${order.total}</div>
        </div>
        <button className="again-btn" onClick={resetForm}>Place another order</button>
      </>
    );
  }

  // ── Form ──────────────────────────────────────────────────────────────────
  return (
    <>
      <div className="title">New order</div>

      {error && <div className="error-panel">{error}</div>}

      <form onSubmit={handleSubmit}>
        <div className="field">
          <label className="field-label">Customer</label>
          <select
            className="input"
            value={customer}
            onChange={(e) => setCustomer(e.target.value)}
            required
          >
            <option value="">— select —</option>
            {ctx.customers.map((c) => (
              <option key={c.id} value={c.name}>{c.name}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <div className="items-hdr">
            <span className="field-label" style={{ margin: 0 }}>Items</span>
            <button
              type="button"
              className="add-btn"
              onClick={() => setItems((prev) => [...prev, { sku: ctx.products[0]?.sku ?? "", qty: 1 }])}
            >
              + Add item
            </button>
          </div>
          {items.map((item, idx) => (
            <div key={idx} className="item-row">
              <select
                value={item.sku}
                onChange={(e) =>
                  setItems((prev) => prev.map((it, i) => i === idx ? { ...it, sku: e.target.value } : it))
                }
                required
              >
                <option value="">— product —</option>
                {ctx.products.map((p) => (
                  <option key={p.sku} value={p.sku}>{p.name} (${p.unit_price})</option>
                ))}
              </select>
              <input
                type="number"
                className="input item-qty"
                min={1}
                max={9999}
                value={item.qty}
                onChange={(e) =>
                  setItems((prev) =>
                    prev.map((it, i) => i === idx ? { ...it, qty: parseInt(e.target.value) || 1 } : it)
                  )
                }
                required
              />
              {items.length > 1 && (
                <button
                  type="button"
                  className="rm-btn"
                  onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                >
                  ×
                </button>
              )}
            </div>
          ))}
        </div>

        <button type="submit" className="submit-btn" disabled={loading}>
          {loading ? "Placing order…" : "Place order"}
        </button>
      </form>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
