// Runs devkit's agent (extension/src/agent.js) without the editor: node arguments { project, file, url, label, id }.
const { Agent } = require('../extension/src/agent');

const options = JSON.parse(process.argv[2]);
const steps = [];
const agent = new Agent(message => steps.push(message));
const probe = ({ url, project }) => agent.sandboxed(options.command, { cwd: project, work: project, model: new URL(url).port, signal: AbortSignal.timeout(20000) });
const run = options.command ? probe(options)
  : agent.fix({ ...options, language: 'python', model: 'fake', signal: new AbortController().signal, limit: 60000, report: step => steps.push(step) });
run.then(result => ({ result }), error => ({ error: String(error) }))
  .then(answer => { console.log(JSON.stringify({ ...answer, steps, missing: Agent.missing() ?? null })); process.exit(); });
