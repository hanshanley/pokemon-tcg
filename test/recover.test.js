import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverRunnerFailure, refreshOverdueSamples } from '../src/recover.js';

const repo = 'owner/repo';
const run = { id: 42, workflow_id: 7, name: 'Daily remote Pokemon sales',
  head_branch: 'main', head_repository: { full_name: repo },
  status: 'completed', conclusion: 'failure', run_attempt: 1 };
const runnerFailure = { annotation_level: 'failure',
  message: 'The hosted runner lost communication with the server. Anything in your workflow...' };

function fixture({ latest = 42, attempt = 1, annotations = [runnerFailure], extraJob } = {}) {
  const calls = [], reruns = [];
  return {
    calls, reruns, repo,
    api: async route => {
      calls.push(route);
      if (route.includes('/workflows/')) return [{ workflow_runs: [{ id: latest }] }];
      if (route.endsWith('/runs/42')) return [{ ...run, run_attempt: attempt }];
      if (route.includes('/jobs?')) return [{ jobs: [
        { conclusion: 'failure', check_run_url: `https://api.github.com/repos/${repo}/check-runs/99` },
        { conclusion: 'skipped' }, ...(extraJob ? [extraJob] : []),
      ] }];
      if (route.includes('/annotations?')) return [annotations];
      throw new Error(`Unexpected API route: ${route}`);
    },
    rerun: async id => { reruns.push(id); },
  };
}

test('confirmed runner loss requeues the failed jobs and dependent passes', async () => {
  const options = fixture();
  assert.equal(await recoverRunnerFailure(run, options), true);
  assert.deepEqual(options.reruns, [42]);
});

test('collection, access-denial, missing and mixed failures are not automatically retried', async () => {
  for (const annotations of [[], [{ annotation_level: 'failure', message: 'History HTTP 403' }],
    [runnerFailure, { annotation_level: 'failure', message: 'Process completed with exit code 1.' }]]) {
    const options = fixture({ annotations });
    assert.equal(await recoverRunnerFailure(run, options), false);
    assert.deepEqual(options.reruns, []);
  }
  const options = fixture({ extraJob: { conclusion: 'cancelled' } });
  assert.equal(await recoverRunnerFailure(run, options), false);
  assert.deepEqual(options.reruns, []);
});

test('recovery rejects exhausted attempts, cancellations, other workflows, branches and forks', async () => {
  for (const change of [{ run_attempt: 3 }, { run_attempt: undefined }, { run_attempt: 0 },
    { conclusion: 'cancelled' }, { status: 'in_progress' }, { name: 'Other workflow' },
    { head_branch: 'other' }, { head_repository: { full_name: 'other/repo' } }]) {
    const options = fixture();
    assert.equal(await recoverRunnerFailure({ ...run, ...change }, options), false);
    assert.deepEqual(options.calls, []);
    assert.deepEqual(options.reruns, []);
  }
});

test('a newer daily run or an already-started retry prevents stale recovery', async () => {
  for (const change of [{ latest: 43 }, { attempt: 2 }]) {
    const options = fixture(change);
    assert.equal(await recoverRunnerFailure(run, options), false);
    assert.deepEqual(options.reruns, []);
  }
});

const now = new Date('2026-12-10T15:00:00Z');
const ebay = { last_capture_at: '2026-12-10T09:00:00Z' };
const individual = { last_successful_check_at: '2026-12-10T14:00:00Z',
  products: [{ status: 'partial', last_collected: '2026-12-10T14:00:00Z' }] };

function sampleFixture(workflow_runs = []) {
  const calls = [], dispatched = [];
  return { repo, now, calls, dispatched,
    api: async route => { calls.push(route); return { workflow_runs }; },
    dispatch: async workflow => { dispatched.push(workflow); },
  };
}

test('fresh samples do not request run history or dispatch collection', async () => {
  const options = sampleFixture();
  assert.deepEqual(await refreshOverdueSamples(ebay, individual, options), []);
  assert.deepEqual(options.calls, []);
});

test('unknown row capture freshness uses the provider publication time, never retrieval time', async () => {
  const options = sampleFixture();
  const publication = { freshness: 'unknown', last_capture_at: '2026-12-08T09:00:00Z',
    last_publication_at: '2026-12-10T09:00:00Z', retrieved_at: now.toISOString() };
  assert.deepEqual(await refreshOverdueSamples(publication, individual, options), []);
  assert.deepEqual(options.calls, []);
  assert.deepEqual(await refreshOverdueSamples({ ...publication, last_publication_at: '2026-12-09T09:00:00Z' },
    individual, options), ['ebay-sample.yml']);
});

test('overdue catalog sales recover with daily pacing even when report timestamps are fresh', async () => {
  const options = sampleFixture([{ status: 'completed', created_at: '2026-12-09T14:00:00Z' }]);
  options.sales = { generated_at: now.toISOString(), last_successful_sales_read_at: '2026-12-09T14:00:00Z' };
  options.dispatch = async (workflow, inputs) => options.dispatched.push({ workflow, inputs });
  assert.deepEqual(await refreshOverdueSamples(ebay, individual, options), ['ebay-sales.yml']);
  assert.deepEqual(options.dispatched, [{ workflow: 'ebay-sales.yml', inputs: { preserve_daily_budget: 'true' } }]);
});

test('catalog recovery accepts recent real reads and legacy reports without inventing capture times', async () => {
  for (const sales of [
    { generated_at: '2026-12-08T14:00:00Z', last_successful_sales_read_at: now.toISOString() },
    { generated_at: now.toISOString() },
  ]) {
    const options = { ...sampleFixture(), sales };
    assert.deepEqual(await refreshOverdueSamples(ebay, individual, options), []);
    assert.deepEqual(options.calls, []);
  }
  const options = { ...sampleFixture(), sales: { generated_at: now.toISOString(), last_successful_sales_read_at: null } };
  assert.deepEqual(await refreshOverdueSamples(ebay, individual, options), ['ebay-sales.yml']);
});

test('catalog recovery does not race active collection or repeat failed attempts within a day', async () => {
  for (const history of [
    [{ status: 'in_progress', created_at: '2026-12-08T14:00:00Z' }],
    [{ status: 'queued', created_at: '2026-12-08T14:00:00Z' }],
    [{ status: 'completed', conclusion: 'failure', created_at: '2026-12-09T15:00:01Z' }],
  ]) {
    const options = { ...sampleFixture(history), sales: { last_successful_sales_read_at: null } };
    assert.deepEqual(await refreshOverdueSamples(ebay, individual, options), []);
    assert.deepEqual(options.dispatched, []);
  }
});

test('overdue samples restart using actual captures instead of regenerated report dates', async () => {
  const options = sampleFixture([{ status: 'completed', created_at: '2026-12-10T11:00:00Z' }]);
  const result = await refreshOverdueSamples({ generated_at: now.toISOString(),
    last_capture_at: '2026-12-09T15:00:00Z' }, {
    ...individual, last_successful_check_at: '2026-12-10T12:00:00Z',
  }, options);
  assert.deepEqual(result, ['ebay-sample.yml', 'individual-sales.yml']);
  assert.deepEqual(options.dispatched, result);
  assert.ok(options.calls.every(route => route.startsWith(`repos/${repo}/actions/workflows/`) &&
    route.endsWith('/runs?branch=main&per_page=10')));
});

test('active sample runs and recent attempts prevent duplicate or rapid retries', async () => {
  for (const history of [
    [{ status: 'in_progress', created_at: '2026-12-10T01:00:00Z' }],
    [{ status: 'queued', created_at: '2026-12-10T01:00:00Z' }],
    [{ status: 'completed', conclusion: 'failure', created_at: '2026-12-10T12:00:01Z' }],
  ]) {
    const options = sampleFixture(history);
    assert.deepEqual(await refreshOverdueSamples({}, {}, options), []);
    assert.deepEqual(options.dispatched, []);
  }
});

test('one stale or failed product triggers capture even when another check is fresh', async () => {
  for (const change of [{ status: 'failed' }, { last_collected: '2026-12-10T12:00:00Z' },
    { last_collected: '2026-12-10T15:06:00Z' }]) {
    const options = sampleFixture();
    assert.deepEqual(await refreshOverdueSamples(ebay, { ...individual,
      products: [...individual.products, { ...individual.products[0], ...change }],
    }, options), ['individual-sales.yml']);
  }
});
