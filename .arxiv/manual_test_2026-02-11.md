# Manual Test Plan: Memory Auto-Recall (Phase 11)

## Test 1: sanitizeForSearch strips punctuation and stop words
- **Precondition**: Project built (`npx tsc`)
- **Steps**: Run inline Node script that imports `sanitizeForSearch` and tests various inputs
  ```bash
  node -e "
    import { sanitizeForSearch } from './dist/memory/auto-recall.js';
    const tests = [
      ['What is the QPC1 pinch-off?', 'QPC1 pinch off'],
      ['Hello world!', 'Hello world'],
      ['a the is', ''],
      ['sweep gate from -2V to 0V', 'sweep gate 2V 0V'],
    ];
    let pass = true;
    for (const [input, expected] of tests) {
      const result = sanitizeForSearch(input);
      if (result !== expected) {
        console.log('FAIL:', JSON.stringify(input), '→', JSON.stringify(result), '(expected', JSON.stringify(expected) + ')');
        pass = false;
      }
    }
    if (pass) console.log('PASS: all sanitizeForSearch cases');
  "
  ```
- **Expected**: All cases pass, output shows "PASS: all sanitizeForSearch cases"
- **Pass/Fail**: [x] Pass

## Test 2: extractLastUserText returns correct text
- **Precondition**: Project built
- **Steps**: Run inline Node script testing extractLastUserText with string content, array content, and non-user messages
  ```bash
  node -e "
    import { extractLastUserText } from './dist/memory/auto-recall.js';
    const t1 = extractLastUserText([{ role: 'user', content: 'hello', timestamp: 1 }]);
    console.assert(t1 === 'hello', 'string content failed:', t1);
    const t2 = extractLastUserText([{ role: 'user', content: [{ type: 'text', text: 'world' }], timestamp: 1 }]);
    console.assert(t2 === 'world', 'array content failed:', t2);
    const t3 = extractLastUserText([{ role: 'user', content: 'hi', timestamp: 1 }, { role: 'toolResult', toolCallId: 'x', toolName: 't', content: [], isError: false, timestamp: 1 }]);
    console.assert(t3 === null, 'non-user last msg failed:', t3);
    const t4 = extractLastUserText([]);
    console.assert(t4 === null, 'empty array failed:', t4);
    console.log('PASS: extractLastUserText');
  "
  ```
- **Expected**: Output shows "PASS: extractLastUserText" with no assertion errors
- **Pass/Fail**: [x] Pass

## Test 3: formatRecalledMemories produces correct block
- **Precondition**: Project built
- **Steps**: Run inline Node script
  ```bash
  node -e "
    import { formatRecalledMemories } from './dist/memory/auto-recall.js';
    const result = formatRecalledMemories([
      { file: 'knowledge.md', category: 'knowledge', timestamp: '2026-02-11T10:00:00', tags: ['QPC1'], content: 'Pinch-off at -1.2V' },
      { file: 'procedures.md', category: 'procedures', timestamp: '2026-02-10T09:00:00', tags: [], content: 'Sweep gate 0 to -2V' },
    ]);
    console.assert(result.startsWith('<recalled-memories>'), 'missing open tag');
    console.assert(result.endsWith('</recalled-memories>'), 'missing close tag');
    console.assert(result.includes('[knowledge]'), 'missing knowledge category');
    console.assert(result.includes('[procedures]'), 'missing procedures category');
    console.assert(result.includes('tags: QPC1'), 'missing tags');
    console.assert(!result.includes('tags:') || result.includes('tags: QPC1'), 'empty tags shown');
    console.log('PASS: formatRecalledMemories');
  "
  ```
- **Expected**: "PASS: formatRecalledMemories" with no assertion errors
- **Pass/Fail**: [x] Pass

## Test 4: createAutoRecallTransform injects memories into user message
- **Precondition**: Project built
- **Steps**: Run inline Node script that creates a MemoryManager in a temp dir, saves a memory, then runs the transform
  ```bash
  node -e "
    import { mkdtempSync, rmSync } from 'fs';
    import { tmpdir } from 'os';
    import { join } from 'path';
    import { MemoryManager } from './dist/memory/index.js';
    import { createAutoRecallTransform } from './dist/memory/auto-recall.js';

    const dir = mkdtempSync(join(tmpdir(), 'qdevbot-manual-'));
    const mm = new MemoryManager(dir);
    mm.save('knowledge', 'QPC1 pinch-off voltage is -1.2V', ['QPC1', 'pinch-off']);

    const transform = createAutoRecallTransform(mm, { enabled: true, limit: 3 });
    const msgs = [{ role: 'user', content: 'What is the QPC1 pinch-off?', timestamp: Date.now() }];

    transform(msgs).then(result => {
      const content = result[result.length - 1].content;
      console.assert(typeof content === 'string', 'expected string content');
      console.assert(content.includes('<recalled-memories>'), 'missing recalled-memories block');
      console.assert(content.includes('QPC1 pinch-off voltage is -1.2V'), 'missing memory content');
      console.assert(content.includes('What is the QPC1 pinch-off?'), 'missing original query');
      // Original should not be mutated
      console.assert(msgs[0].content === 'What is the QPC1 pinch-off?', 'original mutated!');
      console.log('PASS: createAutoRecallTransform injection');
      mm.close();
      rmSync(dir, { recursive: true, force: true });
    });
  "
  ```
- **Expected**: "PASS: createAutoRecallTransform injection" with no assertion errors
- **Pass/Fail**: [x] Pass

## Test 5: Transform is no-op when disabled
- **Precondition**: Project built
- **Steps**: Run inline Node script
  ```bash
  node -e "
    import { mkdtempSync, rmSync } from 'fs';
    import { tmpdir } from 'os';
    import { join } from 'path';
    import { MemoryManager } from './dist/memory/index.js';
    import { createAutoRecallTransform } from './dist/memory/auto-recall.js';

    const dir = mkdtempSync(join(tmpdir(), 'qdevbot-manual-'));
    const mm = new MemoryManager(dir);
    mm.save('knowledge', 'Some data', ['test']);

    const transform = createAutoRecallTransform(mm, { enabled: false, limit: 3 });
    const msgs = [{ role: 'user', content: 'Some data', timestamp: Date.now() }];

    transform(msgs).then(result => {
      console.assert(result === msgs, 'disabled transform should return same reference');
      console.log('PASS: disabled auto-recall is no-op');
      mm.close();
      rmSync(dir, { recursive: true, force: true });
    });
  "
  ```
- **Expected**: "PASS: disabled auto-recall is no-op"
- **Pass/Fail**: [x] Pass

## Test 6: Transform skips tool-result follow-up turns
- **Precondition**: Project built
- **Steps**: Run inline Node script where last message is a toolResult
  ```bash
  node -e "
    import { mkdtempSync, rmSync } from 'fs';
    import { tmpdir } from 'os';
    import { join } from 'path';
    import { MemoryManager } from './dist/memory/index.js';
    import { createAutoRecallTransform } from './dist/memory/auto-recall.js';

    const dir = mkdtempSync(join(tmpdir(), 'qdevbot-manual-'));
    const mm = new MemoryManager(dir);
    mm.save('knowledge', 'Important data');

    const transform = createAutoRecallTransform(mm, { enabled: true, limit: 3 });
    const msgs = [
      { role: 'user', content: 'Hello', timestamp: Date.now() },
      { role: 'toolResult', toolCallId: 'tc1', toolName: 'test', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() },
    ];

    transform(msgs).then(result => {
      console.assert(result === msgs, 'should skip when last message is toolResult');
      console.log('PASS: skips tool-result turns');
      mm.close();
      rmSync(dir, { recursive: true, force: true });
    });
  "
  ```
- **Expected**: "PASS: skips tool-result turns"
- **Pass/Fail**: [x] Pass

## Test 7: reindexIfStale throttle behavior
- **Precondition**: Project built
- **Steps**: Run inline Node script that tests the throttle
  ```bash
  node -e "
    import { mkdtempSync, rmSync } from 'fs';
    import { tmpdir } from 'os';
    import { join } from 'path';
    import { MemoryManager } from './dist/memory/index.js';

    const dir = mkdtempSync(join(tmpdir(), 'qdevbot-manual-'));
    const mm = new MemoryManager(dir);

    mm.save('knowledge', 'Entry alpha about voltage');
    mm.reindex();

    // Search should work (index exists)
    const r1 = mm.search('alpha');
    console.assert(r1.length === 1, 'first search should find entry');

    // Add new entry — search within throttle window should NOT find it (stale index)
    mm.save('knowledge', 'Entry beta about current');
    const r2 = mm.search('beta');
    // beta might not be found due to 5s throttle — that's correct behavior
    // alpha should still be found
    const r3 = mm.search('alpha');
    console.assert(r3.length === 1, 'alpha still found in stale index');

    // Force reindex with maxAge=0
    mm.reindexIfStale(0);
    const r4 = mm.search('beta');
    console.assert(r4.length === 1, 'beta found after forced reindex');

    console.log('PASS: reindexIfStale throttle');
    mm.close();
    rmSync(dir, { recursive: true, force: true });
  "
  ```
- **Expected**: "PASS: reindexIfStale throttle"
- **Pass/Fail**: [x] Pass
- **Note**: Initially failed due to sub-millisecond timing: `reindexIfStale(0)` used `>` comparison, so `0 > 0` was `false` when called in the same millisecond. Fixed by changing to `>=` in `src/memory/index.ts:120`.

## Test 8: resolveAutoRecallConfig defaults and overrides
- **Precondition**: Project built
- **Steps**: Run inline Node script
  ```bash
  node -e "
    import { resolveAutoRecallConfig } from './dist/config.js';

    // Defaults
    const c1 = resolveAutoRecallConfig({ models: { providers: {} }, agent: { defaultModel: 'x', workspace: '/tmp', thinkingLevel: 'high' }, mcp: {} });
    console.assert(c1.enabled === true, 'default enabled');
    console.assert(c1.limit === 3, 'default limit');

    // Override enabled
    const c2 = resolveAutoRecallConfig({ models: { providers: {} }, agent: { defaultModel: 'x', workspace: '/tmp', thinkingLevel: 'high' }, mcp: {}, memory: { autoRecall: { enabled: false } } });
    console.assert(c2.enabled === false, 'override enabled');
    console.assert(c2.limit === 3, 'limit preserved');

    // Override limit
    const c3 = resolveAutoRecallConfig({ models: { providers: {} }, agent: { defaultModel: 'x', workspace: '/tmp', thinkingLevel: 'high' }, mcp: {}, memory: { autoRecall: { limit: 10 } } });
    console.assert(c3.enabled === true, 'enabled preserved');
    console.assert(c3.limit === 10, 'override limit');

    console.log('PASS: resolveAutoRecallConfig');
  "
  ```
- **Expected**: "PASS: resolveAutoRecallConfig"
- **Pass/Fail**: [x] Pass

## Test 9: TypeScript compilation clean
- **Precondition**: npm install completed
- **Steps**:
  ```bash
  npx tsc
  ```
- **Expected**: No errors, exit code 0
- **Pass/Fail**: [x] Pass

## Test 10: All vitest tests pass
- **Precondition**: Project built
- **Steps**:
  ```bash
  npx vitest run
  ```
- **Expected**: All tests pass (149 expected), 0 failures
- **Pass/Fail**: [x] Pass

## Results
- Passed: 10 / 10
- Failed: 0 / 10
- Date: 2026-02-11
- Note: Test 7 uncovered a bug (`>` vs `>=` in `reindexIfStale`) which was fixed during testing.
