"""One real IPython kernel running an InstrMCP server, for
tests/test-mcp-consent-page-gate-runtime.ts.

The kernel loads InstrMCP the way the qdevbench Docker sidecar's task
notebooks do (%load_ext instrmcp.extensions, %mcp_option add measureit
database, %mcp_<mode>, start), on a free port instead of 8123 and without a
Station.

Usage: python instrmcp-kernel-server.py <root> <mode>

Everything the kernel and InstrMCP write stays under <root>, including
InstrMCP's ~/.instrmcp logs. Prints one JSON object per line on stdout:

  {"event": "kernel", "kernelPid": N}   as soon as the kernel runs
  {"event": "started", "port": N or null, "instrmcp": "x.y.z" or null, "status": ..., "output": ...}

then runs each stdin line {"exec": "<code>"} in the kernel and answers
{"event": "exec", "status": ..., "output": ...}. An empty line or the end
of stdin shuts the kernel down.
"""

import json
import os
import sys

root, mode = sys.argv[1], sys.argv[2]
os.environ["HOME"] = root
os.environ["USERPROFILE"] = root
for key, name in (
    ("JUPYTER_RUNTIME_DIR", "jupyter-runtime"),
    ("JUPYTER_DATA_DIR", "jupyter-data"),
    ("JUPYTER_CONFIG_DIR", "jupyter-config"),
    ("IPYTHONDIR", "ipython"),
    ("MEASUREIT_HOME", "measureit"),
    ("MPLCONFIGDIR", "matplotlib"),
):
    os.makedirs(os.path.join(root, name), exist_ok=True)
    os.environ[key] = os.path.join(root, name)

from jupyter_client.manager import start_new_kernel  # noqa: E402

START = "\n".join([
    "%load_ext instrmcp.extensions",
    "%mcp_option add measureit database",
    "%mcp_" + mode,
    "import functools, inspect, socket",
    "from instrmcp.servers.jupyter_qcodes import jupyter_mcp_extension as qdevbot_extension",
    "if 'port' in inspect.signature(qdevbot_extension._do_start_server).parameters:",
    "    qdevbot_extension._do_start_server(announce=False, host='127.0.0.1', port=0)",
    "else:",
    "    # InstrMCP before 2.5.0 (the Docker sidecar runs v2.3.6) always listens on 8123; take a free port instead.",
    "    qdevbot_probe = socket.socket()",
    "    qdevbot_probe.bind(('127.0.0.1', 0))",
    "    qdevbot_free_port = qdevbot_probe.getsockname()[1]",
    "    qdevbot_probe.close()",
    "    qdevbot_extension.JupyterMCPServer = functools.partial(qdevbot_extension.JupyterMCPServer, host='127.0.0.1', port=qdevbot_free_port)",
    "    qdevbot_extension._do_start_server(announce=False)",
    "print('QDEVBOT_PORT', qdevbot_extension._server.port, flush=True)",
    "import instrmcp; print('QDEVBOT_INSTRMCP', instrmcp.__version__, flush=True)",
])


def emit(payload):
    print(json.dumps(payload), flush=True)


def field(text, name):
    return next((line.split()[1] for line in text.splitlines() if line.startswith(name + " ")), None)


km, kc = start_new_kernel(kernel_name="python3", cwd=root)
emit({"event": "kernel", "kernelPid": getattr(km.provisioner, "pid", None)})


def run(code, timeout):
    output = []

    def hook(message):
        if message["msg_type"] == "stream":
            output.append(message["content"]["text"])
        elif message["msg_type"] == "error":
            output.append("ERROR " + message["content"]["ename"] + ": " + message["content"]["evalue"] + "\n")

    try:
        status = kc.execute_interactive(code, timeout=timeout, output_hook=hook)["content"]["status"]
    except Exception as error:  # the kernel did not answer in time
        status = "helper-error"
        output.append(type(error).__name__ + ": " + str(error) + "\n")
    return status, "".join(output)


try:
    status, text = run(START, 180)
    port = field(text, "QDEVBOT_PORT")
    emit({
        "event": "started",
        "port": int(port) if port and port.isdigit() else None,
        "instrmcp": field(text, "QDEVBOT_INSTRMCP"),
        "status": status,
        "output": text[-4000:],
    })
    for line in sys.stdin:
        if not line.strip():
            break
        status, text = run(json.loads(line)["exec"], 60)
        emit({"event": "exec", "status": status, "output": text[-4000:]})
finally:
    kc.stop_channels()
    km.shutdown_kernel(now=True)
