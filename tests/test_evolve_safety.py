import os

from qdevbot.evolve.safety import redact_secrets, env_secret_values


def test_redacts_known_token_shapes():
    text = ("key=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "
            "gh=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 "
            "gho=gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 "
            "auth=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0 "
            "goog=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123456")
    out = redact_secrets(text)
    assert "sk-ant-api03" not in out
    assert "ghp_ABCDEF" not in out
    assert "gho_ABCDEF" not in out
    assert "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0" not in out
    assert "AIzaSy" not in out
    assert "[REDACTED]" in out


def test_redacts_extra_env_values():
    out = redact_secrets("token is hunter2-supersecret here",
                         extra_values=["hunter2-supersecret"])
    assert "hunter2-supersecret" not in out
    assert "[REDACTED]" in out


def test_leaves_ordinary_text_untouched():
    text = "task QDB_11I1RKMGG ran 5 MeasureIt sweeps in 599s"
    assert redact_secrets(text) == text


def test_ignores_empty_extra_values():
    # empty / whitespace extra values must not blank the whole string
    assert redact_secrets("hello world", extra_values=["", "  "]) == "hello world"


def test_redacts_modern_openai_project_keys():
    # sk-proj-... and sk-svcacct-... contain hyphens; the broadened sk- pattern must catch them.
    text = ("a=sk-proj-AbCdEf0123456789AbCdEf0123456789ZzZ "
            "b=sk-svcacct-0123456789AbCdEfGhIjKlMnOpQrStUvWx")
    out = redact_secrets(text)
    assert "sk-proj-AbCdEf" not in out
    assert "sk-svcacct-0123" not in out
    assert out.count("[REDACTED]") == 2


def test_redacts_bearer_standard_base64():
    # standard base64 (with +, /, =) bearer tokens, not just base64url JWTs
    out = redact_secrets("Authorization: Bearer abc/DEF+ghi0123456789jklMNO=")
    assert "abc/DEF+ghi0123456789jklMNO=" not in out
    assert "[REDACTED]" in out


def test_env_secret_values_collects_sensitive_vars(monkeypatch):
    monkeypatch.setenv("SOME_API_KEY", "supersecretvalue123")
    monkeypatch.setenv("PLAIN_VAR", "notasecret")
    monkeypatch.setenv("SHORT_TOKEN", "x")  # too short, ignored
    vals = env_secret_values()
    assert "supersecretvalue123" in vals
    assert "notasecret" not in vals
    assert "x" not in vals


def test_redact_with_env_values(monkeypatch):
    monkeypatch.setenv("MY_SERVICE_TOKEN", "zzz-unmatched-by-any-regex-shape-9999")
    out = redact_secrets("leaked zzz-unmatched-by-any-regex-shape-9999 here",
                         extra_values=env_secret_values())
    assert "zzz-unmatched-by-any-regex-shape-9999" not in out
