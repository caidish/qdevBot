# MeasureIt Skill

Expert usage of the MeasureIt sweep framework for QCoDeS measurements.

## Choosing Sweep Parameters

**Step size**: Balance resolution vs measurement time.
- Coarse scan: 50-100 mV steps (finding features)
- Normal: 5-10 mV steps (characterization)
- Fine: 0.5-2 mV steps (precise features)

**Timing**: Balance speed vs data quality.
- Fast: inter_delay=0.02s (quick overview)
- Normal: inter_delay=0.05s (standard measurement)
- Slow: inter_delay=0.1s (publication quality)

## Sweep Design Checklist

1. What parameter(s) are you sweeping?
2. What is the expected range of interest?
3. What resolution do you need?
4. What are you measuring (conductance, current, voltage)?
5. What timing constraints apply (lock-in TC, ramp rate)?
6. Is this a quick scan or final measurement?
