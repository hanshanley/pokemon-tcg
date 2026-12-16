import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function refreshOverdueSamples(ebay, individual, { repo, api, dispatch, sales, now = new Date() }) {
  const overdue = (value, hours) => {
    const age = now.getTime() - Date.parse(value);
    return !Number.isFinite(age) || age < -300000 || age >= hours * 3600000;
  };
  const workflows = [];
  const ebayActivity = ebay?.freshness === 'unknown'
    ? ebay.last_publication_at ?? ebay.last_capture_at : ebay?.last_capture_at;
  if (overdue(ebayActivity, 24)) workflows.push('ebay-sample.yml');
  if (overdue(individual?.last_successful_check_at, 3) ||
      !Array.isArray(individual?.products) || !individual.products.length ||
      individual.products.some(product => !['partial', 'observed'].includes(product.status) ||
        overdue(product.last_collected, 3))) workflows.push('individual-sales.yml');
  if (sales && overdue(Object.hasOwn(sales, 'last_successful_sales_read_at')
    ? sales.last_successful_sales_read_at : sales.generated_at, 24)) workflows.push('ebay-sales.yml');
  const started = [];
  for (const workflow of workflows) {
    const result = await api(`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=10`);
    if (!Array.isArray(result.workflow_runs)) throw new Error('Missing sample workflow run history.');
    const retryHours = workflow === 'ebay-sales.yml' ? 24 : 3;
    if (result.workflow_runs.some(run => run.status !== 'completed' ||
        now.getTime() - Date.parse(run.created_at) < retryHours * 3600000)) continue;
    await dispatch(workflow, workflow === 'ebay-sales.yml' ? { preserve_daily_budget: 'true' } : {});
    started.push(workflow);
  }
  return started;
}

export async function recoverRunnerFailure(run, { repo, api, rerun }) {
  if (run.name !== 'Daily remote Pokemon sales' || run.head_branch !== 'main' ||
      run.head_repository?.full_name !== repo || run.status !== 'completed' ||
      run.conclusion !== 'failure' || !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 || run.run_attempt >= 3 ||
      !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.workflow_id)) return false;
  const base = `repos/${repo}/actions`;
  const latest = await api(`${base}/workflows/${run.workflow_id}/runs?branch=main&per_page=1`);
  if (latest[0]?.workflow_runs?.[0]?.id !== run.id) return false;
  const current = (await api(`${base}/runs/${run.id}`))[0];
  if (current.status !== 'completed' || current.conclusion !== 'failure' ||
      current.run_attempt !== run.run_attempt) return false;
  const jobs = (await api(`${base}/runs/${run.id}/jobs?filter=latest&per_page=100`))
    .flatMap(page => page.jobs);
  const failed = jobs.filter(job => job.conclusion === 'failure');
  if (!failed.length || jobs.some(job => !['failure', 'success', 'skipped'].includes(job.conclusion))) {
    return false;
  }
  for (const job of failed) {
    const check = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/check-runs\/(\d+)$/
      .exec(job.check_run_url ?? '');
    if (!check || check[1] !== repo) return false;
    const annotations = (await api(`repos/${repo}/check-runs/${check[2]}/annotations?per_page=100`))
      .flat().filter(annotation => annotation.annotation_level === 'failure');
    if (!annotations.length || !annotations.every(annotation =>
      annotation.message.startsWith('The hosted runner lost communication with the server.'))) {
      return false;
    }
  }
  await rerun(run.id);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--samples' && [3, 4].includes(args.length)) {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('Set GITHUB_REPOSITORY to the target repository.');
      const started = await refreshOverdueSamples(
        JSON.parse(readFileSync(args[1], 'utf8')), JSON.parse(readFileSync(args[2], 'utf8')), {
          repo,
          sales: args[3] ? JSON.parse(readFileSync(args[3], 'utf8')) : undefined,
          api: route => JSON.parse(execFileSync('gh', ['api', route], { encoding: 'utf8', timeout: 45000 })),
          dispatch: (workflow, inputs) => execFileSync('gh', ['workflow', 'run', workflow, '--repo', repo, '--ref', 'main',
            ...Object.entries(inputs).flatMap(([key, value]) => ['-f', `${key}=${value}`])],
            { stdio: 'inherit', timeout: 45000 }),
        });
      console.log(JSON.stringify({ sample_workflows_started: started }));
    } else {
      const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      const repo = process.env.GITHUB_REPOSITORY;
      const recovered = await recoverRunnerFailure(event.workflow_run, {
        repo,
        api: route => JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', route],
          { encoding: 'utf8' })),
        rerun: id => execFileSync('gh', ['run', 'rerun', String(id), '--failed', '--repo', repo],
          { stdio: 'inherit' }),
      });
      console.log(recovered ? 'Requeued failed hosted-runner jobs and their dependent passes.' :
        'No eligible hosted-runner failure; no collection was retried.');
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
