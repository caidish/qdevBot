"""Reproduce stage: clone repo into sandbox and run coding agent to reproduce an issue."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from ..store import EvolutionStore, utcnow_iso
from ..schema import StageRecord, EvolutionRun
from ..classify import classify_issue
from ..gateways.sandbox import Sandbox
from ..gateways.coding_agent import AgentTask, CodingAgentRunner, AgentRunResult


def build_repro_prompt(issue: dict, classification: str) -> str:
    """Build a prompt for the coding agent to reproduce the issue.

    Includes the issue title, body, instruction to run minimal commands,
    and a required verdict line of "REPRO: PRESENT" or "REPRO: ABSENT".
    """
    title = issue.get("title", "")
    body = issue.get("body", "")
    number = issue.get("number", "")
    url = issue.get("url", "")

    return f"""You are a software engineer tasked with reproducing a GitHub issue.

Issue #{number}: {title}
URL: {url}
Classification: {classification}

Issue body:
{body}

---

Your task:
1. Run the minimal commands needed to reproduce this issue in the current workspace.
2. Observe whether the issue is present or absent.
3. Conclude your response with EXACTLY one of these verdict lines:
   REPRO: PRESENT - <brief evidence of what you observed>
   REPRO: ABSENT - <brief explanation of why it is not reproducible>

Use only the files and tools available in this workspace. Keep commands minimal.
"""


@dataclass
class ReproduceOutput:
    ran_agent: bool
    dry_run: bool
    classification: str
    status: str           # "planned" | "issue_absent" | "issue_reproduced" | "error"
    evidence: str
    transcript_path: Optional[str]


def reproduce_issue(
    store: EvolutionStore,
    run: EvolutionRun,
    gateway,
    sandbox: Sandbox,
    runner: CodingAgentRunner,
    *,
    dry_run: bool = True,
    repo_root: Path,
    commit: Optional[str] = None,
    model: Optional[str] = None,
) -> ReproduceOutput:
    """
    dry_run=True (default): No clone, no agent. Writes stages/reproduce.json with plan.
    dry_run=False: Clone repo, run agent, parse verdict, write stage + checkpoint.

    Issue is fetched via gateway.view_issue(run.input_ref).
    Sandbox dest = store.run_dir(run.run_id) / "sandbox"
    """
    started_at = utcnow_iso()

    # Fetch issue
    issue = gateway.view_issue(run.input_ref)
    classification = classify_issue(issue)
    prompt = build_repro_prompt(issue, classification)
    dest = store.run_dir(run.run_id) / "sandbox"
    sandbox_commands = sandbox.plan(repo_root, dest, commit)

    if dry_run:
        stage_data = {
            "classification": classification,
            "prompt": prompt,
            "sandbox_commands": sandbox_commands,
            "dry_run": True,
        }
        store.write_stage(run, "reproduce", stage_data)
        store.append_event(run, {
            "event": "reproduce_dry_run",
            "t": utcnow_iso(),
            "classification": classification,
        })
        return ReproduceOutput(
            ran_agent=False,
            dry_run=True,
            classification=classification,
            status="planned",
            evidence="",
            transcript_path=None,
        )

    # Non-dry-run: create sandbox, run agent, parse verdict
    sandbox_info = sandbox.create(repo_root, dest, commit)
    run.sandbox_path = sandbox_info.path

    task = AgentTask(
        prompt=prompt,
        workspace=dest,
        model=model,
    )
    result = runner.run(task)
    run.agent = runner.name

    # Parse verdict from output
    output = result.output or ""
    if "REPRO: PRESENT" in output:
        status = "issue_reproduced"
    elif "REPRO: ABSENT" in output:
        status = "issue_absent"
    else:
        status = "error"

    run.status = status
    finished_at = utcnow_iso()

    stage_data = {
        "classification": classification,
        "prompt": prompt,
        "sandbox_commands": sandbox_commands,
        "dry_run": False,
        "status": status,
        "exit_code": result.exit_code,
        "output_snippet": output[:500],
    }
    store.write_stage(run, "reproduce", stage_data)

    stage_record = StageRecord(
        name="reproduce",
        status="ok" if status != "error" else "error",
        started_at=started_at,
        finished_at=finished_at,
        output_path="stages/reproduce.json",
        error=None if status != "error" else "no clear verdict in output",
    )
    run.stages.append(stage_record)

    store.append_event(run, {
        "event": "reproduce_complete",
        "t": finished_at,
        "status": status,
        "agent": run.agent,
    })
    store.checkpoint(run)

    return ReproduceOutput(
        ran_agent=True,
        dry_run=False,
        classification=classification,
        status=status,
        evidence=output,
        transcript_path=result.transcript_path,
    )
