#!/usr/bin/env node
/**
 * Seam checks for paths no other harness covers:
 *   1. backend registry re-registration (stale lazy loaders, in-flight loads,
 *      descriptor index purge, failure eviction);
 *   2. the PipelineChain deferred-epilogue memo (stale-tail disposal,
 *      pass-through reuse, factory invalidation, post-dispose inertness).
 *
 * Run from the repo root after `pnpm run build`:
 *   node scripts/check-seams.cjs
 *
 * Both seams are pure orchestration over their interfaces, so plain-object
 * fakes stand in for backends, nodes and textures — no GPU mocks needed.
 * Exits 0 and prints PASS, otherwise exits 1 per failed section. Plain
 * CommonJS (v3 is ESM-only, so this harness must be .cjs).
 */
'use strict';

const assert = require('assert');

const failures = [];
let passed = 0;

/* -------------------------------------------------------------------------- *
 * Registry fakes
 * -------------------------------------------------------------------------- */
const descriptor = (backendId, key) => ({
  backendId,
  key,
  id: `${backendId}:${key}`,
  name: `${backendId}:${key}`,
  category: 'helper',
  dimensionBehavior: { kind: 'same' },
});

const makeBackend = (backendId, effectKeys) => {
  // real backends return stable descriptor objects (the catalog array); the
  // registry's unindex relies on that identity
  const effects = effectKeys.map((key) => descriptor(backendId, key));
  return {
    backendId,
    displayName: backendId,
    listEffects: () => effects,
    compileEffect: async () => {
      throw new Error('unused in these checks');
    },
  };
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* -------------------------------------------------------------------------- *
 * PipelineChain fakes
 * -------------------------------------------------------------------------- */
const texture = (label) => ({ label });

const makeNodeFakes = () => {
  const disposed = [];
  let applyCount = 0;
  const node = (name, output) => ({
    name,
    getOutputTexture: () => output ?? texture(name),
    updateParam: () => {},
    dispose: () => disposed.push(name),
  });
  // a two-stage node whose deferred factory builds a fresh Apply each call,
  // like ClampHighlights -> ClampHighlightsApply
  const statsNode = (name, output) => ({
    ...node(name, output),
    getDeferredPipeline: () => {
      applyCount += 1;
      return node(`${name}-apply#${applyCount}`);
    },
  });
  return { disposed, node, statsNode };
};

/* -------------------------------------------------------------------------- *
 * Sections
 * -------------------------------------------------------------------------- */
const sections = [];
const section = (name, fn) => sections.push([name, fn]);

async function registrySections(createBackendRegistry) {
  section('eager re-registration replaces a stale lazy loader', async () => {
    const registry = createBackendRegistry();
    const v1 = makeBackend('a', ['e1']);
    const v2 = makeBackend('a', ['e1', 'e2']);
    registry.register(v1, { lazy: async () => v1 });
    registry.register(v2);
    assert.equal(await registry.getBackendAsync('a'), v2, 'old loader ran anyway');
    assert.equal(registry.getBackend('a'), v2);
  });

  section('in-flight lazy load does not overwrite a fresh registration', async () => {
    const registry = createBackendRegistry();
    const v1 = makeBackend('a', ['e1']);
    const v2 = makeBackend('a', ['e1', 'e2']);
    registry.register(v1, {
      lazy: async () => {
        await tick();
        return v1;
      },
    });
    const pending = registry.getBackendAsync('a');
    registry.register(v2);
    assert.equal(await pending, v1, 'the original load should still resolve with v1');
    assert.equal(registry.getBackend('a'), v2, 'stale in-flight load overwrote v2');
  });

  section('re-registration purges the previous descriptor index', async () => {
    const registry = createBackendRegistry();
    registry.register(makeBackend('a', ['e1', 'e2']));
    registry.register(makeBackend('a', ['e1']));
    assert.equal(registry.getDescriptorById('a:e2'), undefined, 'stale id descriptor survived');
    assert.notEqual(registry.getDescriptorById('a:e1'), undefined, 'kept descriptor was purged');
    assert.equal(
      registry.getDescriptorByBackendKey('a', 'e2'),
      undefined,
      'stale backend-key descriptor survived',
    );
  });

  section('resolving a lazy load purges the placeholder descriptors', async () => {
    const registry = createBackendRegistry();
    const real = makeBackend('a', ['e1']);
    registry.register(makeBackend('a', ['e1', 'e2']), { lazy: async () => real });
    assert.notEqual(registry.getDescriptorById('a:e2'), undefined);
    assert.equal(await registry.getBackendAsync('a'), real, 'lazy load did not resolve');
    assert.equal(
      registry.getDescriptorById('a:e2'),
      undefined,
      'placeholder-only descriptor survived resolution',
    );
    assert.notEqual(
      registry.getDescriptorById('a:e1'),
      undefined,
      'resolved backend descriptor missing',
    );
  });

  section('failed lazy load is evicted; retry re-runs the loader', async () => {
    const registry = createBackendRegistry();
    let calls = 0;
    const good = makeBackend('a', ['e1']);
    registry.register(good, {
      lazy: async () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        return good;
      },
    });
    await assert.rejects(registry.getBackendAsync('a'), /boom/);
    assert.equal(await registry.getBackendAsync('a'), good, 'retry did not resolve');
    assert.equal(calls, 2, 'retry was served from a memoized failure');
  });

  section('a failed load does not evict a newer pending load', async () => {
    const registry = createBackendRegistry();
    const v2 = makeBackend('a', ['e2']);
    let newLoaderCalls = 0;
    registry.register(makeBackend('a', ['e1']), {
      lazy: async () => {
        await tick();
        throw new Error('boom');
      },
    });
    const failing = registry.getBackendAsync('a');
    registry.register(makeBackend('a', ['e1']), {
      lazy: async () => {
        newLoaderCalls += 1;
        await tick();
        return v2;
      },
    });
    const newer = registry.getBackendAsync('a');
    await assert.rejects(failing, /boom/);
    assert.equal(await newer, v2, 'the newer load did not resolve');
    assert.equal(await registry.getBackendAsync('a'), v2, 'cache lost the newer entry');
    assert.equal(newLoaderCalls, 1, 'failure of the older load evicted the newer pending load');
  });
}

function pipelineChainSections(PipelineChain) {
  section('plain append after materialization releases the stale epilogue', () => {
    const { disposed, statsNode } = makeNodeFakes();
    const chain = new PipelineChain({ device: {}, inputTexture: texture('input') });
    chain.append(statsNode('stats'));
    chain.getExecutionOrder(); // materializes the epilogue on the stats tail
    chain.append({ getOutputTexture: () => texture('plain'), updateParam: () => {} });
    const order = chain.getExecutionOrder();
    assert.ok(disposed.includes('stats-apply#1'), 'stale epilogue node was not disposed');
    const names = order.map((n) => n.getOutputTexture().label ?? n.name);
    assert.deepEqual(names, [
      'stats',
      'plain',
      'stats-apply#2', // rebuilt against the new tail, not the destroyed #1
    ]);
  });

  section('pass-through append (same tail) keeps the memoized epilogue', () => {
    const { disposed, statsNode } = makeNodeFakes();
    const chain = new PipelineChain({ device: {}, inputTexture: texture('input') });
    const shared = texture('shared');
    chain.append(statsNode('stats', shared));
    chain.getExecutionOrder();
    chain.append({ getOutputTexture: () => shared, updateParam: () => {} });
    const order = chain.getExecutionOrder();
    const labels = order.map((n) => n.getOutputTexture().label);
    assert.ok(labels.includes('stats-apply#1'), 'memoized epilogue was dropped');
    assert.ok(!disposed.includes('stats-apply#1'), 'memoized epilogue was disposed');
  });

  section('a new deferred factory invalidates even when the tail is unchanged', () => {
    const { disposed, statsNode } = makeNodeFakes();
    const chain = new PipelineChain({ device: {}, inputTexture: texture('input') });
    const shared = texture('shared');
    chain.append(statsNode('stats1', shared));
    chain.getExecutionOrder();
    chain.append(statsNode('stats2', shared)); // same tail, new factory
    const order = chain.getExecutionOrder();
    assert.ok(disposed.includes('stats1-apply#1'), 'old epilogue was not disposed');
    const labels = order.map((n) => n.getOutputTexture().label);
    assert.deepEqual(labels, ['shared', 'shared', 'stats1-apply#2', 'stats2-apply#3']);
  });

  section('dispose forgets the memo and factories; later reads do not rebuild', () => {
    const { disposed, statsNode } = makeNodeFakes();
    const chain = new PipelineChain({ device: {}, inputTexture: texture('input') });
    chain.append(statsNode('stats'));
    chain.getExecutionOrder();
    chain.dispose();
    assert.deepEqual(
      disposed,
      ['stats', 'stats-apply#1'],
      'dispose did not cascade to the epilogue',
    );
    const order = chain.getExecutionOrder();
    const labels = order.map((n) => n.getOutputTexture().label);
    assert.deepEqual(labels, ['stats'], 'post-dispose read rebuilt the epilogue');
  });
}

async function main() {
  const { createBackendRegistry } = await import('../dist/engines/registry.js');
  const { PipelineChain } = await import('../dist/pipelines/PipelineChain.js');

  await registrySections(createBackendRegistry);
  pipelineChainSections(PipelineChain);

  console.log('- registry re-registration + PipelineChain epilogue lifecycle');
  for (const [name, fn] of sections) {
    try {
      await fn();
      passed += 1;
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      console.error(`  FAIL: ${name}: ${error.message}`);
    }
  }
  if (failures.length > 0) {
    console.error(`FAIL: ${failures.length} seam check(s) failed.`);
    process.exit(1);
  }
  console.log(`PASS: ${passed} seam check(s) matched.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
