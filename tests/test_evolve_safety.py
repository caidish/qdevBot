from qdevbot.evolve.safety import redact_secrets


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
