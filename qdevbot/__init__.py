"""qdevBot Python compatibility layer for qdevbench integration."""

from .compat import PiAgentExecutor
from .e2e import E2EResult, run_e2e

__version__ = "0.1.0"
__all__ = ["PiAgentExecutor", "E2EResult", "run_e2e"]
