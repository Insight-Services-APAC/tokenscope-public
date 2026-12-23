-- 0271: v_bill_line, the one bill view the code reads (issue 1276 step 1).
-- One line per actual_spend row (a person's day and product) and per pooled or allocated sum (unit, month and product). It reproduces v_finance_bill_showback (held = 'person'),
-- v_finance_bill_chargeback (held = 'person' AND in_charged), v_finance_copilot_pool_chargeback (held = 'pool' AND
-- in_charged) and v_finance_bill_totals_month (in_billed). Those four stay until the next release, because the running
-- version still reads them during a deploy. Runs once: 0275 adds a column to the view, and after that this file fails on its own.
--
-- in_billed: part of what the provider billed. in_charged: part of what is charged to Business Units; the two differ
-- only where a pooled Copilot overage has a persisted allocation. chargeable: in_charged and of a class that may be charged.
-- The person arm is not grouped and joins teammate LEFT, so a read of the billed basis touches actual_spend alone, as the
-- totals view did: the same rows under RLS, and no slower. A charged line needs a teammate row the reader can see.
-- The product literals are the four old views' own: GITHUB_FIREWALL_EXCLUSIONS without 'copilot-app', which nothing writes to
-- actual_spend. tests/integration/billed/bill-line-view.test.ts holds them equal.

CREATE OR REPLACE VIEW v_bill_line WITH (security_invoker = true) AS
SELECT CASE WHEN a.tool IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli')
            THEN 'github' ELSE 'anthropic' END AS provider,
       a.tool AS product,
       'person'::text AS held,
       a.teammate_id,
       c.cost_owning_unit_id,
       t.region_id,
       a.date AS period_date,
       'day'::text AS grain,
       a.cost_usd::numeric AS amount_usd,
       (a.input_tokens + a.output_tokens)::numeric AS tokens,
       NULL::numeric AS seats,
       'metered'::text AS cost_class,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli')) AS in_billed,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli') AND t.id IS NOT NULL) AS in_charged,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli') AND t.id IS NOT NULL) AS chargeable,
       TRUE AS complete
  FROM actual_spend a
  LEFT JOIN teammate t ON t.id = a.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
UNION ALL
SELECT 'github', l.product, 'pool', NULL::uuid, b.cost_owning_unit_id, ou.region_id, b.month, 'month',
       SUM(l.amount_usd), NULL::numeric, SUM(l.seats), l.cost_class,
       TRUE, l.in_charged, l.in_charged AND l.cost_class <> 'unclassified',
       NOT bool_or(b.license_net_usd IS NULL AND COALESCE(b.usage_gross_usd, 0) > 0)
  FROM copilot_pool_bill b
  LEFT JOIN (SELECT DISTINCT provider_enterprise_id, month FROM copilot_overage_allocation) al
    ON al.provider_enterprise_id = b.provider_enterprise_id AND al.month = b.month
  CROSS JOIN LATERAL (VALUES
    ('copilot-license'::text, 'seat'::text, COALESCE(b.license_net_usd, 0), b.seats, TRUE),
    ('copilot-usage'::text, 'metered'::text, COALESCE(b.overage_net_usd, 0), NULL::numeric,
      al.month IS NULL),
    ('copilot-unclassified'::text, 'unclassified'::text, COALESCE(b.unclassified_net_usd, 0), NULL::numeric, TRUE)
  ) AS l(product, cost_class, amount_usd, seats, in_charged)
  LEFT JOIN org_unit ou ON ou.id = b.cost_owning_unit_id
 GROUP BY b.cost_owning_unit_id, ou.region_id, b.month, l.product, l.cost_class, l.in_charged
UNION ALL
SELECT 'github', 'copilot-usage', 'pool', NULL::uuid, coa.cost_owning_unit_id, ou.region_id, coa.month, 'month',
       SUM(coa.allocated_usd), NULL::numeric, NULL::numeric, 'metered',
       FALSE, TRUE, TRUE,
       NOT bool_or(u.provider_enterprise_id IS NOT NULL)
  FROM copilot_overage_allocation coa
  LEFT JOIN (SELECT DISTINCT provider_enterprise_id, month FROM copilot_pool_bill
              WHERE license_net_usd IS NULL AND COALESCE(usage_gross_usd, 0) > 0) u
    ON u.provider_enterprise_id = coa.provider_enterprise_id AND u.month = coa.month
  LEFT JOIN org_unit ou ON ou.id = coa.cost_owning_unit_id
 GROUP BY coa.cost_owning_unit_id, ou.region_id, coa.month;

COMMENT ON VIEW v_bill_line IS
  'Bill lines by provider, product, person or pool, and period: the only bill view the application reads, through server/usage/spend (spendBilled). Never add it to a usage view.';
