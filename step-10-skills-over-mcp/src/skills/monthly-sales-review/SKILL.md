---
name: monthly-sales-review
description: >
  Prepare Stockroom's monthly sales review: pull the right data, choose the
  right widgets, and write a short narrative with recommendations. Use this
  skill when the user asks for a monthly review, a sales recap, or a
  "how did we do last month?" summary.
---

# Monthly sales review

Follow these steps in order. Do not skip a step.

## 1. Pull the overview

Call `get_sales_summary` with no arguments. This returns confirmed and shipped
order totals and a compact top-5 product breakdown. Read the numbers before
calling anything else.

## 2. Pull the monthly trend

Call `get_sales_summary` with `group_by: "month"` and `limit: 6`. This gives
the last six months of revenue and order counts. The sales-chart widget renders
automatically; mention to the user that the chart is available if they can see
widgets.

## 3. Pull the product breakdown

Call `get_sales_summary` with `group_by: "product"` and `limit: 10`. This
ranks the top ten products by revenue. Use this to identify the strongest and
weakest performers.

## 4. Pull the customer breakdown

Call `get_sales_summary` with `group_by: "customer"` and `limit: 10`. This
ranks the top ten customers by total spend.

## 5. Spot-check recent orders (optional but recommended)

Call `list_orders` with `limit: 20` and no other filters. Scan for any
cancelled orders or unusual patterns. The orders-table widget renders
automatically; note it for the user if widgets are available.

## 6. Write the narrative summary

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

## Important rules

- All revenue figures come from the tool results. Never invent or estimate numbers.
- Totals are for **confirmed and shipped** orders only; `get_sales_summary`
  already applies this filter, so do not adjust the numbers.
- If the data covers fewer than two months, skip the trend sentence and say so.
- Keep the whole summary under 400 words.
