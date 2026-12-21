// What devkit's "Fix with Local Model" needs from the test runs: which tests failed, and with which profile.
const failures = new Map(); // test id -> { item, own }: its last failure, and the profile that ran it

/** Follows the runs of a controller: `profiles` are ./testingfix.js's, whose `run` starts one. */
exports.observe = (controller, profiles, { TestRunProfileKind }) => {
  const create = controller.createTestRun;
  controller.createTestRun = (request, name, persist) => {
    const run = create(request, name, persist);
    const own = profiles.find(p => p.profile === request.profile) || profiles.find(p => p.profile?.kind === TestRunProfileKind.Run);
    const { passed, failed, errored } = run;
    const bad = (item, original) => (...args) => {
      failures.set(item.id, { item, own });
      return original.call(run, ...args);
    };
    run.passed = (item, ...rest) => { failures.delete(item.id); return passed.call(run, item, ...rest); };
    run.failed = (item, ...rest) => bad(item, failed)(item, ...rest);
    run.errored = (item, ...rest) => bad(item, errored)(item, ...rest);
    return run;
  };
};

exports.api = { failures };
