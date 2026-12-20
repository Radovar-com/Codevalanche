# Top 5 Customers by Revenue per Month

This assumes two tables, `orders(order_id, customer_id, order_date, amount)` and `customers(customer_id, customer_name)`. The syntax is PostgreSQL.

```sql
WITH monthly_revenue AS (
    SELECT
        o.customer_id,
        DATE_TRUNC('month', o.order_date) AS revenue_month,
        SUM(o.amount)                     AS total_revenue
    FROM orders o
    GROUP BY o.customer_id, DATE_TRUNC('month', o.order_date)
),
ranked AS (
    SELECT
        mr.customer_id,
        mr.revenue_month,
        mr.total_revenue,
        RANK() OVER (
            PARTITION BY mr.revenue_month
            ORDER BY mr.total_revenue DESC
        ) AS revenue_rank
    FROM monthly_revenue mr
)
SELECT
    TO_CHAR(r.revenue_month, 'YYYY-MM') AS month,
    r.revenue_rank,
    c.customer_name,
    r.total_revenue
FROM ranked r
JOIN customers c ON c.customer_id = r.customer_id
WHERE r.revenue_rank <= 5
ORDER BY r.revenue_month, r.revenue_rank;
```

## Sample Result

| month   | revenue_rank | customer_name     | total_revenue |
|---------|-------------:|-------------------|--------------:|
| 2026-08 | 1            | Acme Corp         | 48,250.00     |
| 2026-08 | 2            | Globex Ltd        | 41,900.00     |
| 2026-08 | 3            | Initech           | 35,120.50     |
| 2026-08 | 4            | Umbrella Inc      | 29,780.00     |
| 2026-08 | 5            | Stark Industries  | 27,400.00     |
| 2026-09 | 1            | Globex Ltd        | 52,310.00     |
| 2026-09 | 2            | Wayne Enterprises | 44,005.75     |
| 2026-09 | 3            | Acme Corp         | 39,880.00     |
| 2026-09 | 4            | Initech           | 31,250.00     |
| 2026-09 | 4            | Hooli             | 31,250.00     |

The tie at rank 4 in September is deliberate. It shows how `RANK()` treats equal revenue.

## Line-by-Line Explanation

1. **`WITH monthly_revenue AS (`** starts a Common Table Expression (CTE) that totals revenue per customer per month.
2. **`o.customer_id,`** selects the customer we are totaling for.
3. **`DATE_TRUNC('month', o.order_date) AS revenue_month,`** sets every order date to the first day of its month, so all orders in one month fall into the same bucket.
4. **`SUM(o.amount) AS total_revenue`** adds up the order amounts in each bucket.
5. **`FROM orders o`** reads from the `orders` table, using the alias `o`.
6. **`GROUP BY o.customer_id, DATE_TRUNC('month', o.order_date)`** creates one row per customer per month.
7. **`ranked AS (`** starts a second CTE that ranks the monthly totals.
8. **`mr.customer_id, mr.revenue_month, mr.total_revenue,`** passes the aggregated columns through unchanged.
9. **`RANK() OVER (`** opens the window function. It assigns a rank to each row without collapsing any rows.
10. **`PARTITION BY mr.revenue_month`** restarts the ranking for each month, so every month has its own rank 1.
11. **`ORDER BY mr.total_revenue DESC`** gives rank 1 to the highest revenue within each month.
12. **`) AS revenue_rank`** names the computed rank column.
13. **`FROM monthly_revenue mr`** ranks the rows produced by the first CTE.
14. **`TO_CHAR(r.revenue_month, 'YYYY-MM') AS month,`** formats the month as a readable label.
15. **`r.revenue_rank, c.customer_name, r.total_revenue`** are the output columns.
16. **`FROM ranked r JOIN customers c ON c.customer_id = r.customer_id`** looks up each customer's name.
17. **`WHERE r.revenue_rank <= 5`** keeps only the top 5 per month. This filter must sit in the outer query because SQL does not allow window functions in a `WHERE` clause at the same level where they are computed.
18. **`ORDER BY r.revenue_month, r.revenue_rank;`** sorts the output by month in order, then by rank within each month.

**Choosing the ranking function:**
- `RANK()` gives tied customers the same rank, so a month can return more than 5 rows.
- `ROW_NUMBER()` returns exactly 5 rows per month and breaks ties arbitrarily. You can add a tiebreaker such as `, mr.customer_id` to the `ORDER BY` to make it deterministic.
- `DENSE_RANK()` also gives ties the same rank, but it leaves no gaps in the numbering.

**Other databases:**
- In MySQL, replace `DATE_TRUNC` with `DATE_FORMAT(order_date, '%Y-%m-01')`.
- In SQL Server, replace it with `DATEFROMPARTS(YEAR(order_date), MONTH(order_date), 1)`.
