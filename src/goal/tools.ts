/**
 * Goal model tools (Spec 2):
 *   - update_goal(status) — the model's single stop lever on the current goal.
 *   - enqueue_goal(objective) — register follow-up work, bounded by a spawn cap.
 *
 * Both are always registered but no-op with a clear message when no goal is
 * active. Callback pattern (like submit_result) → updates GoalStore + sets the
 * driver stop flag.
 *
 * P0 scaffolding placeholder. update_goal lands in P3; enqueue_goal in P5.
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal-tools
 */

export {};
