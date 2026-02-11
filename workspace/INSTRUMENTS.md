# QCoDeS Instrument Reference

## Common Instrument Types

### Voltage Sources (DACs)
- **Parameters**: `voltage` (settable), `voltage_range`, `ramp_rate`
- **Safety**: Always check range before setting. Use ramp_rate for large changes.
- **Examples**: QDac, SP927, Keithley 2400

### Current Meters
- **Parameters**: `current` (gettable), `compliance`, `range`
- **Safety**: Set appropriate compliance before measurement.
- **Examples**: Keithley 2400 (source-measure), SR830 (lock-in)

### Lock-in Amplifiers
- **Parameters**: `X`, `Y`, `R`, `theta`, `frequency`, `amplitude`, `time_constant`
- **Usage**: AC measurements of conductance. Set frequency and time constant before sweep.
- **Timing**: inter_delay must be >= 3× time_constant
- **Examples**: SR830, HF2LI

### Temperature Controllers
- **Parameters**: `temperature` (gettable), `setpoint`, `heater_range`
- **Safety**: Never heat rapidly. Verify fridge status.

## Station Configuration

Instruments are loaded from `station.yaml`:
```yaml
instruments:
  vg1:
    type: QDac
    address: GPIB::1
    parameters:
      voltage: { unit: V, min: -5, max: 5 }
  dmm:
    type: Keithley2400
    address: GPIB::2
    parameters:
      current: { unit: A, compliance: 1e-6 }
```

## Parameter Access Patterns

```python
# Read parameter
value = station.vg1.voltage()

# Set parameter
station.vg1.voltage(-0.5)

# Get parameter metadata
param = station.vg1.voltage
print(param.unit, param.vals)  # 'V', Numbers(-5, 5)
```
