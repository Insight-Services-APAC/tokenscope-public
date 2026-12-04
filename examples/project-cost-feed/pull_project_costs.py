#!/usr/bin/env python3
"""Pull AI cost per project per day from a TokenScope project cost feed.

Standard library only. Reads two environment variables:

  TOKENSCOPE_URL         base address of your TokenScope, e.g. https://tokenscope.example.com
  TOKENSCOPE_FEED_TOKEN  the system identity token (starts with tsk_), shown once at creation

Usage:  python3 pull_project_costs.py 2026-10-26 2026-10-29 [PROJECT-CODE]

FROM is the first UTC day, TO is the first day left out (at most 62 days later).
Prints one line per project, day and tool, then the money that sits on no project.
If your TokenScope reads AI agent run cost from Azure, it also prints one "agent run cost"
line per agent and day. That is the Azure figure: it is totalled on its own and never added
to attributed or billed. Against an instance with that source off, nothing changes.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal


def fetch(base, token, params):
    url = f"{base.rstrip('/')}/api/v1/feed/project-costs?{urllib.parse.urlencode(params)}"
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as err:
            if err.code == 429 and attempt < 2:
                wait = int(err.headers.get("Retry-After", "5"))
                print(f"rate limited, waiting {wait}s", file=sys.stderr)
                time.sleep(wait)
                continue
            detail = err.read().decode("utf-8", "replace")
            sys.exit(f"HTTP {err.code} from the feed: {detail}")
    sys.exit("the feed kept refusing with 429")


def main():
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    base = os.environ.get("TOKENSCOPE_URL")
    token = os.environ.get("TOKENSCOPE_FEED_TOKEN")
    if not base or not token:
        sys.exit("Set TOKENSCOPE_URL and TOKENSCOPE_FEED_TOKEN first.")

    params = {"from": sys.argv[1], "to": sys.argv[2], "limit": 200}
    if len(sys.argv) == 4:
        params["project"] = sys.argv[3]

    not_on_a_project = None
    attributed_total = Decimal(0)
    billed_total = Decimal(0)
    agent_total = Decimal(0)
    agent_incomplete = {}
    settled = None
    incomplete = {}
    while True:
        page = fetch(base, token, params)
        settled = page["settled_through"]
        # Only the first page carries "not on a project"; keep it from there.
        if page.get("not_on_a_project") is not None:
            not_on_a_project = page["not_on_a_project"]
        for project in page["projects"]:
            # Set when Microsoft 365 credits in the window have no price yet: the attributed dollars are a lower bound.
            note = project.get("dollars_incomplete")
            if note:
                incomplete[project["code"]] = note
            mark = " (dollars incomplete)" if note else ""
            for day in project["days"]:
                for row in day["attributed"]:
                    kind = row["kind_of_work"] or "(none given)"
                    attributed_total += Decimal(row["cost_usd"])
                    print(f'{project["code"]} {day["day"]} attributed {row["tool"]} / {kind}: {row["cost_usd"]}{mark}')
                for row in day["billed"]:
                    billed_total += Decimal(row["cost_usd"])
                    print(f'{project["code"]} {day["day"]} billed {row["tool"]}: {row["cost_usd"]}')
            # Only present when the instance reads agent run cost; absent otherwise.
            agent = project.get("agent_cost")
            if agent:
                for row in agent["rows"]:
                    # A day with no US dollar figure has cost_usd null: it is incomplete, not zero.
                    if row["cost_usd"] is None:
                        print(f'{project["code"]} {row["day"]} agent run cost {row["agent"]} ({row["foundry_resource"]}): incomplete, no US dollar figure')
                        continue
                    agent_total += Decimal(row["cost_usd"])
                    print(f'{project["code"]} {row["day"]} agent run cost {row["agent"]} ({row["foundry_resource"]}): {row["cost_usd"]}')
                cov = project.get("agent_cost_coverage")
                if cov and cov["still_filling_days"]:
                    print(f'{project["code"]}: agent run cost for {", ".join(cov["still_filling_days"])} may still change (delivered through {cov["delivered_through"]})', file=sys.stderr)
                if agent["incomplete"]:
                    agent_incomplete[project["code"]] = ", ".join(i["reason"] for i in agent["incomplete"])
        if not page["next_after"]:
            break
        params["after"] = page["next_after"]

    # Attributed and billed answer different questions. Never add them together.
    if incomplete:
        print(f"WARNING: attributed dollars are a lower bound for {len(incomplete)} project(s) with unpriced Microsoft 365 credits: "
              + "; ".join(f"{code} ({note})" for code, note in sorted(incomplete.items())), file=sys.stderr)
    print(f"attributed on projects: {attributed_total}" + (" (at least: some projects incomplete)" if incomplete else ""))
    print(f"billed on projects:     {billed_total}")
    if agent_total or agent_incomplete:
        # The Azure figure, a third thing: not part of either total above.
        print(f"agent run cost (Azure, separate): {agent_total}" + (" (at least: some projects incomplete)" if agent_incomplete else ""))
        for code, reasons in sorted(agent_incomplete.items()):
            print(f"  {code}: agent run cost incomplete ({reasons})", file=sys.stderr)
    if not_on_a_project is not None:
        print(f'billed, not on a project: {not_on_a_project["billed_usd"]} '
              f'(partial GitHub months left out: {", ".join(not_on_a_project["github_partial_months"]) or "none"})')
    print(f"settled through: {json.dumps(settled)}")


if __name__ == "__main__":
    main()
