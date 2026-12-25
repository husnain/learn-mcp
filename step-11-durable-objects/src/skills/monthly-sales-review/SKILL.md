---
name: monthly-sales-review
description: >
  Stockroom sales procedures: the monthly review, order placement, and a tool
  routing reference. Load this skill before any sales or ordering task.
---

# Stockroom sales procedures

## Monthly sales review

Follow these steps in order. Do not skip a step.

### 1. Pull the overview

Call `get_sales_summary` with no arguments. This returns confirmed and shipped
order totals and a compact top-5 product breakdown. Read the numbers before
calling anything else.

### 2. Pull the monthly trend

Call `get_sales_summary` with `group_by: "month"` and `limit: 6`. This gives
the last six months of revenue and order counts. The sales-chart widget renders
automatically; mention to the user that the chart is available if they can see
widgets.

### 3. Pull the product breakdown

Call `get_sales_summary` with `group_by: "product"` and `limit: 10`. This
ranks the top ten products by revenue. Use this to identify the strongest and
weakest performers.

### 4. Pull the customer breakdown

Call `get_sales_summary` with `group_by: "customer"` and `limit: 10`. This
ranks the top ten customers by total spend.

### 5. Spot-check recent orders (optional but recommended)

Call `list_orders` with `limit: 20` and no other filters. Scan for any
cancelled orders or unusual patterns. The orders-table widget renders
automatically; note it for the user if widgets are available.

### 6. Write the narrative summary

Write a short summary (three to five paragraphs) that covers:

- **Headline numbers** from step 1: total revenue, confirmed/shipped order count,
  and whether that is up or down from the previous month if the data shows it
- **Trend** from step 2: is the monthly revenue curve rising, flat or falling?
  Call out any outlier months by name
- **Top products** from step 3: name the top two or three products and note any
  that have dropped out of the top ten compared to the previous period
- **Top customers** from step 4: name the top two or three customers and their
  spend; flag any customer that appears unexpectedly large or small
- **Any anomalies** spotted in step 5: cancelled orders, a spike in a single day,
  an unusually small or large order

End with one or two specific, actionable recommendations — for example, restocking
a product that sells well but has low stock, following up with a customer whose
spend has dropped, or investigating a spike in cancellations.

### Important rules

- All revenue figures come from the tool results. Never invent or estimate numbers.
- Totals are for **confirmed and shipped** orders only; `get_sales_summary`
  already applies this filter, so do not adjust the numbers.
- If the data covers fewer than two months, skip the trend sentence and say so.
- Keep the whole summary under 400 words.

---

## Placing an order

Use this procedure when the user asks to place a new order.

### Which path?

**Interactive (user has not specified items yet):** Call `get_order_form_context`.
The form widget lets the user browse the catalogue and customer list, then submits
directly to `create_order` — you do not call `create_order` yourself in this
path.

**Direct (you already have the exact customer name and every SKU):** Continue
to the steps below.

### Direct path: verify SKUs and stock

Call `list_products` to confirm that every SKU exists in the catalogue and that
each requested quantity is within the product's available `stock_qty`. Resolve
any discrepancies with the user before continuing.

### Direct path: submit the order

Call `create_order`. If it returns an error, the message lists every problem
found in that call — fix all of them, then call again.

---

## Tool routing reference

| User intent | Tool |
|---|---|
| Browse or search individual orders | `list_orders` |
| Revenue totals, monthly trend, top products or customers | `get_sales_summary` |
| Place an order — user picks items interactively | `get_order_form_context` |
| Place an order — all details already known | `create_order` |
| Look up one product's full details | `get_product` |
| List the catalogue or check stock | `list_products` |
| Monthly sales review | follow the Monthly sales review section above |
