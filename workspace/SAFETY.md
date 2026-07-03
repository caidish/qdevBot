# Instrument Safety Guidelines

## Critical Rules

1. **Never exceed parameter limits**: Always check `qcodes_get_instrument_info` for valid ranges before setting values.

2. **Ramp slowly**: For voltage changes > 100 mV, ramp in steps rather than jumping.

3. **Current compliance**: Set appropriate current compliance BEFORE applying voltage to protect the device.

4. **inter_delay >= 0.01s**: Minimum delay between sweep points for instrument settling.

5. **outer_delay >= 0.1s**: Minimum delay for 2D sweep outer loop steps.

6. **Return to safe state**: After measurement, return all gates to safe values (typically 0V or a known safe bias point).

## Voltage Safety

| Device Type | Typical Safe Range | Max Step |
|------------|-------------------|----------|
| Quantum dot gates | -5V to +5V | 50 mV |
| Tunnel barriers | -3V to +3V | 20 mV |
| Bias voltage | -10 mV to +10 mV | 1 mV |
| Top gates | -2V to +2V | 10 mV |

> These are conservative **defaults for ramp safety, not measurement limits**. Before a fresh sweep, read the parameter's actual validator span (`qcodes_get_instrument_info`) and size the sweep range to *that* span — it may be far wider than this table (e.g. a bias validator allowing ±200 meV). A window much narrower than the device allows cannot resolve the feature you were asked to measure; sanity-check the resulting point count before concluding.

## Before Any Measurement

- [ ] Verify all instrument connections
- [ ] Check current parameter values
- [ ] Set current compliance limits
- [ ] Validate sweep parameters with `safety_check`
- [ ] Confirm sweep range is within device limits

## Emergency Procedures

If unexpected behavior occurs:
1. Stop the sweep immediately (abort)
2. Do NOT change any parameters hastily
3. Read all current values to assess state
4. Ramp all gates slowly to 0V if safe to do so
5. Report the anomaly with full parameter snapshot
